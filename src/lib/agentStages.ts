import type { AgentRole, AgentStage, StageStatus } from '../types'

const AGENT_ROLES: AgentRole[] = ['Planner', 'Builder', 'Reviewer', 'QA', 'Browser', 'Release']
export interface AgentRunRow {
  id: string
  role: AgentRole
  status: Exclude<StageStatus, 'blocked'>
  note: string | null
  report: string | null
  created_at: string
  completed_at: string | null
}

export function stagesFromRuns(runs: AgentRunRow[] = []): AgentStage[] {
  const latest = new Map<AgentRole, AgentStage>()
  const ordered = [...runs].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
  for (const run of ordered) {
    latest.set(run.role, {
      role: run.role,
      status: run.status === 'active' && run.completed_at ? 'blocked' : run.status,
      note: run.note ?? undefined,
      report: run.report ?? undefined,
    })
  }
  return AGENT_ROLES.map((role) => latest.get(role) ?? { role, status: 'pending' })
}
