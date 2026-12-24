// Real Chromium UI smoke. Only isolated local Supabase and Vite are allowed.
import assert from 'node:assert/strict'
import console from 'node:console'
import process from 'node:process'
import { createHash, randomBytes } from 'node:crypto'
import { chromium } from 'playwright'
import { createClient } from '@supabase/supabase-js'
const url = process.env.API_URL
assert.equal(url,'http://127.0.0.1:54321')
const frontend='http://127.0.0.1:4173/'
const service=createClient(url,process.env.SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}})
const ok = result => { assert.ifError(result.error); return result.data }
const nonce=randomBytes(6).toString('hex')
async function user(role) {
  const email=role+'-browser-'+nonce+'@example.invalid'
  const password=randomBytes(20).toString('hex')
  const {user}=ok(await service.auth.admin.createUser({email,password,email_confirm:true}))
  ok(await service.from('profiles').update({role}).eq('id',user.id))
  return { email,password,id:user.id }
}
const admin=await user('admin'),member=await user('member')
const project=ok(await service.from('projects').insert({key:'QABROWSER',name:'Browser QA fixture',created_by:admin.id}).select().single())
ok(await service.from('project_members').upsert({project_id:project.id,user_id:member.id,access_role:'member'}))
ok(await service.from('project_direction').upsert({project_id:project.id,status:'defined'}))
const legacy=ok(await service.from('tickets').insert({project_id:project.id,title:'Legacy browser fixture',type:'Task',priority:'Low',status:'QA',assigned_agent:'QA',created_by:admin.id,workflow_version:'legacy'}).select().single())
const planner=ok(await service.from('agents').select('id,default_permissions').eq('role','Planner').eq('status','active').limit(1).single())
ok(await service.from('project_agents').upsert({project_id:project.id,agent_id:planner.id,enabled:true,permissions:planner.default_permissions}))
const token=randomBytes(32).toString('hex')
ok(await service.from('agent_credentials').insert({project_id:project.id,agent_id:planner.id,token_hash:createHash('sha256').update(token).digest('hex'),token_prefix:token.slice(0,8),label:'Local browser smoke'}))
const browser=await chromium.launch({headless:true})
const page=await browser.newPage({viewport:{width:1440,height:1000}})
const errors=[]
page.on('pageerror',error=>errors.push(error.message))
page.setDefaultTimeout(30000)
async function login(account) {
  await page.goto(frontend)
  await page.getByLabel('Email',{exact:true}).fill(account.email)
  await page.getByLabel('Password',{exact:true}).fill(account.password)
  await page.getByRole('button',{name:'Sign in',exact:true}).click()
  await page.locator('.project-item').filter({hasText:'Browser QA fixture'}).click()
  await page.getByRole('heading',{name:'Browser QA fixture'}).waitFor()
}
async function open(title) { await page.locator('.ticket-card').filter({hasText:title}).click(); await page.locator('.ticket-panel').waitFor() }
async function close() { await page.getByRole('button',{name:'Close ticket'}).click() }
async function agent(body) {
  const r=await globalThis.fetch(url+'/functions/v1/agent-gateway',{method:'POST',headers:{'content-type':'application/json',apikey:process.env.ANON_KEY,'x-forge-agent-token':token},body:JSON.stringify(body)})
  assert.equal(r.status,200,'local agent mutation failed')
  return r.json()
}
try {
  await login(member)
  await page.getByRole('button',{name:'New ticket',exact:true}).click()
  await page.getByPlaceholder('Ticket title').fill('Browser-created ticket')
  await page.getByPlaceholder('Describe the problem, goal and expected behavior...').fill('Browser smoke: genuine task description')
  await page.getByLabel('Acceptance criteria',{exact:true}).fill('Acceptance criterion entered in browser')
  await page.getByRole('button',{name:'Create ticket',exact:true}).click()
  await page.locator('.ticket-card').filter({hasText:'Browser-created ticket'}).waitFor()
  await open('Browser-created ticket')
  assert.equal(await page.locator('.criterion-row input').isDisabled(),true)
  assert.equal(await page.getByText('Acceptance criterion entered in browser',{exact:true}).isVisible(),true)
  await close()
  assert.equal(await page.locator('.quick-move').count(),0)
  console.log('PASS: browser member login, atomic creation and read-only verification')
  await page.getByRole('button',{name:'Sign out'}).click()
  await page.getByRole('heading',{name:'Sign in to Forge'}).waitFor()
  await login(admin)
  await page.getByText('Cloud · admin',{exact:true}).waitFor()
  const ticket=ok(await service.from('tickets').select('id,ticket_number').eq('project_id',project.id).eq('title','Browser-created ticket').single())
  const key=project.key+'-'+ticket.ticket_number
  await page.getByRole('combobox',{name:'Move '+key}).selectOption('Ready')
  await page.locator('.ticket-card').filter({hasText:'Browser-created ticket'}).getByText('Planner',{exact:true}).waitFor()
  console.log('PASS: browser operator planning automatically assigns Planner')
  const claim=await agent({action:'claim',ticket_key:key})
  await agent({action:'handoff',ticket_key:key,execution_id:claim.execution_id,result:'BLOCKED',note:'UI fixture blocker',report:'Local evidence'})
  await page.reload()
  await page.locator('.project-item').filter({hasText:'Browser QA fixture'}).click()
  await open('Browser-created ticket')
  await page.getByText('Blocked · Planner',{exact:true}).waitFor()
  await page.locator('.stage-blocked').filter({hasText:'Planner'}).waitFor()
  await page.getByLabel('Resolution reason').fill('Local operator confirmed the fixture can safely retry')
  await page.getByRole('button',{name:'Resolve blocker for retry'}).click()
  await page.getByText('Blocked · Planner',{exact:true}).waitFor({state:'hidden'})
  const retry=await agent({action:'claim',ticket_key:key})
  assert.notEqual(retry.execution_id,claim.execution_id)
  await page.reload()
  await page.locator('.project-item').filter({hasText:'Browser QA fixture'}).click()
  await open('Browser-created ticket')
  await page.locator('.stage-active').filter({hasText:'Planner'}).waitFor()
  await close()
  console.log('PASS: browser BLOCKED state, explicit unblock and fresh active retry')
  await open('Legacy browser fixture')
  await page.getByText('Legacy workflow · held for reconciliation',{exact:true}).waitFor()
  await page.getByLabel('Legacy description').fill('Actual legacy scope supplied by operator')
  await page.getByRole('button',{name:'Save description'}).click()
  await page.getByText('Actual legacy scope supplied by operator',{exact:true}).waitFor()
  await page.getByLabel('Add acceptance criterion').fill('Real legacy criterion')
  await page.getByRole('button',{name:'Add criterion',exact:true}).click()
  await page.locator('.criteria-list').getByText('Real legacy criterion',{exact:true}).waitFor()
  await page.getByLabel('Replan reason').fill('Explicit browser operator replan')
  await page.getByRole('button',{name:'Restart at Planner'}).click()
  await page.getByText('Legacy workflow · held for reconciliation',{exact:true}).waitFor({state:'hidden'})
  const current=ok(await service.from('tickets').select('status,assigned_agent,workflow_version').eq('id',legacy.id).single())
  assert.deepEqual(current,{status:'Ready',assigned_agent:'Planner',workflow_version:'atomic'})
  assert.deepEqual(errors,[])
  console.log('PASS: browser legacy scope completion and audited restart at Planner; no uncaught page errors')
} finally {await browser.close()}
