-- Disposable PG17 contract; no real project or agent credentials.
do $$
begin
 if to_regprocedure('public.forge_execution_action(text,uuid,uuid,uuid,text,text,text,integer,text)') is null then
   raise exception 'FOR-47 RED: atomic execution RPC does not exist';
 end if;
 if has_function_privilege('anon','public.forge_execution_action(text,uuid,uuid,uuid,text,text,text,integer,text)','EXECUTE')
 or has_function_privilege('authenticated','public.forge_execution_action(text,uuid,uuid,uuid,text,text,text,integer,text)','EXECUTE')
 or not has_function_privilege('service_role','public.forge_execution_action(text,uuid,uuid,uuid,text,text,text,integer,text)','EXECUTE') then
   raise exception 'RPC privilege boundary failed';
 end if;
end $$;

create function public.qa_forced_failure() returns trigger language plpgsql as $$
begin
 if current_setting('forge.test.fail_table',true)=TG_TABLE_NAME then
   raise exception 'fixture injection %', TG_TABLE_NAME;
 end if;
 return new;
end $$;
do $$
declare t text;
begin
 foreach t in array array['agent_runs','tickets','ticket_runtime_blockers','orchestrator_leases','ticket_comments','ticket_activity','notification_outbox'] loop
   execute format('create trigger qa_inject before insert or update on public.%I for each row execute function public.qa_forced_failure()',t);
 end loop;
end $$;

insert into auth.users(id,email) values ('00000000-0000-4000-8000-000000000001','fixture@example.invalid');
insert into public.projects(id,key,name,created_by) values
 ('00000000-0000-4000-8000-000000000011','FIX','Fixture','00000000-0000-4000-8000-000000000001'),
 ('00000000-0000-4000-8000-000000000012','OTH','Other fixture','00000000-0000-4000-8000-000000000001');
insert into public.project_direction(project_id,status) select id,'defined' from public.projects;
insert into public.project_agents(project_id,agent_id,permissions) select p.id,a.id,a.default_permissions from public.projects p cross join public.agents a;
insert into public.agent_credentials(project_id,agent_id,token_hash,token_prefix)
select p.id,a.id,'fixture-'||p.key||'-'||a.slug,'fake' from public.projects p cross join public.agents a;

set local role service_role;
do $$
declare
 p uuid:='00000000-0000-4000-8000-000000000011'; q uuid:='00000000-0000-4000-8000-000000000012';
 owner uuid:='00000000-0000-4000-8000-000000000001';
 ticket uuid; exec uuid; oldrun uuid; newrun uuid; qa uuid; outside_qa uuid; rel uuid;
 res jsonb; receipt jsonb; before_run jsonb; before_lease jsonb; before_ticket jsonb;
 comments bigint; activity bigint; outbox bigint; n bigint; fail_table text; handoff_result text;
