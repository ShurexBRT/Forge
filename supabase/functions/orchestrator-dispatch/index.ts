import { createClient } from 'npm:@supabase/supabase-js@2'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
function json(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } }) }

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
  try {
    const url = Deno.env.get('SUPABASE_URL')!
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) return json({ error: 'Missing authorization' }, 401)

    const userClient = createClient(url, anonKey, { global: { headers: { Authorization: authHeader } } })
    const service = createClient(url, serviceKey)
    const { data: userData, error: userError } = await userClient.auth.getUser()
    if (userError || !userData.user) return json({ error: 'Invalid session' }, 401)
    const { data: profile } = await service.from('profiles').select('id, role').eq('id', userData.user.id).maybeSingle()
    if (!profile || profile.role !== 'admin') return json({ error: 'Admin access required' }, 403)

    const body = await req.json().catch(() => ({}))
    if (body?.action === 'unblock' || body?.action === 'replan_legacy') {
      const ticketId = String(body?.ticket_id ?? '')
      const reason = String(body?.reason ?? '').trim()
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ticketId) || !reason || reason.length > 4000) {
        return json({ error: 'ticket_id and reason are required' }, 400)
      }
      const result = await service.rpc(body.action === 'unblock' ? 'forge_operator_unblock' : 'forge_operator_replan_legacy', {
        p_actor_id: userData.user.id, p_ticket_id: ticketId, p_reason: reason,
      })
      if (result.error || !result.data || ![200,400,403,404,409].includes(result.data.http_status)) throw new Error('Unable to verify operator resolution')
      return json(result.data, result.data.http_status)
    }
    const requestedMinutes = Number(body?.lease_minutes ?? 30)
    if (!Number.isFinite(requestedMinutes)) return json({ error: 'Invalid lease duration' }, 400)
    const leaseMinutes = Math.round(Math.max(5, Math.min(120, requestedMinutes)))
    const selectorResponse = await fetch(`${url}/functions/v1/orchestrator-dry-run`, {
      method: 'POST',
      headers: { Authorization: authHeader, apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_key: body?.project_key ?? undefined }),
    })
    const selector = await selectorResponse.json()
    if (!selectorResponse.ok) return json({ error: 'Selector failed', selector }, selectorResponse.status)
    const selected = selector?.selected
    if (!selected) return json({ dispatched: false, reason: 'No eligible ticket', selector })
    if (!selected.agent_id || !selected.required_role) return json({ error: 'Selected ticket has no enabled agent identity', selected }, 409)

    // Resolve a scoped active credential by ID only; never read or expose agent token material.
    // The reservation RPC revalidates credential, project, role, guards and lease under lock.
    const ticketResult = await service.from('tickets').select('id,project_id').eq('id', selected.ticket_id).maybeSingle()
    if (ticketResult.error) throw new Error('Unable to verify selected ticket')
    if (!ticketResult.data) return json({ dispatched: false, reason: 'Selected ticket no longer exists', selected }, 409)
    const credentialResult = await service.from('agent_credentials').select('id')
      .eq('project_id', ticketResult.data.project_id).eq('agent_id', selected.agent_id)
      .eq('active', true).is('revoked_at', null).order('created_at').limit(1).maybeSingle()
    if (credentialResult.error) throw new Error('Unable to verify dispatch credential')
    if (!credentialResult.data) return json({ dispatched: false, reason: 'No active scoped credential', selected }, 409)
    const reservation = await service.rpc('forge_execution_action', {
      p_action: 'reserve', p_credential_id: credentialResult.data.id,
      p_ticket_id: selected.ticket_id, p_execution_id: null, p_result: null,
      p_note: '', p_report: '', p_extend_minutes: leaseMinutes, p_reason: '',
    })
    if (reservation.error || !reservation.data) throw new Error('Unable to verify atomic reservation')
    if (reservation.data.http_status !== 200 || !reservation.data.lease) {
      return json({ dispatched: false, reason: reservation.data.error || 'Reservation rejected', selected }, [400,403,404,409].includes(reservation.data.http_status) ? reservation.data.http_status : 500)
    }
    const lease = reservation.data.lease

    return json({
      dispatched: true,
      execution_id: lease.execution_id,
      lease,
      selected,
      next_step: 'Runner must call Agent Gateway claim with this execution_id before doing work.',
    }, 201)
  } catch (error) {
    console.error(error)
    return json({ error: error instanceof Error ? error.message : 'Unexpected error' }, 500)
  }
})
