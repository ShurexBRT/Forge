/* global Request */
// ORC-40: offline fault-injection reproduction. Run manually from repo:
// node --test qa/orc40-gateway-regression.mjs
// Node 24+; deliberately outside normal Vitest discovery while red.
// Executes the actual checked-out gateway handler against an in-memory
// Supabase double. No network, credentials, production writes or QA PASS.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'

const source = readFileSync(new URL('../supabase/functions/agent-gateway/index.ts', import.meta.url), 'utf8')
const importLine = "import { createClient } from 'npm:@supabase/supabase-js@2'"
assert.ok(source.startsWith(importLine), 'Unexpected source; do not mock a different gateway')
const compiled = stripTypeScriptTypes(source.slice(importLine.length), { mode: 'transform' })
const buildHandler = new Function('Deno', 'createClient', compiled)

function setup({ blocker = true, fail = {}, role = 'QA', ticketAssigned = 'QA', status = 'QA', existingLease = false } = {}) {
  const project = { id: 'project-fixture', key: 'TST', name: 'Isolated fake project' }
  const agent = { id: 'agent-fixture', name: 'Fake QA', role, status: 'active' }
  const ticket = { id: 'ticket-fixture', project_id: project.id, ticket_number: 1, title: '[FIXTURE] runtime blocker', status, assigned_agent: ticketAssigned, priority: 'High' }
  const db = {
    agent_credentials: [{ id: 'cred-fixture', token_hash: createHash('sha256').update('fixture-token').digest('hex'), agent_id: agent.id, project_id: project.id, active: true, agents: agent, projects: project }],
    project_agents: [{ enabled: true, project_id: project.id, agent_id: agent.id }],
    projects: [project], tickets: [ticket], project_direction: [{ project_id: project.id, status: 'defined' }],
    decision_requests: [], ticket_dependencies: [], ticket_runtime_blockers: blocker ? [{ id: 'blocker-1', ticket_id: ticket.id, status: 'active', source_role: 'QA', reason: 'Fixture blocker' }] : [],
    orchestrator_leases: existingLease ? [{id: 'lease-1', ticket_id: ticket.id, agent_id:agent.id, agent_role:role, execution_id:randomUUID(), status:'active', lease_until:new Date(Date.now()+3600000).toISOString(), acquired_at:new Date().toISOString()}] : [],
    agent_runs: [{ticket_id:ticket.id,role,status:'active'}], ticket_activity: [], ticket_comments: [], acceptance_criteria: [],
  }
  const mutations = []
  function from(name) {
    let op = 'select', data, resultSingle = false, predicates = [], orderField, ascending = true, limitCount = Infinity, inFields = []
    const q = {
      select(){return q}, eq(k,v){predicates.push(r=>r[k]===v);return q},
      in(k,v){inFields.push(k);predicates.push(r=>v.includes(r[k]));return q}, lte(k,v){predicates.push(r=>r[k]<=v);return q}, gt(k,v){predicates.push(r=>r[k]>v);return q},
      order(k,o){orderField=k;ascending=o?.ascending!==false;return q}, limit(n){limitCount=n;return q},
      maybeSingle(){resultSingle=true;return q}, single(){resultSingle=true;return q},
      update(v){op='update';data=v;return q}, insert(v){op='insert';data=v;return q}, upsert(v){op='upsert';data=v;return q},
      then(resolve,reject){return Promise.resolve().then(()=>{
        if(fail[name]===op || (typeof fail[name]==='function' && fail[name]({op,inFields,orderField}))) return {data:null,error:{message:'Injected '+name+' '+op+' failure',code:'XX000'}}
        let rows=db[name].filter(row=>predicates.every(f=>f(row)))
        if(op==='update'){rows.forEach(row=>Object.assign(row,data));mutations.push({name,op,affected:rows.length})}
        if(op==='insert'||op==='upsert'){
          const record={id:randomUUID(),execution_id:randomUUID(),status:'active',acquired_at:new Date().toISOString(),...data}
          if(op==='upsert'){const old=db[name].find(r=>r.ticket_id===record.ticket_id);if(old){Object.assign(old,record);rows=[old]}else{db[name].push(record);rows=[record]}}
          else {db[name].push(record);rows=[record]}
          mutations.push({name,op,affected:1})
        }
        if(orderField) rows.sort((a,b)=>String(a[orderField]).localeCompare(String(b[orderField]))*(ascending?1:-1))
        rows=rows.slice(0,limitCount)
        return {data:resultSingle?(rows[0]??null):rows,error:null}
      }).then(resolve,reject)}
    }
    return q
  }
  let handler
  buildHandler({serve:fn=>{handler=fn},env:{get:()=> 'FAKE_ONLY'}},()=>({from}))
  const call = async (body, token='fixture-token')=>{
    const request = new Request('https://forge-fixture.invalid/functions/v1/agent-gateway',{method:'POST',headers:{'content-type':'application/json',...(token?{'x-forge-agent-token':token}:{})},body:JSON.stringify(body)})
    const response=await handler(request)
    return { status:response.status,body:await response.json() }
  }
  return {call,db,mutations}
}
const key = 'TST-1'
test('missing token rejected without any database mutation', async()=>{const f=setup();const r=await f.call({action:'get_ticket',ticket_key:key},'');assert.equal(r.status,401);assert.equal(f.mutations.length,0)})
test('invalid token rejected without any database mutation', async()=>{const f=setup();const r=await f.call({action:'get_ticket',ticket_key:key},'incorrect-test-token');assert.equal(r.status,401);assert.equal(f.mutations.length,0)})
test('cross-project lookup rejected',async()=>{const f=setup();const r=await f.call({action:'get_ticket',ticket_key:'OTHER-1'});assert.equal(r.status,404)})
test('active runtime blocker prevents claim',async()=>{const f=setup();const r=await f.call({action:'claim',ticket_key:key});assert.equal(r.status,409);assert.match(r.body.blockers.join(' '),/Runtime blocker/);assert.equal(f.db.orchestrator_leases.length,0)})
test('active runtime blocker prevents next-ticket selection',async()=>{const f=setup();const r=await f.call({action:'next_ticket'});assert.equal(r.status,200);assert.equal(r.body.ticket,null)})
test('runtime blocker database read error must fail closed for claim',async()=>{const f=setup({fail:{ticket_runtime_blockers:'select'}});const r=await f.call({action:'claim',ticket_key:key});assert.deepEqual({accepted:r.status===200,leases:f.db.orchestrator_leases.length},{accepted:false,leases:0},'Claim must refuse when blocker lookup errors and must not create a lease')})
test('runtime blocker database read error must fail closed for selection',async()=>{const f=setup({fail:{ticket_runtime_blockers:'select'}});const r=await f.call({action:'next_ticket'});assert.ok(r.status>=400||r.body.ticket===null,'Ticket returned as eligible despite failed blocker lookup')})
test('normal eligible claim creates a lease, heartbeat extends it, second claim denied',async()=>{const f=setup({blocker:false});const r=await f.call({action:'claim',ticket_key:key});assert.equal(r.status,200);assert.ok(r.body.execution_id);assert.equal(f.db.orchestrator_leases.length,1);assert.equal((await f.call({action:'claim',ticket_key:key})).status,409);const hb=await f.call({action:'heartbeat',execution_id:r.body.execution_id,extend_minutes:45});assert.equal(hb.status,200);assert.equal(hb.body.lease.execution_id,r.body.execution_id)})
test('BLOCKED handoff preserves canonical status, releases lease, then suppresses claim',async()=>{const f=setup({blocker:false});const r=await f.call({action:'claim',ticket_key:key});assert.equal(r.status,200);const blocked=await f.call({action:'handoff',ticket_key:key,execution_id:r.body.execution_id,result:'BLOCKED',note:'fixture test blocker'});assert.equal(blocked.status,200);assert.equal(f.db.tickets[0].status,'QA');assert.equal(f.db.orchestrator_leases[0].status,'cancelled');assert.equal(f.db.ticket_runtime_blockers[0].status,'active');assert.equal((await f.call({action:'claim',ticket_key:key})).status,409)})
test('stale executor cannot handoff after release',async()=>{const f=setup({blocker:false});const r=await f.call({action:'claim',ticket_key:key});assert.equal(r.status,200);assert.equal((await f.call({action:'release_lease',execution_id:r.body.execution_id})).status,200);assert.equal((await f.call({action:'handoff',ticket_key:key,execution_id:r.body.execution_id,result:'PASS'})).status,409);assert.equal(f.db.tickets[0].assigned_agent,'QA')})
test('failed blocker upsert must not persist a partial handoff report',async()=>{const f=setup({blocker:false,fail:{ticket_runtime_blockers:'upsert'}});const r=await f.call({action:'claim',ticket_key:key});assert.equal(r.status,200);let before=f.db.ticket_comments.length;const blocked=await f.call({action:'handoff',ticket_key:key,execution_id:r.body.execution_id,result:'BLOCKED',note:'fixture blocker write failure'});assert.ok(blocked.status>=400);assert.equal(f.db.ticket_comments.length,before,'Partial write: report persisted before durable blocker commit')})
test('explicit reason required; same-project role resolves fixture and restores eligibility',async()=>{const f=setup();assert.equal((await f.call({action:'unblock',ticket_key:key,reason:''})).status,400);assert.equal((await f.call({action:'unblock',ticket_key:key,reason:'fixture only: corrective signal'})).status,200);assert.equal(f.db.ticket_runtime_blockers[0].status,'resolved');assert.equal((await f.call({action:'claim',ticket_key:key})).status,200)})


