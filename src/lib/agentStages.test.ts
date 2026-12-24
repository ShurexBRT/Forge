import { describe, expect, it } from 'vitest'
import { stagesFromRuns, type AgentRunRow } from './agentStages'

const blocked: AgentRunRow = {
  id: 'one', role: 'QA', status: 'active', created_at: '2026-01-01T00:00:00Z',
  completed_at: '2026-01-01T00:01:00Z', note: 'Needs operator', report: null,
}

describe('agent runtime stage state', () => {
  it('shows a closed BLOCKED attempt rather than an active worker', () => {
    expect(stagesFromRuns([blocked]).find((stage) => stage.role === 'QA')?.status).toBe('blocked')
  })
  it('shows an active fresh retry rather than the historical blocker', () => {
    const retry: AgentRunRow = { ...blocked, id: 'two', created_at: '2026-01-02T00:00:00Z', completed_at: null }
    expect(stagesFromRuns([retry, blocked]).find((stage) => stage.role === 'QA')?.status).toBe('active')
  })
  it('leaves missing roles pending', () => {
    expect(stagesFromRuns()).toHaveLength(6)
    expect(stagesFromRuns().every((stage) => stage.status === 'pending')).toBe(true)
  })
})
