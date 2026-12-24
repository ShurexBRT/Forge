import type { User } from '@supabase/supabase-js'
import { supabase } from '../lib/supabase'
import { stagesFromRuns, type AgentRunRow } from '../lib/agentStages'
import type {
  AgentRole,
  CreateProjectInput,
  CreateTicketInput,
  Priority,
  Project,
  Ticket,
  TicketComment,
  TicketStatus,
  TicketType,
} from '../types'

interface ProjectRow {
  id: string
  key: string
  name: string
  description: string
  github_repo: string | null
  created_at: string
}

interface CriterionRow {
  id: string
  text: string
  done: boolean
  sort_order: number
}

interface CommentRow {
  id: string
  author_name: string
  author_type: 'human' | 'agent' | 'system'
  body: string
  created_at: string
}

interface RuntimeBlockerRow { status: 'active' | 'resolved'; reason: string; source_role: AgentRole }

interface ActivityRow {
  id: string
  actor_name: string
  action: string
  created_at: string
}

interface TicketRow {
  id: string
  ticket_number: number
  project_id: string
  title: string
  description: string
  type: TicketType
  priority: Priority
  status: TicketStatus
  assigned_agent: AgentRole | null
  workflow_version: 'legacy' | 'atomic'
  branch: string | null
  pull_request: string | null
  created_at: string
  acceptance_criteria?: CriterionRow[]
  ticket_comments?: CommentRow[]
  agent_runs?: AgentRunRow[]
  ticket_runtime_blockers?: RuntimeBlockerRow | RuntimeBlockerRow[] | null
  ticket_activity?: ActivityRow[]
}

function client() {
  if (!supabase) throw new Error('Supabase is not configured.')
  return supabase
}

function displayTimestamp(timestamp: string) {
  const value = new Date(timestamp)
  const deltaSeconds = Math.max(0, Math.round((Date.now() - value.getTime()) / 1000))

  if (deltaSeconds < 60) return 'Just now'
  if (deltaSeconds < 3600) return `${Math.floor(deltaSeconds / 60)}m ago`
  if (deltaSeconds < 86400) return `${Math.floor(deltaSeconds / 3600)}h ago`
  return value.toLocaleDateString()
}

function projectFromRow(row: ProjectRow): Project {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    githubRepo: row.github_repo ?? undefined,
    createdAt: row.created_at,
  }
}

function commentsFromRows(rows: CommentRow[] = []): TicketComment[] {
  return [...rows]
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map((row) => ({
      id: row.id,
      author: row.author_name,
      authorType: row.author_type,
      body: row.body,
      createdAt: row.created_at,
    }))
}

function ticketFromRow(row: TicketRow, project: Project): Ticket {
  const blockers = row.ticket_runtime_blockers
  const activeBlocker = (Array.isArray(blockers) ? blockers : blockers ? [blockers] : []).find((item) => item.status === 'active')
  return {
    id: row.id,
    key: `${project.key}-${row.ticket_number}`,
    title: row.title,
    description: row.description,
    projectId: row.project_id,
    type: row.type,
    priority: row.priority,
    status: row.status,
    assignedAgent: row.assigned_agent ?? undefined,
    workflowVersion: row.workflow_version,
    branch: row.branch ?? undefined,
    pullRequest: row.pull_request ?? undefined,
    criteria: [...(row.acceptance_criteria ?? [])]
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((criterion) => ({ id: criterion.id, text: criterion.text, done: criterion.done })),
    stages: stagesFromRuns(row.agent_runs),
    runtimeBlocker: activeBlocker ? { reason: activeBlocker.reason, sourceRole: activeBlocker.source_role } : undefined,
    comments: commentsFromRows(row.ticket_comments),
    activity: [...(row.ticket_activity ?? [])]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((item) => ({
        id: item.id,
        actor: item.actor_name,
        action: item.action,
        timestamp: displayTimestamp(item.created_at),
      })),
    createdAt: row.created_at,
  }
}