// FOR-46: fail closed on every safety-query error, without altering the
// baseline ORC-40 atomic-handoff regression.
function assertNoClaim(f, response, priorLeaseCount = 0) {
  assert.deepEqual({
    accepted: response.status < 400,
    leases: f.db.orchestrator_leases.length,
    successfulClaimWrites: f.mutations.filter(m =>
      ['agent_runs', 'ticket_activity', 'tickets'].includes(m.name)
    ).length,
  }, { accepted: false, leases: priorLeaseCount, successfulClaimWrites: 0 })
}
for (const table of ['project_direction', 'decision_requests', 'ticket_dependencies', 'ticket_runtime_blockers']) {
  for (const action of ['claim', 'next_ticket']) {
    test(`FOR-46 ${table} read failure rejects ${action}`, async () => {
      const f = setup({
        role: 'Planner', ticketAssigned: 'Planner', status: 'Ready', blocker: false,
        fail: { [table]: 'select' },
      })
      const r = await f.call({ action, ticket_key: key })
      assertNoClaim(f, r)
      assert.equal(f.db.tickets[0].status, 'Ready')
    })
  }
}
function addDependency(f, found = true, status = 'Done') {
  f.db.ticket_dependencies.push({ ticket_id: 'ticket-fixture', depends_on_ticket_id: 'dependency-fixture' })
  if (found) f.db.tickets.push({
    id: 'dependency-fixture', project_id: 'project-fixture', ticket_number: 2,
    title: '[FIXTURE] dependency', status, assigned_agent: 'Builder',
  })
}
for (const action of ['claim', 'next_ticket']) {
  test(`FOR-46 dependency-target read failure rejects ${action}`, async () => {
    const f = setup({ blocker: false, fail: { tickets: q => q.op === 'select' && q.inFields.includes('id') } })
    addDependency(f)
    assertNoClaim(f, await f.call({ action, ticket_key: key }))
  })
  test(`FOR-46 missing dependency target rejects ${action}`, async () => {
    const f = setup({ blocker: false })
    addDependency(f, false)
    assertNoClaim(f, await f.call({ action, ticket_key: key }))
  })
  test(`FOR-46 active lease lookup failure rejects ${action}`, async () => {
    const f = setup({ blocker: false, fail: { orchestrator_leases: 'select' } })
    assertNoClaim(f, await f.call({ action, ticket_key: key }))
  })
  test(`FOR-46 stale lease expiry failure rejects ${action}`, async () => {
    const f = setup({ blocker: false, fail: { orchestrator_leases: 'update' } })
    assertNoClaim(f, await f.call({ action, ticket_key: key }))
  })
}
for (const op of ['select', 'update']) {
  test(`FOR-46 latest lease ${op} failure rejects unverifiable handoff`, async () => {
    const f = setup({ blocker: false, existingLease: true, fail: { orchestrator_leases: op } })
    const executionId = op === 'select' ? 'wrong-execution' : f.db.orchestrator_leases[0].execution_id
    const r = await f.call({ action: 'handoff', ticket_key: key, execution_id: executionId, result: 'PASS' })
    assert.ok(r.status >= 400)
    assert.equal(f.db.tickets[0].assigned_agent, 'QA')
    assert.equal(f.db.ticket_comments.length, 0)
    assert.equal(f.db.orchestrator_leases[0].status, 'active')
  })
}
test('FOR-46 a genuinely absent Product Direction still allows Planner inspection only', async () => {
  const planner = setup({ role: 'Planner', ticketAssigned: 'Planner', status: 'Ready', blocker: false })
  planner.db.project_direction.length = 0
  const r = await planner.call({ action: 'next_ticket' })
  assert.equal(r.status, 200)
  assert.equal(r.body.ticket.id, 'ticket-fixture')
  assert.equal(r.body.guard.direction_status, 'unreviewed')
  assert.ok(r.body.guard.warnings.length)
  const qa = setup({ blocker: false })
  qa.db.project_direction.length = 0
  assert.equal((await qa.call({ action: 'claim', ticket_key: key })).status, 409)
})
test('FOR-46 actual dependency state, not transient absence, controls eligibility', async () => {
  const done = setup({ blocker: false })
  addDependency(done)
  assert.equal((await done.call({ action: 'claim', ticket_key: key })).status, 200)
  const pending = setup({ blocker: false })
  addDependency(pending, true, 'Ready')
  assert.equal((await pending.call({ action: 'claim', ticket_key: key })).status, 409)
})

 
// FOR-47 sub-slice: ownership is project + agent + exact execution, not an execution UUID alone.
for (const action of ['heartbeat', 'release_lease']) {
  test(`FOR-47 ${action} rejects a lease belonging to another project`, async () => {
    const f=setup({blocker:false,existingLease:true})
    f.db.tickets[0].project_id='other-project'
    const before={...f.db.orchestrator_leases[0]}
    const response=await f.call({action,execution_id:before.execution_id})
    assert.equal(response.status,404)
    assert.deepEqual(f.db.orchestrator_leases[0],before)
  })
  test(`FOR-47 ${action} fails closed on ticket ownership lookup error`, async () => {
    const f=setup({blocker:false,existingLease:true,fail:{tickets:'select'}})
    const before={...f.db.orchestrator_leases[0]}
    const response=await f.call({action,execution_id:before.execution_id})
    assert.equal(response.status,500)
    assert.deepEqual(f.db.orchestrator_leases[0],before)
  })
  test(`FOR-47 ${action} cannot mutate a lease cancelled after the initial read`, async () => {
    let f
    f=setup({blocker:false,existingLease:true,fail:{orchestrator_leases: ({op})=>{
      if(op==='update') f.db.orchestrator_leases[0].status='cancelled'
      return false
    }}})
    const before={...f.db.orchestrator_leases[0]}
    const response=await f.call({action,execution_id:before.execution_id})
    assert.equal(response.status,409)
    assert.deepEqual(f.db.orchestrator_leases[0],{...before,status:'cancelled'})
  })
}
test('FOR-47 release never converts an expired active lease to cancelled',async()=>{
  const f=setup({blocker:false,existingLease:true})
  f.db.orchestrator_leases[0].lease_until=new Date(Date.now()-1000).toISOString()
  const before={...f.db.orchestrator_leases[0]}
  assert.equal((await f.call({action:'release_lease',execution_id:before.execution_id})).status,409)
  assert.deepEqual(f.db.orchestrator_leases[0],before)
})
test('FOR-47 concurrent heartbeat cannot overwrite a lease already extended by another request',async()=>{
  let f
  const newer=new Date(Date.now()+7200000).toISOString()
  f=setup({blocker:false,existingLease:true,fail:{orchestrator_leases:({op})=>{
    if(op==='update') f.db.orchestrator_leases[0].lease_until=newer
    return false
  }}})
  assert.equal((await f.call({action:'heartbeat',execution_id:f.db.orchestrator_leases[0].execution_id})).status,409)
  assert.equal(f.db.orchestrator_leases[0].lease_until,newer)
})
test('FOR-47 heartbeat rejects invalid duration without mutating lease',async()=>{
  const f=setup({blocker:false,existingLease:true})
  const before={...f.db.orchestrator_leases[0]}
  assert.equal((await f.call({action:'heartbeat',execution_id:before.execution_id,extend_minutes:'bad'})).status,400)
  assert.deepEqual(f.db.orchestrator_leases[0],before)
})
