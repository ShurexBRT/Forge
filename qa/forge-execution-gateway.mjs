import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'
const source=readFileSync(new URL('../supabase/functions/agent-gateway/index.ts',import.meta.url),'utf8')
const importLine="import { createClient } from 'npm:@supabase/supabase-js@2'"
assert.ok(source.startsWith(importLine))
const build=new Function('Deno','createClient',stripTypeScriptTypes(source.slice(importLine.length),{mode:'transform'}))
const exec='11111111-1111-4111-8111-111111111111'
function setup({rpcError=false,blocker=false,failRead='',receiptStatus=200,assigned='QA'}={}) {
  const calls=[],writes=[]
  const agent={id:'agent',role:'QA',name:'QA',status:'active'}
  const project={id:'project',key:'FIX'}
  const ticket={id:'ticket',project_id:project.id,ticket_number:1,assigned_agent:assigned,status:'QA'}
  const rows={agent_credentials:[{id:'credential',project_id:'project',agent_id:agent.id,agents:agent,projects:project,active:true}],project_agents:[{enabled:true}],tickets:[ticket],project_direction:[{status:'defined'}],decision_requests:[],ticket_dependencies:[],ticket_runtime_blockers:blocker?[{status:'active',source_role:'QA',reason:'blocked'}]:[],orchestrator_leases:[],agent_runs:[],ticket_comments:[],acceptance_criteria:[]}
  const client={from(table){let single=false,op='select';const q={select(){return q},eq(){return q},in(){return q},order(){return q},limit(){return q},maybeSingle(){single=true;return q},single(){single=true;return q},update(value){op='update';writes.push({table,op,value});return q},insert(value){op='insert';writes.push({table,op,value});return q},then(resolve,reject){return Promise.resolve().then(()=>{if(failRead===table&&op==='select')return{error:{code:'fixture'},data:null};let data=rows[table]??[];return {data:single?data[0]??null:data,error:null}}).then(resolve,reject)}};return q},rpc(name,args){calls.push({name,args});return Promise.resolve(rpcError?{data:null,error:{code:'fixture'}}:{data:{http_status:receiptStatus,execution_id:exec,run_id:'run',...(receiptStatus!==200?{error:'rejected'}:{})},error:null})}}
  let handler;build({serve:x=>{handler=x},env:{get:()=> 'fixture'}},()=>client)
  return {calls,writes,async call(body){const r=await handler(new globalThis.Request('https://fixture.invalid',{method:'POST',body:JSON.stringify(body),headers:{'x-forge-agent-token':'fixture','content-type':'application/json'}}));return {status:r.status,body:await r.json()}}}
}
for(const action of ['claim','handoff','heartbeat','release_lease']){
 test(action+' sends exactly one scoped atomic RPC and no direct workflow writes',async()=>{
   const f=setup({assigned:action==='handoff'?'Browser':'QA'})
   const r=await f.call({action,ticket_key:'FIX-1',execution_id:exec,result:'PASS',note:'note',report:'report'})
   assert.equal(r.status,200);assert.equal(f.calls.length,1)
   assert.equal(f.calls[0].name,'forge_execution_action')
   assert.equal(f.calls[0].args.p_action,action);assert.equal(f.calls[0].args.p_credential_id,'credential')
   assert.equal(f.calls[0].args.p_execution_id,exec)
   assert.equal(f.calls[0].args.p_ticket_id,['claim','handoff'].includes(action)?'ticket':null)
   assert.ok(f.writes.every(w=>w.table==='agent_credentials'))
 })
 test(action+' rejects RPC transport failure without fallback writes',async()=>{
   const f=setup({rpcError:true});const r=await f.call({action,ticket_key:'FIX-1',execution_id:exec,result:'PASS'})
   assert.equal(r.status,500);assert.equal(f.calls.length,1);assert.ok(f.writes.every(w=>w.table==='agent_credentials'))
 })
}
test('guard failure blocks claim without RPC',async()=>{const f=setup({blocker:true});assert.equal((await f.call({action:'claim',ticket_key:'FIX-1'})).status,409);assert.equal(f.calls.length,0)})
test('guard read error blocks claim without RPC',async()=>{const f=setup({failRead:'ticket_runtime_blockers'});assert.equal((await f.call({action:'claim',ticket_key:'FIX-1'})).status,500);assert.equal(f.calls.length,0)})
test('committed handoff survives subsequent context read failure',async()=>{const f=setup({failRead:'ticket_comments'});const r=await f.call({action:'handoff',ticket_key:'FIX-1',execution_id:exec,result:'PASS'});assert.equal(r.status,200);assert.equal(r.body.receipt.execution_id,exec);assert.match(r.body.warning,/committed/);assert.equal(f.calls.length,1)})
test('RPC refusal retains its conflict status',async()=>{const f=setup({receiptStatus:409});const r=await f.call({action:'handoff',ticket_key:'FIX-1',execution_id:exec,result:'PASS'});assert.equal(r.status,409);assert.equal(r.body.error,'rejected')})

test('agent token cannot resolve a runtime blocker',async()=>{const f=setup({blocker:true});const r=await f.call({action:'unblock',ticket_key:'FIX-1',reason:'claimed safe'});assert.equal(r.status,403);assert.equal(f.calls.length,0);assert.ok(f.writes.every(w=>w.table==='agent_credentials'))})