export async function fetchForgeData() {
  const db = client()
  const { data: projectData, error: projectError } = await db
    .from('projects')
    .select('id,key,name,description,github_repo,created_at')
    .order('created_at', { ascending: true })

  if (projectError) throw projectError

  const projects = (projectData as ProjectRow[]).map(projectFromRow)
  if (projects.length === 0) return { projects, tickets: [] as Ticket[] }

  const { data: ticketData, error: ticketError } = await db
    .from('tickets')
    .select(`
      id,ticket_number,project_id,title,description,type,priority,status,assigned_agent,workflow_version,branch,pull_request,created_at,
      acceptance_criteria(id,text,done,sort_order),
      ticket_comments(id,author_name,author_type,body,created_at),
      agent_runs(id,role,status,note,report,created_at,completed_at),
      ticket_runtime_blockers(status,reason,source_role),
      ticket_activity(id,actor_name,action,created_at)
    `)
    .order('created_at', { ascending: false })

  if (ticketError) throw ticketError

  const projectById = new Map(projects.map((project) => [project.id, project]))
  const tickets = (ticketData as TicketRow[]).flatMap((row) => {
    const project = projectById.get(row.project_id)
    return project ? [ticketFromRow(row, project)] : []
  })

  return { projects, tickets }
}

export async function createProject(input: CreateProjectInput, user: User) {
  const db = client()
  const { data, error } = await db
    .from('projects')
    .insert({
      key: input.key.trim().toUpperCase(),
      name: input.name.trim(),
      description: input.description.trim(),
      github_repo: input.githubRepo?.trim() || null,
      created_by: user.id,
    })
    .select('id,key,name,description,github_repo,created_at')
    .single()

  if (error) throw error
  return projectFromRow(data as ProjectRow)
}

export async function createTicket(project: Project, input: CreateTicketInput) {
  const { error } = await client().rpc('forge_create_ticket', {
    p_project_id: project.id, p_title: input.title.trim(), p_description: input.description.trim(),
    p_type: input.type, p_priority: input.priority, p_criteria: input.criteria,
  })
  if (error) throw error
}

export async function updateTicketStatus(ticketId: string, status: TicketStatus) {
  const db = client()
  const { error } = await db.from('tickets').update({ status }).eq('id', ticketId)
  if (error) throw error
}

export async function updateCriterion(ticketId: string, criterionId: string, done: boolean) {
  const db = client()
  const { error } = await db
    .from('acceptance_criteria')
    .update({ done })
    .eq('id', criterionId)
    .eq('ticket_id', ticketId)

  if (error) throw error
}

export async function addTicketComment(ticketId: string, body: string, user: User) {
  const db = client()
  const authorName = user.email?.split('@')[0] || 'Human'
  const { error } = await db.from('ticket_comments').insert({
    ticket_id: ticketId,
    author_id: user.id,
    author_name: authorName,
    author_type: 'human',
    body: body.trim(),
  })

  if (error) throw error
}

export async function resolveRuntimeBlocker(ticketId: string, reason: string) {
  const { data, error } = await client().functions.invoke('orchestrator-dispatch', {
    body: { action: 'unblock', ticket_id: ticketId, reason },
  })
  if (error) throw error
  if (!data?.ok) throw new Error('The blocker was not resolved.')
}

export async function replanLegacyTicket(ticketId: string, reason: string) {
  const { data, error } = await client().functions.invoke('orchestrator-dispatch', {
    body: { action: 'replan_legacy', ticket_id: ticketId, reason },
  })
  if (error) throw error
  if (!data?.ok) throw new Error('Legacy ticket was not replanned.')
}

export async function addAcceptanceCriterion(ticketId: string, text: string, sortOrder: number) {
  const { error } = await client().from('acceptance_criteria').insert({ ticket_id: ticketId, text, sort_order: sortOrder, done: false })
  if (error) throw error
}

export async function updateTicketDescription(ticketId: string, description: string) {
  const { error } = await client().from('tickets').update({ description }).eq('id', ticketId)
  if (error) throw error
}
