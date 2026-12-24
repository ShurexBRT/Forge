import { createClient } from 'npm:@supabase/supabase-js@2'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-forge-agent-token',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })
}
async function sha256(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('')
}
function roleStatuses(role: string) {
  if (role === 'Planner' || role === 'Builder') return ['Ready', 'In Progress']
  if (role === 'Reviewer') return ['Review']
  if (role === 'QA' || role === 'Browser') return ['QA']
  if (role === 'Release') return ['Ready to Release']
  return []
}
function priorityScore(priority: string) { return { Urgent: 0, High: 1, Medium: 2, Low: 3 }[priority] ?? 9 }

// An absent optional row is valid only after a successful query. Do not
// interpret a failed safety check as an absent blocker or execution lease.
function requireSafetyCheck(result: { error: unknown }, check: string) {
  if (result.error) throw new Error(`Unable to verify ${check}; retry only after state is confirmed.`)
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
  try {
    const rawToken = req.headers.get('x-forge-agent-token')
    if (!rawToken) return json({ error: 'Missing x-forge-agent-token' }, 401)
    const url = Deno.env.get('SUPABASE_URL')!
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const service = createClient(url, serviceKey)
    const tokenHash = await sha256(rawToken)
    const { data: credential, error: credentialError } = await service
      .from('agent_credentials')
      .select('id, project_id, agent_id, active, agents(id, name, role, status), projects(id, key, name)')
      .eq('token_hash', tokenHash).eq('active', true).maybeSingle()
    if (credentialError) throw credentialError
    if (!credential) return json({ error: 'Invalid or revoked agent token' }, 401)
    const agent = credential.agents as any
    const project = credential.projects as any
    if (!agent || agent.status !== 'active') return json({ error: 'Agent is disabled' }, 403)
    const { data: assignment } = await service.from('project_agents')
      .select('enabled, specialization, permissions')
      .eq('project_id', credential.project_id).eq('agent_id', credential.agent_id).maybeSingle()
    if (!assignment?.enabled) return json({ error: 'Agent is not enabled for this project' }, 403)
    await service.from('agent_credentials').update({ last_used_at: new Date().toISOString() }).eq('id', credential.id)
    const body = await req.json().catch(() => ({}))
    const action = String(body?.action ?? '')

    async function resolveTicket() {
      if (body?.ticket_id) {
        const result = await service.from('tickets').select('*').eq('id', String(body.ticket_id)).eq('project_id', credential.project_id).maybeSingle()
        requireSafetyCheck(result, 'ticket ownership')
        return result.data
      }
      const key = String(body?.ticket_key ?? '')
      const match = key.match(/^([A-Z][A-Z0-9]{1,9})-(\d+)$/)
      if (!match || match[1] !== project.key) return null
      const result = await service.from('tickets').select('*').eq('project_id', credential.project_id).eq('ticket_number', Number(match[2])).maybeSingle()
      requireSafetyCheck(result, 'ticket ownership')
      return result.data
    }

    async function guard(ticket: any) {
      const blockers: string[] = []
      const warnings: string[] = []
      const [directionResult, decisionsResult, depsResult, blockerResult] = await Promise.all([
        service.from('project_direction').select('status').eq('project_id', credential.project_id).maybeSingle(),
        service.from('decision_requests').select('id, title').eq('ticket_id', ticket.id).eq('status', 'open'),
        service.from('ticket_dependencies').select('depends_on_ticket_id').eq('ticket_id', ticket.id),
        service.from('ticket_runtime_blockers').select('id, source_role, reason, created_at').eq('ticket_id', ticket.id).eq('status', 'active').maybeSingle(),
      ])
      requireSafetyCheck(directionResult, 'Product Direction')
      requireSafetyCheck(decisionsResult, 'open Decision Requests')
      requireSafetyCheck(depsResult, 'ticket dependencies')
      requireSafetyCheck(blockerResult, 'runtime blocker')
      const direction = directionResult.data
      const decisions = decisionsResult.data
      const deps = depsResult.data
      const runtimeBlocker = blockerResult.data
      if (!Array.isArray(decisions) || !Array.isArray(deps)) throw new Error('Unable to verify ticket safety lists; retry only after state is confirmed.')
      const directionStatus = direction?.status ?? 'unreviewed'
      if (directionStatus !== 'defined') {
        if (agent.role !== 'Planner') blockers.push(`Product Direction is ${directionStatus}; only Planner may inspect/escalate.`)
        else warnings.push(`Product Direction is ${directionStatus}; do not hand off implementation without alignment.`)
      }
      for (const decision of decisions ?? []) blockers.push(`Open Decision Request: ${decision.title}`)
      if (runtimeBlocker) blockers.push(`Runtime blocker from ${runtimeBlocker.source_role}: ${runtimeBlocker.reason || 'Blocked handoff requires explicit retry.'}`)
      const depIds = (deps ?? []).map((d) => d.depends_on_ticket_id)
      if (depIds.length) {
        const depResult = await service.from('tickets').select('id, ticket_number, title, status, projects(key)').in('id', depIds)
        requireSafetyCheck(depResult, 'dependency ticket states')
        const depTickets = depResult.data
        if (!Array.isArray(depTickets) || depIds.some((id) => !depTickets.some((dep) => dep.id === id))) {
          throw new Error('Unable to verify every dependency ticket; retry only after state is confirmed.')
        }
        for (const dep of depTickets) if (dep.status !== 'Done') {
          const depProject = Array.isArray(dep.projects) ? dep.projects[0] : dep.projects
          blockers.push(`Blocked by ${depProject?.key ?? 'ticket'}-${dep.ticket_number}: ${dep.title} [${dep.status}]`)
        }
      }
      return { blockers, warnings, direction_status: directionStatus }
    }

    // Selection is advisory. The database transaction makes the final decision;
    // do not expire or mutate leases while reading ticket context.
    async function getActiveLease(ticketId: string) {
      const result = await service.from('orchestrator_leases').select('*').eq('ticket_id', ticketId).eq('status', 'active').maybeSingle()
      requireSafetyCheck(result, 'active lease ownership')
      return result.data && Date.parse(result.data.lease_until) > Date.now() ? result.data : null
    }

    async function executionAction(action: string, ticketId: string | null = null) {
      const executionId = body?.execution_id == null || body.execution_id === '' ? null : String(body.execution_id)
      if (executionId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(executionId)) {
        return { http_status: 400, error: 'Invalid execution_id' }
      }
      const minutes = Number(body?.extend_minutes ?? 30)
      if (action === 'heartbeat' && !Number.isFinite(minutes)) return { http_status: 400, error: 'Invalid heartbeat duration' }
      const result = await service.rpc('forge_execution_action', {
        p_action: action,
        p_credential_id: credential.id,
        p_ticket_id: ticketId,
        p_execution_id: executionId,
        p_result: action === 'handoff' ? String(body?.result ?? '').toUpperCase() : null,
        p_note: String(body?.note ?? ''),
        p_report: String(body?.report ?? ''),
        p_extend_minutes: action === 'heartbeat' ? Math.round(Math.max(5, Math.min(60, minutes))) : 30,
        p_reason: String(body?.reason ?? ''),
      })
      requireSafetyCheck(result, 'atomic execution outcome')
      if (!result.data || ![200,400,403,404,409].includes(result.data.http_status)) throw new Error('Unable to verify execution receipt.')
      return result.data
    }

    async function executionResponse(receipt: any, ticket: any, gates?: any) {
      if (receipt.http_status !== 200) return json(receipt, receipt.http_status)
      // The RPC is committed. A failed subsequent context read must never
      // misreport a durable transaction as a failed mutation.
      try {
        const fresh = await service.from('tickets').select('*').eq('id', ticket.id).eq('project_id', credential.project_id).single()
        requireSafetyCheck(fresh, 'committed ticket context')
        if (!fresh.data) throw new Error('Committed ticket context unavailable')
        return json({ ...(await bundle(fresh.data)), ...(gates ? { guard: gates } : {}), ...receipt, receipt })
      } catch {
        return json({ ...receipt, receipt, warning: 'Execution committed; refresh ticket context with get_ticket.' })
      }
    }

    async function bundle(ticket: any) {
      const [criteriaResult, commentsResult, runsResult, directionResult, decisionsResult, depsResult, leaseResult, blockerResult] = await Promise.all([
        service.from('acceptance_criteria').select('*').eq('ticket_id', ticket.id).order('sort_order'),
        service.from('ticket_comments').select('*').eq('ticket_id', ticket.id).order('created_at'),
        service.from('agent_runs').select('*').eq('ticket_id', ticket.id).order('created_at'),
        service.from('project_direction').select('*').eq('project_id', credential.project_id).maybeSingle(),
        service.from('decision_requests').select('*').eq('project_id', credential.project_id).eq('status', 'open').order('created_at'),
        service.from('ticket_dependencies').select('depends_on_ticket_id').eq('ticket_id', ticket.id),
        service.from('orchestrator_leases').select('execution_id, agent_id, agent_role, status, acquired_at, lease_until, heartbeat_at').eq('ticket_id', ticket.id).eq('status', 'active').maybeSingle(),
        service.from('ticket_runtime_blockers').select('*').eq('ticket_id', ticket.id).eq('status', 'active').maybeSingle(),
      ])
      for (const result of [criteriaResult, commentsResult, runsResult, directionResult, decisionsResult, depsResult, leaseResult, blockerResult]) {
        requireSafetyCheck(result, 'ticket context')
      }
      const depIds = (depsResult.data ?? []).map((d) => d.depends_on_ticket_id)
      let dependencyTickets: any[] = []
      if (depIds.length) {
        const result = await service.from('tickets').select('id, ticket_number, title, status, projects(key)').in('id', depIds)
        requireSafetyCheck(result, 'dependency ticket context')
        if (!Array.isArray(result.data) || depIds.some(id => !result.data.some(dep => dep.id === id))) throw new Error('Dependency ticket context incomplete')
        dependencyTickets = result.data
      }
      return {
        ticket, criteria: criteriaResult.data ?? [], comments: commentsResult.data ?? [], agent_runs: runsResult.data ?? [],
        project_direction: directionResult.data, open_decisions: decisionsResult.data ?? [], dependencies: dependencyTickets,
        active_lease: leaseResult.data, active_runtime_blocker: blockerResult.data, project,
        agent: { id: agent.id, name: agent.name, role: agent.role, specialization: assignment.specialization, permissions: assignment.permissions },
      }
    }

    if (action === 'next_ticket') {
      const { data, error } = await service.from('tickets').select('*').eq('project_id', credential.project_id).eq('assigned_agent', agent.role).in('status', roleStatuses(agent.role)).limit(50)
      if (error) throw error
      const candidates = [...(data ?? [])].sort((a, b) => priorityScore(a.priority) - priorityScore(b.priority) || a.ticket_number - b.ticket_number)
      for (const ticket of candidates) {
        const gates = await guard(ticket)
        const lease = await getActiveLease(ticket.id)
        if (!gates.blockers.length && !lease) return json({ ...(await bundle(ticket)), guard: gates })
      }
      return json({ ticket: null, project, agent: { name: agent.name, role: agent.role } })
    }

    if (action === 'get_ticket') {
      const ticket = await resolveTicket()
      if (!ticket) return json({ error: 'Ticket not found for this project' }, 404)
      return json({ ...(await bundle(ticket)), guard: await guard(ticket) })
    }

    if (action === 'claim') {
      const ticket = await resolveTicket()
      if (!ticket) return json({ error: 'Ticket not found for this project' }, 404)
      const gates = await guard(ticket)
      if (gates.blockers.length) return json({ error: 'Ticket is blocked', blockers: gates.blockers }, 409)
      return executionResponse(await executionAction('claim', ticket.id), ticket, gates)
    }

    if (action === 'heartbeat' || action === 'release_lease') {
      const receipt = await executionAction(action)
      return json(receipt, receipt.http_status)
    }

    if (action === 'decision_request') {
      const ticket = await resolveTicket()
      if (!ticket) return json({ error: 'Ticket not found for this project' }, 404)
      const title = String(body?.title ?? '').trim(), question = String(body?.question ?? '').trim()
      if (!title || !question) return json({ error: 'title and question are required' }, 400)
      const { data, error } = await service.from('decision_requests').insert({ project_id: credential.project_id, ticket_id: ticket.id, requested_by_agent_id: agent.id, title, context: String(body?.context ?? ''), question, options: Array.isArray(body?.options) ? body.options : [] }).select('*').single()
      if (error) throw error
      await service.from('ticket_comments').insert({ ticket_id: ticket.id, author_name: agent.name, author_type: 'agent', body: `Decision request created: ${title}\n\n${question}` })
      return json({ decision_request: data }, 201)
    }

    if (action === 'unblock') {
      const ticket = await resolveTicket()
      if (!ticket) return json({ error: 'Ticket not found for this project' }, 404)
      const resolutionNote = String(body?.reason ?? '').trim()
      if (!resolutionNote) return json({ error: 'reason is required for an auditable unblock.' }, 400)
      const { data: blocker } = await service.from('ticket_runtime_blockers').select('*').eq('ticket_id', ticket.id).eq('status', 'active').maybeSingle()
      if (!blocker) return json({ error: 'No active runtime blocker exists for this ticket.' }, 404)
      const now = new Date().toISOString()
      const { error } = await service.from('ticket_runtime_blockers').update({ status: 'resolved', resolved_at: now, resolved_by_actor: agent.name, resolution_note: resolutionNote }).eq('id', blocker.id)
      if (error) throw error
      await service.from('ticket_activity').insert({ ticket_id: ticket.id, actor_name: agent.name, actor_type: 'agent', action: `Runtime blocker resolved for retry: ${resolutionNote}` })
      await service.from('ticket_comments').insert({ ticket_id: ticket.id, author_name: agent.name, author_type: 'agent', body: `Runtime blocker resolved for retry.\n\nReason: ${resolutionNote}` })
      return json({ ok: true, ticket_id: ticket.id })
    }

    if (action === 'handoff') {
      const ticket = await resolveTicket()
      if (!ticket) return json({ error: 'Ticket not found for this project' }, 404)
      return executionResponse(await executionAction('handoff', ticket.id), ticket)
    }

    return json({ error: 'Unknown action' }, 400)
  } catch (error) {
    console.error(error)
    return json({ error: error instanceof Error ? error.message : 'Unexpected error' }, 500)
  }
})