begin
 select c.id into qa from public.agent_credentials c join public.agents a on a.id=c.agent_id where c.project_id=p and a.role='QA';
 select c.id into outside_qa from public.agent_credentials c join public.agents a on a.id=c.agent_id where c.project_id=q and a.role='QA';
 select c.id into rel from public.agent_credentials c join public.agents a on a.id=c.agent_id where c.project_id=p and a.role='Release';
 insert into public.tickets(project_id,title,type,priority,status,assigned_agent,created_by)
 values(p,'no lease release','Task','High','Backlog','Release',owner) returning id into ticket;
 res:=public.forge_execution_action('handoff',rel,ticket,null,'PASS','','',30,'');
 if (res->>'http_status')::int is distinct from 409 or (select status from public.tickets where id=ticket)<>'Backlog' then raise exception 'no-lease handoff accepted'; end if;
 raise notice 'PASS: lease and role status gate';

 insert into public.tickets(project_id,title,type,priority,status,assigned_agent,created_by)
 values(p,'QA fixture','Task','High','QA','QA',owner) returning id into ticket;
 update public.tickets set description='Disposable QA scope' where id=ticket;
 insert into public.acceptance_criteria(ticket_id,text,done) values(ticket,'Disposable fixture criterion',false);
 insert into public.agent_runs(ticket_id,role,status,note,report,completed_at) values(ticket,'QA','passed','old note','old report',clock_timestamp()) returning id into oldrun;
 select to_jsonb(r) into before_run from public.agent_runs r where id=oldrun;
 select count(*) into n from public.agent_runs where ticket_id=ticket;
 select count(*) into activity from public.ticket_activity where ticket_id=ticket;
 perform set_config('forge.test.fail_table','agent_runs',true);
 begin
   perform public.forge_execution_action('claim',qa,ticket,null,null,'','',30,'');
   raise exception 'claim did not propagate injected failure';
 exception when raise_exception then if SQLERRM<>'fixture injection agent_runs' then raise; end if;
 end;
 perform set_config('forge.test.fail_table','',true);
 if exists(select 1 from public.orchestrator_leases where ticket_id=ticket) or
    (select count(*) from public.agent_runs where ticket_id=ticket)<>n or
    (select count(*) from public.ticket_activity where ticket_id=ticket)<>activity then raise exception 'partial claim'; end if;
 raise notice 'PASS: claim write rollback';

 res:=public.forge_execution_action('claim',qa,ticket,null,null,'','',30,'');
 if (res->>'http_status')::int is distinct from 200 then raise exception 'claim failed: %',res; end if;
 exec:=(res->>'execution_id')::uuid; newrun:=(res->>'run_id')::uuid;
 if exec is null or newrun is null or oldrun=newrun or (select to_jsonb(r) from public.agent_runs r where id=oldrun) is distinct from before_run then raise exception 'historical attempt overwritten'; end if;
 if (select execution_id from public.agent_runs where id=newrun) is distinct from exec then raise exception 'attempt not bound'; end if;
 res:=public.forge_execution_action('claim',qa,ticket,exec,null,'','',30,'');
 if (res->>'run_id')::uuid is distinct from newrun then raise exception 'claim retry duplicated run'; end if;
 raise notice 'PASS: exact run and historical preservation';

 select to_jsonb(l) into before_lease from public.orchestrator_leases l where execution_id=exec;
 res:=public.forge_execution_action('heartbeat',outside_qa,null,exec,null,'','',30,'');
 if (res->>'http_status')::int is distinct from 404 or (select to_jsonb(l) from public.orchestrator_leases l where execution_id=exec) is distinct from before_lease then raise exception 'cross-project heartbeat'; end if;
 res:=public.forge_execution_action('release_lease',outside_qa,null,exec,null,'','',30,'');
 if (res->>'http_status')::int is distinct from 404 or (select to_jsonb(l) from public.orchestrator_leases l where execution_id=exec) is distinct from before_lease then raise exception 'cross-project release'; end if;
 raise notice 'PASS: project-scoped heartbeat/release';

 insert into public.ticket_runtime_blockers(ticket_id,source_role,reason,status) values(ticket,'QA','fixture guard','active');
 res:=public.forge_execution_action('handoff',qa,ticket,exec,'PASS','note','report',30,'');
 if (res->>'http_status')::int is distinct from 409 or (select assigned_agent from public.tickets where id=ticket)<>'QA' then raise exception 'PASS bypassed active blocker'; end if;
 update public.ticket_runtime_blockers set status='resolved' where ticket_id=ticket;
 raise notice 'PASS: PASS handoff revalidates runtime gates';

 select to_jsonb(r) into before_run from public.agent_runs r where id=newrun;
 select to_jsonb(l) into before_lease from public.orchestrator_leases l where execution_id=exec;
 select to_jsonb(t) into before_ticket from public.tickets t where id=ticket;
 select count(*) into comments from public.ticket_comments where ticket_id=ticket;
 select count(*) into activity from public.ticket_activity where ticket_id=ticket;
 select count(*) into outbox from public.notification_outbox where ticket_id=ticket;
 foreach fail_table in array array['agent_runs','ticket_comments','tickets','ticket_runtime_blockers','orchestrator_leases','ticket_activity','notification_outbox'] loop
   handoff_result:=case when fail_table='tickets' then 'PASS' when fail_table='notification_outbox' then 'FAIL' else 'BLOCKED' end;
   perform set_config('forge.test.fail_table',fail_table,true);
   begin
     perform public.forge_execution_action('handoff',qa,ticket,exec,handoff_result,'note','report',30,'');
     raise exception 'handoff did not propagate injected failure: %',fail_table;
   exception when raise_exception then
     if SQLERRM<>('fixture injection '||fail_table) then raise; end if;
   end;
   perform set_config('forge.test.fail_table','',true);
   if (select to_jsonb(r) from public.agent_runs r where id=newrun) is distinct from before_run or
      (select to_jsonb(l) from public.orchestrator_leases l where execution_id=exec) is distinct from before_lease or
      (select to_jsonb(t) from public.tickets t where id=ticket) is distinct from before_ticket or
      (select count(*) from public.ticket_comments where ticket_id=ticket) <> comments or
      (select count(*) from public.ticket_activity where ticket_id=ticket) <> activity or
      (select count(*) from public.notification_outbox where ticket_id=ticket) <> outbox or
      (select status from public.ticket_runtime_blockers where ticket_id=ticket)<>'resolved' then raise exception 'partial handoff after %',fail_table; end if;
   raise notice 'PASS: transaction rollback at %',fail_table;
 end loop;
 receipt:=public.forge_execution_action('handoff',qa,ticket,exec,'PASS','note','report',30,'');
 if (receipt->>'http_status')::int is distinct from 200 or (select assigned_agent from public.tickets where id=ticket)<>'Browser' then raise exception 'QA PASS failed: %', receipt; end if;
 select count(*) into comments from public.ticket_comments where ticket_id=ticket;
 res:=public.forge_execution_action('handoff',qa,ticket,exec,'PASS','note','report',30,'');
 if res is distinct from receipt or (select count(*) from public.ticket_comments where ticket_id=ticket)<>comments then raise exception 'non-idempotent retry'; end if;
 res:=public.forge_execution_action('handoff',qa,ticket,exec,'FAIL','different','report',30,'');
 if (res->>'http_status')::int is distinct from 409 then raise exception 'conflicting retry accepted'; end if;
 raise notice 'PASS: durable idempotent receipt';

 insert into public.tickets(project_id,title,type,priority,status,assigned_agent,created_by)
 values(p,'expired fixture','Task','High','QA','QA',owner) returning id into ticket;
 update public.tickets set description='Disposable QA scope' where id=ticket;
 insert into public.acceptance_criteria(ticket_id,text,done) values(ticket,'Disposable fixture criterion',false);
 res:=public.forge_execution_action('claim',qa,ticket,null,null,'','',30,'');
 exec:=(res->>'execution_id')::uuid;
 update public.orchestrator_leases set lease_until=clock_timestamp()-interval '1 second' where execution_id=exec;
 res:=public.forge_execution_action('heartbeat',qa,null,exec,null,'','',30,'');
 if (res->>'http_status')::int is distinct from 409 or (select lease_until from public.orchestrator_leases where execution_id=exec)>clock_timestamp() then raise exception 'expired lease revived'; end if;
 res:=public.forge_execution_action('handoff',qa,ticket,exec,'PASS','','',30,'');
 if (res->>'http_status')::int is distinct from 409 then raise exception 'expired handoff accepted'; end if;
 raise notice 'PASS: database-clock expiry';
