"""Run real committed transactions and concurrent PostgreSQL sessions in CI only."""
import concurrent.futures
import json
import os
import subprocess

env={k:v for k,v in os.environ.items() if not k.startswith("PG")}
env["PGPASSWORD"]="forge_fixture_only"
cmd=["psql","-X","-Atq","-h","127.0.0.1","-p","5432","-U","postgres","-d","forge_replay","-v","ON_ERROR_STOP=1"]
def query(sql):
    return subprocess.run(cmd+["-c",sql],env=env,text=True,capture_output=True,check=True,timeout=15).stdout.strip()
def rpc(action,cred,ticket,execution=None,result=None,note="",report=""):
    t=f"'{ticket}'::uuid" if ticket else "null"
    e=f"'{execution}'::uuid" if execution else "null"
    r=f"'{result}'" if result else "null"
    return json.loads(query(f"set role service_role; select public.forge_execution_action('{action}','{cred}',{t},{e},{r},'{note}','{report}',30,'');"))
# Values are synthetic fixture UUIDs, never remote data.
cred=query("select c.id from public.agent_credentials c join public.agents a on a.id=c.agent_id join public.projects p on p.id=c.project_id where p.key='FIX' and a.role='QA'")
ticket=query("insert into public.tickets(project_id,title,type,priority,status,assigned_agent,created_by) values('00000000-0000-4000-8000-000000000011','concurrency fixture','Task','High','QA','QA','00000000-0000-4000-8000-000000000001') returning id")
query(f"update public.tickets set description='Disposable concurrency scope' where id='{ticket}'; insert into public.acceptance_criteria(ticket_id,text) values('{ticket}','Concurrency fixture criterion')")
with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
    responses=list(pool.map(lambda _: rpc("claim",cred,ticket),range(2)))
assert sorted(r["http_status"] for r in responses)==[200,409],responses
execution=next(r["execution_id"] for r in responses if r["http_status"]==200)
assert query(f"select count(*) from public.agent_runs where ticket_id='{ticket}' and execution_id is not null")=="1"
print("PASS: concurrent sessions claim one execution and one run",flush=True)
# Hold ticket lock while a heartbeat starts; lease expires while waiting.
query(f"update public.orchestrator_leases set lease_until=clock_timestamp()+interval '2 seconds' where execution_id='{execution}'")
holder=subprocess.Popen(cmd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env,text=True)
try:
    holder.stdin.write(f"begin;\nselect id from public.tickets where id='{ticket}' for update;\n\\echo LOCKED\nselect pg_sleep(3);\ncommit;\n\\q\n")
    holder.stdin.flush()
    for line in holder.stdout:
        if line.strip()=="LOCKED": break
    else: raise AssertionError("lock holder failed")
    response=rpc("heartbeat",cred,None,execution)
    assert response["http_status"]==409,response
    assert query(f"select (lease_until<=clock_timestamp())::text from public.orchestrator_leases where execution_id='{execution}'")=="true"
finally:
    holder.wait(timeout=10)
print("PASS: clock revalidated after real lock wait",flush=True)
# Retrieve an already committed receipt from the earlier contract transaction.
old=query("select l.execution_id from public.orchestrator_leases l join public.tickets t on t.id=l.ticket_id where t.title='QA fixture' and l.handoff_receipt->>'result'='PASS'")
old_ticket=query(f"select ticket_id from public.orchestrator_leases where execution_id='{old}'")
expected=json.loads(query(f"select handoff_receipt from public.orchestrator_leases where execution_id='{old}'"))
assert rpc("handoff",cred,old_ticket,old,"PASS","note","report")==expected
print("PASS: committed handoff receipt reconciled across sessions",flush=True)
