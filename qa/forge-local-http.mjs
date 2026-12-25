// Disposable local Supabase HTTP integration. Never accept a remote URL.
import assert from 'node:assert/strict'
import process from 'node:process'
import console from 'node:console'
import { createHash, randomBytes } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const url = process.env.API_URL
assert.equal(url, 'http://127.0.0.1:54321')
const anon = process.env.ANON_KEY
const serviceKey = process.env.SERVICE_ROLE_KEY
assert.ok(anon && serviceKey, 'local stack keys unavailable')
const options = { auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(url, serviceKey, options)
const fresh = () => createClient(url, anon, options)
const ok = (result, label) => {
  assert.ifError(result.error)
  assert.ok(result.data !== undefined, label)
  return result.data
}
const nonce = randomBytes(8).toString('hex')
async function login(role) {
  const email = role + '-' + nonce + '@example.invalid'
  const password = randomBytes(20).toString('hex')
  const { user } = ok(await service.auth.admin.createUser({ email, password, email_confirm: true }), 'create user')
  ok(await service.from('profiles').update({ role }).eq('id', user.id), 'set role')
  const client = fresh()
  const { session } = ok(await client.auth.signInWithPassword({ email, password }), 'actual auth session')
  assert.ok(session?.access_token)
  return { client, user, bearer: session.access_token }
}
const admin = await login('admin')
const member = await login('member')
const project = ok(await admin.client.from('projects').insert({ key: 'QALOCAL', name: 'Disposable local fixture', created_by: admin.user.id }).select().single(), 'admin project')
ok(await service.from('project_members').upsert({ project_id: project.id, user_id: member.user.id, access_role: 'member' }), 'membership')
ok(await service.from('project_direction').upsert({ project_id: project.id, status: 'defined' }), 'direction')
const agents = ok(await service.from('agents').select('id,role,default_permissions').eq('status', 'active'), 'agent registry')
const roles = ['Planner', 'Builder', 'Reviewer', 'QA', 'Browser', 'Release']
assert.ok(roles.every(role => agents.some(agent => agent.role === role)))
const tokens = new Map()
for (const role of roles) {
  const agent = agents.find(agent => agent.role === role)
  ok(await service.from('project_agents').upsert({ project_id: project.id, agent_id: agent.id, enabled: true, permissions: agent.default_permissions }), 'agent assignment')
  const token = randomBytes(32).toString('hex')
  tokens.set(role, token)
  ok(await service.from('agent_credentials').insert({ project_id: project.id, agent_id: agent.id, token_hash: createHash('sha256').update(token).digest('hex'), token_prefix: token.slice(0,8), label: 'Local HTTP fixture' }), 'scoped fixture credential')
}
const ticketId = ok(await member.client.rpc('forge_create_ticket',{p_project_id:project.id,p_title:'HTTP pilot',p_description:'Disposable full role flow',p_type:'Task',p_priority:'High',p_criteria:['Verified through local HTTP']}),'atomic member ticket creation')
const ticket = ok(await member.client.from('tickets').select().eq('id',ticketId).single(),'member ticket')
assert.equal(ticket.assigned_agent, null)
const criterion = ok(await member.client.from('acceptance_criteria').select().eq('ticket_id',ticket.id).single(),'atomic unchecked criterion')
assert.ok((await member.client.from('tickets').update({status:'Done'}).eq('id',ticket.id)).error)
assert.ok((await member.client.from('acceptance_criteria').update({done:true}).eq('id',criterion.id)).error)
const planned = ok(await admin.client.from('tickets').update({status:'Ready'}).eq('id',ticket.id).select().single(), 'admin planning')
assert.equal(planned.assigned_agent, 'Planner')
assert.ok((await admin.client.from('tickets').update({status:'Done'}).eq('id',ticket.id)).error)
console.log('PASS: actual Auth and PostgREST member/admin controls and planning')
const call = async (fn, body, headers, expected) => {
  const response = await globalThis.fetch(url+'/functions/v1/'+fn, { method:'POST', headers:{'content-type':'application/json',apikey:anon,...headers}, body:JSON.stringify(body), signal:globalThis.AbortSignal.timeout(90000) })
  const result = await response.json()
  assert.equal(response.status, expected, fn+' '+body.action+' returned '+response.status+' '+(result.error??result.reason??''))
  return result
}
const adminHeaders = { Authorization:'Bearer '+admin.bearer }
const memberHeaders = { Authorization:'Bearer '+member.bearer }
const dispatch = (headers, body, expected) => call('orchestrator-dispatch',body,headers,expected)
const gateway = (role, body, expected=200) => call('agent-gateway',body,{'x-forge-agent-token':tokens.get(role)},expected)
await dispatch(memberHeaders,{project_key:project.key},403)
const legacy = ok(await service.from('tickets').insert({project_id:project.id,title:'Legacy HTTP fixture',description:'Existing legacy scope',type:'Task',priority:'Low',status:'QA',assigned_agent:'QA',workflow_version:'legacy',created_by:admin.user.id}).select().single(),'legacy ticket')
ok(await service.from('acceptance_criteria').insert({ticket_id:legacy.id,text:'Preserved legacy criterion'}),'legacy criterion')
const legacyHistory = ok(await service.from('agent_runs').insert({ticket_id:legacy.id,role:'Builder',status:'passed',report:'Historic evidence',completed_at:new Date().toISOString()}).select().single(),'legacy history')
await gateway('QA',{action:'claim',ticket_id:legacy.id},409)
await dispatch(memberHeaders,{action:'replan_legacy',ticket_id:legacy.id,reason:'unauthorized'},403)
const key = project.key+'-'+ticket.ticket_number
for (const role of roles) {
  let reservation = await dispatch(adminHeaders,{project_key:project.key},201)
  assert.equal(reservation.selected.ticket_id,ticket.id)
  assert.equal(reservation.selected.required_role,role)
  let execution = reservation.execution_id
  let claim = await gateway(role,{action:'claim',ticket_key:key,execution_id:execution})
  assert.equal(claim.execution_id,execution)
  assert.equal(claim.warning,undefined)
  if(role==='QA') {
    const blocked = await gateway(role,{action:'handoff',ticket_key:key,execution_id:execution,result:'BLOCKED',note:'Local QA blocker',report:'Synthetic evidence only'})
    assert.equal(blocked.result,'BLOCKED')
    await gateway(role,{action:'unblock',ticket_key:key,reason:'Not an operator'},403)
    await dispatch(memberHeaders,{action:'unblock',ticket_id:ticket.id,reason:'Not an operator'},403)
    const denied = await dispatch(adminHeaders,{project_key:project.key},200)
    assert.equal(denied.dispatched,false)
    const view = ok(await admin.client.from('tickets').select('id,agent_runs(role,status,completed_at),ticket_runtime_blockers(status,reason,source_role)').eq('id',ticket.id).single(),'browser nested data')
    const blocker = Array.isArray(view.ticket_runtime_blockers) ? view.ticket_runtime_blockers[0] : view.ticket_runtime_blockers
    assert.equal(blocker.status,'active')
    assert.ok(view.agent_runs.some(run=>run.role==='QA'&&run.status==='active'&&run.completed_at))
    await dispatch(adminHeaders,{action:'unblock',ticket_id:ticket.id,reason:'Fixture verified safe to retry'},200)
    reservation = await dispatch(adminHeaders,{project_key:project.key},201)
    assert.notEqual(reservation.execution_id,execution)
    execution = reservation.execution_id
    claim = await gateway(role,{action:'claim',ticket_key:key,execution_id:execution})
    assert.equal(claim.execution_id,execution)
  }
  if(role==='Release') {
    await gateway(role,{action:'handoff',ticket_key:key,execution_id:execution,result:'PASS'},409)
    ok(await admin.client.from('acceptance_criteria').update({done:true}).eq('id',criterion.id),'operator verification')
  }
  const payload = {action:'handoff',ticket_key:key,execution_id:execution,result:'PASS',note:'Local '+role+' validation',report:'Disposable HTTP fixture'}
  const first = await gateway(role,payload)
  const retry = await gateway(role,payload)
  assert.deepEqual(first.receipt,retry.receipt)
  console.log('PASS: real HTTP '+role+' claim, handoff and durable retry')
}
const final = ok(await admin.client.from('tickets').select('status,assigned_agent,agent_runs(role,status,completed_at,execution_id),ticket_activity(actor_type,action)').eq('id',ticket.id).single(),'final state')
assert.equal(final.status,'Done')
assert.equal(final.assigned_agent,null)
assert.equal(final.agent_runs.filter(run=>run.execution_id&&run.status==='passed').length,6)
assert.equal(final.agent_runs.filter(run=>run.role==='QA'&&run.execution_id).length,2)
assert.ok(final.ticket_activity.some(entry=>entry.actor_type==='human'&&entry.action.includes('Runtime blocker resolved')))
assert.ok((await admin.client.from('acceptance_criteria').update({done:false}).eq('id',criterion.id)).error)
console.log('PASS: authentic local Supabase HTTP six-role workflow, operator BLOCKED/retry and Release gate')
await dispatch(adminHeaders,{action:'replan_legacy',ticket_id:legacy.id,reason:'Explicit operator decision for fixture'},200)
const replanned = ok(await admin.client.from('tickets').select('status,assigned_agent,workflow_version').eq('id',legacy.id).single(),'legacy replan')
assert.deepEqual(replanned,{status:'Ready',assigned_agent:'Planner',workflow_version:'atomic'})
const preserved = ok(await service.from('agent_runs').select().eq('id',legacyHistory.id).single(),'preserved history')
assert.deepEqual(preserved,legacyHistory)
console.log('PASS: legacy ticket held then explicitly replanned; prior evidence unchanged')