end $$;
reset role;

-- Additional independently requested checks; use committed two-session tests next.
set local role service_role;
do $$
declare p uuid:='00000000-0000-4000-8000-000000000011'; owner uuid:='00000000-0000-4000-8000-000000000001';
 ticket uuid; exec uuid; run_id uuid; cred uuid; rel uuid; qacred uuid; role_name text; res jsonb;
begin
 select c.id into qacred from public.agent_credentials c join public.agents a on a.id=c.agent_id where c.project_id=p and a.role='QA';
 select c.id into rel from public.agent_credentials c join public.agents a on a.id=c.agent_id where c.project_id=p and a.role='Release';
 insert into public.tickets(project_id,title,type,priority,status,assigned_agent,created_by) values(p,'dispatch fixture','Task','High','QA','QA',owner) returning id into ticket;
 update public.tickets set description='Disposable QA scope' where id=ticket;
 insert into public.acceptance_criteria(ticket_id,text,done) values(ticket,'Disposable fixture criterion',false);
 res:=public.forge_execution_action('reserve',qacred,ticket,null,null,'','',10,'');
 if (res->>'http_status')::int is distinct from 200 then raise exception 'reserve failed: %',res; end if;
 exec:=(res->>'execution_id')::uuid;
 if exists(select 1 from public.agent_runs where execution_id=exec) then raise exception 'reserve started run prematurely'; end if;
 res:=public.forge_execution_action('handoff',qacred,ticket,exec,'PASS','','',30,'');
 if (res->>'http_status')::int is distinct from 409 then raise exception 'unclaimed dispatch handoff accepted'; end if;
 res:=public.forge_execution_action('claim',qacred,ticket,exec,null,'','',30,'');
 run_id:=(res->>'run_id')::uuid;
 if (res->>'http_status')::int is distinct from 200 or run_id is null then raise exception 'reserved claim failed'; end if;
 res:=public.forge_execution_action('release_lease',qacred,null,exec,null,'','',30,'fixture cancel');
 if (res->>'http_status')::int is distinct from 200 or not exists(select 1 from public.agent_runs where id=run_id and status='failed' and completed_at is not null) then raise exception 'cancelled execution not closed'; end if;
 raise notice 'PASS: reservation, claim, cancellation';

 insert into public.tickets(project_id,title,type,priority,status,assigned_agent,created_by) values(p,'release guard fixture','Task','High','Ready to Release','Release',owner) returning id into ticket;
 update public.tickets set description='Disposable workflow scope' where id=ticket;
 insert into public.acceptance_criteria(ticket_id,text,done) values(ticket,'must pass',false);
 res:=public.forge_execution_action('claim',rel,ticket,null,null,'','',30,'');
 exec:=(res->>'execution_id')::uuid;
 res:=public.forge_execution_action('handoff',rel,ticket,exec,'PASS','','',30,'');
 if (res->>'http_status')::int is distinct from 409 then raise exception 'release accepted unchecked criteria'; end if;
 update public.acceptance_criteria set done=true where ticket_id=ticket;
 res:=public.forge_execution_action('handoff',rel,ticket,exec,'PASS','','',30,'');
 if (res->>'http_status')::int is distinct from 409 then raise exception 'release accepted absent execution evidence'; end if;
 raise notice 'PASS: release gates';

 insert into public.tickets(project_id,title,type,priority,status,assigned_agent,created_by) values(p,'full pipeline fixture','Task','High','Ready','Planner',owner) returning id into ticket;
 update public.tickets set description='Disposable workflow scope' where id=ticket;
 insert into public.acceptance_criteria(ticket_id,text,done) values(ticket,'verified fixture',true);
 foreach role_name in array array['Planner','Builder','Reviewer','QA','Browser','Release'] loop
   select c.id into cred from public.agent_credentials c join public.agents a on a.id=c.agent_id where c.project_id=p and a.role=role_name;
   res:=public.forge_execution_action('claim',cred,ticket,null,null,'','',30,'');
   if (res->>'http_status')::int is distinct from 200 then raise exception 'pipeline claim failed %: %',role_name,res; end if;
   exec:=(res->>'execution_id')::uuid;
   res:=public.forge_execution_action('handoff',cred,ticket,exec,'PASS','verified','fixture report',30,'');
   if (res->>'http_status')::int is distinct from 200 then raise exception 'pipeline handoff failed %: %',role_name,res; end if;
 end loop;
 if (select status from public.tickets where id=ticket) is distinct from 'Done' then raise exception 'pipeline did not finish'; end if;
 raise notice 'PASS: six-role pipeline to Done';
end $$;
reset role;

insert into public.project_members(project_id,user_id,access_role) values
 ('00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000001','member') on conflict do nothing;
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $$
declare n bigint;
begin
 if not exists(select 1 from public.agent_runs where execution_id is not null) then raise exception 'member fixture cannot see bound evidence'; end if;
 update public.agent_runs set note='unauthorized change' where execution_id is not null;
 get diagnostics n=row_count;
 if n<>0 then raise exception 'authenticated member changed execution evidence'; end if;
 delete from public.agent_runs where execution_id is not null;
 get diagnostics n=row_count;
 if n<>0 then raise exception 'authenticated member deleted execution evidence'; end if;
 raise notice 'PASS: member cannot update or delete machine-owned evidence';
end $$;
reset role;
