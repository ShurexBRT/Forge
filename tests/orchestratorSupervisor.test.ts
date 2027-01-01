import { describe, expect, it, vi } from 'vitest'
import { WorkerSupervisor } from '../orchestrator/runner/supervisor'
import type { ApprovedJob, SupervisorPorts, JournalEvent, JobReceipt } from '../orchestrator/runner/supervisor'

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const batchId = id(99)
const approvals: ApprovedJob[] = [54, 55, 56].map((number, i) => ({
  projectKey: 'FOR', projectId: id(1), ticketKey: `FOR-${number}`, ticketId: id(number),
  role: 'Builder', checkoutId: `slot-${i + 1}`, checkoutPath: `D:\\ORC\\slot-${i + 1}`,
  executionId: id(number + 100),
}))
const request = (jobs = approvals) => ({
  batchId, jobs: jobs.map(({ checkoutPath: _path, ...job }) => job),
})
const receipt = (job: ApprovedJob): JobReceipt => ({
  outcome: 'review_pending', ticketId: job.ticketId, ticketKey: job.ticketKey,
  executionId: job.executionId ?? id(1000),
})
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function fixture() {
  const events: JournalEvent[] = []
  const journal = {
    begin: vi.fn<SupervisorPorts['journal']['begin']>(async () => true),
    append: vi.fn<SupervisorPorts['journal']['append']>(async event => { events.push(event) }),
  }
  const launch = vi.fn<SupervisorPorts['launch']>(async job => receipt(job))
  const ports: SupervisorPorts = { journal, launch }
  return { ports, journal, launch, events }
}
const supervised = { mode: 'supervised' as const }

describe('bounded offline supervisor', () => {
  it('defaults to a dry run, with no journal or launch calls', async () => {
    const f = fixture()
    const supervisor = new WorkerSupervisor(request(), approvals, f.ports)
    expect(await supervisor.run()).toMatchObject({ outcome: 'dry_run', completed: [], unstarted: ['FOR-54', 'FOR-55', 'FOR-56'] })
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.journal.begin).not.toHaveBeenCalled()
    expect(f.journal.append).not.toHaveBeenCalled()
  })
  it.each([
    { ...request(), bogus: true },
    { batchId, jobs: [] },
    { batchId, jobs: [...request().jobs, request().jobs[0]] },
    { batchId, jobs: [{ ...request().jobs[0], projectKey: 'MAY' }] },
    { batchId, jobs: [{ ...request().jobs[0], ticketId: id(111) }] },
    { batchId, jobs: [{ ...request().jobs[0], role: 'Reviewer' }] },
    { batchId, jobs: [{ ...request().jobs[0], executionId: id(999) }] },
    { batchId, jobs: [{ ...request().jobs[0], checkoutPath: 'C:\\unauthorized' }] },
  ])('rejects invalid or unauthorized request %# before calling ports', input => {
    const f = fixture()
    expect(() => new WorkerSupervisor(input, approvals, f.ports, supervised)).toThrow()
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.journal.begin).not.toHaveBeenCalled()
  })
  it('rejects duplicate physical checkout spelling, nested paths and duplicate tickets or reservations', () => {
    const f = fixture()
    const cases: ApprovedJob[][] = [
      [approvals[0], { ...approvals[1], checkoutPath: 'd:\\orc\\SLOT-1' }],
      [approvals[0], { ...approvals[1], checkoutPath: 'D:\\ORC\\slot-1\\nested' }],
      [approvals[0], { ...approvals[1], ticketId: approvals[0].ticketId }],
      [approvals[0], { ...approvals[1], executionId: approvals[0].executionId }],
      [approvals[0], { ...approvals[1], checkoutId: approvals[0].checkoutId }],
      [approvals[0], { ...approvals[1], checkoutPath: 'D:\\ORC\\slot-1\\..\\slot-2' }],
    ]
    for (const jobs of cases) expect(() => new WorkerSupervisor(request(jobs), jobs, f.ports, supervised)).toThrow()
  })
  it.each([0, 4, 1.5, NaN])('rejects concurrency value %s', concurrency => {
    const f = fixture()
    expect(() => new WorkerSupervisor(request(), approvals, f.ports, { ...supervised, concurrency })).toThrow()
  })
  it('uses default single concurrency and records intent before launch', async () => {
    const f = fixture()
    const gate = deferred<JobReceipt>()
    f.launch.mockImplementationOnce(job => {
      expect(f.events.some(e => e.type === 'intent' && e.ticketKey === job.ticketKey)).toBe(true)
      return gate.promise
    })
    const supervisor = new WorkerSupervisor(request(), approvals, f.ports, supervised)
    const run = supervisor.run()
    await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(1))
    gate.resolve(receipt(approvals[0]))
    expect(await run).toMatchObject({ outcome: 'completed', completed: ['FOR-54','FOR-55','FOR-56'], unstarted: [] })
    expect(f.events.map(e => e.type)).toEqual(['intent','review_pending','intent','review_pending','intent','review_pending','batch_finished'])
  })
  it('allows exactly three distinct concurrent fake workers when explicitly configured', async () => {
    const f = fixture()
    const gates = approvals.map(() => deferred<JobReceipt>())
    f.launch.mockImplementation(job => gates[approvals.findIndex(a => a.ticketKey === job.ticketKey)].promise)
    const supervisor = new WorkerSupervisor(request(), approvals, f.ports, { ...supervised, concurrency: 3 })
    const run = supervisor.run()
    await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(3))
    expect(new Set(f.launch.mock.calls.map(([job]) => job.checkoutId)).size).toBe(3)
    gates.forEach((gate, i) => gate.resolve(receipt(approvals[i])))
    expect(await run).toMatchObject({ outcome: 'completed', completed: ['FOR-54','FOR-55','FOR-56'], unstarted: [] })
  })
  it('pauses without cancelling the active job and refuses to resume the same supervisor', async () => {
    const f = fixture()
    const gate = deferred<JobReceipt>()
    f.launch.mockImplementationOnce(() => gate.promise)
    const supervisor = new WorkerSupervisor(request(), approvals, f.ports, supervised)
    const run = supervisor.run()
    await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(1))
    supervisor.pause()
    expect(f.launch.mock.calls[0][1].aborted).toBe(false)
    gate.resolve(receipt(approvals[0]))
    expect(await run).toMatchObject({ outcome: 'paused', completed: ['FOR-54'], unstarted: ['FOR-55','FOR-56'] })
    expect(f.launch).toHaveBeenCalledTimes(1)
    await expect(supervisor.run()).rejects.toThrow()
  })
  it('does not start after pause races with durable intent', async () => {
    const f = fixture()
    const gate = deferred<void>()
    f.journal.append.mockImplementationOnce(() => gate.promise)
    const supervisor = new WorkerSupervisor(request(), approvals, f.ports, supervised)
    const run = supervisor.run()
    await vi.waitFor(() => expect(f.journal.append).toHaveBeenCalledTimes(1))
    supervisor.pause()
    gate.resolve()
    expect(await run).toMatchObject({ outcome: 'paused', completed: [], unstarted: ['FOR-54','FOR-55','FOR-56'] })
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.events.some(e => e.type === 'not_started')).toBe(true)
  })
  it('stops, signals the running worker, and waits for its settlement before returning', async () => {
    const f = fixture()
    const gate = deferred<JobReceipt>()
    f.launch.mockImplementationOnce(() => gate.promise)
    const supervisor = new WorkerSupervisor(request(), approvals, f.ports, supervised)
    let settled = false
    const run = supervisor.run().finally(() => { settled = true })
    await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(1))
    supervisor.stop()
    expect(f.launch.mock.calls[0][1].aborted).toBe(true)
    expect(settled).toBe(false)
    gate.reject(new Error('uncertain exit'))
    expect(await run).toMatchObject({ outcome: 'needs_reconciliation', completed: [], unstarted: ['FOR-55','FOR-56'] })
    expect(f.launch).toHaveBeenCalledTimes(1)
  })
  it('stops the whole batch on failure and aborts other active workers without retry', async () => {
    const f = fixture()
    const first = deferred<JobReceipt>(), second = deferred<JobReceipt>()
    f.launch.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
    const supervisor = new WorkerSupervisor(request(), approvals, f.ports, { ...supervised, concurrency: 2 })
    const run = supervisor.run()
    await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(2))
    first.reject(new Error('lost reply'))
    await vi.waitFor(() => expect(f.launch.mock.calls[1][1].aborted).toBe(true))
    second.reject(new Error('stopped'))
    expect(await run).toMatchObject({ outcome: 'needs_reconciliation', completed: [], unstarted: ['FOR-56'] })
    expect(f.launch).toHaveBeenCalledTimes(2)
    expect(f.events.some(e => e.type === 'needs_reconciliation')).toBe(true)
  })
  it('refuses an existing journal and fails closed on journal failure before launch', async () => {
    const existing = fixture()
    existing.journal.begin.mockResolvedValue(false)
    expect(await new WorkerSupervisor(request(), approvals, existing.ports, supervised).run()).toMatchObject({ outcome: 'needs_reconciliation' })
    expect(existing.launch).not.toHaveBeenCalled()
    const broken = fixture()
    broken.journal.append.mockRejectedValueOnce(new Error('disk unavailable'))
    expect(await new WorkerSupervisor(request(), approvals, broken.ports, supervised).run()).toMatchObject({ outcome: 'needs_reconciliation' })
    expect(broken.launch).not.toHaveBeenCalled()
  })
  it('rechecks stop after a pending journal reservation and launches nothing', async () => {
    const f = fixture()
    const begin = deferred<boolean>()
    f.journal.begin.mockImplementationOnce(() => begin.promise)
    const supervisor = new WorkerSupervisor(request(), approvals, f.ports, supervised)
    const run = supervisor.run()
    await vi.waitFor(() => expect(f.journal.begin).toHaveBeenCalledTimes(1))
    supervisor.stop()
    begin.resolve(true)
    expect(await run).toMatchObject({ outcome: 'stopped', completed: [], unstarted: ['FOR-54','FOR-55','FOR-56'] })
    expect(f.launch).not.toHaveBeenCalled()
  })
  it('refuses a duplicate batch across supervisor instances when the journal rejects it', async () => {
    const f = fixture()
    const batches = new Set<string>()
    f.journal.begin.mockImplementation(async value => {
      if (batches.has(value)) return false
      batches.add(value)
      return true
    })
    const a = new WorkerSupervisor(request(), approvals, f.ports, supervised)
    const b = new WorkerSupervisor(request(), approvals, f.ports, supervised)
    const results = await Promise.all([a.run(), b.run()])
    expect(results.map(r => r.outcome).sort()).toEqual(['completed','needs_reconciliation'])
    expect(f.launch).toHaveBeenCalledTimes(3)
  })
  it('rejects reusing an execution receipt across different unreserved jobs', async () => {
    const f = fixture()
    const unreserved = approvals.map(({ executionId: _execution, ...job }) => job)
    const result = await new WorkerSupervisor(request(unreserved), unreserved, f.ports, supervised).run()
    expect(result).toMatchObject({ outcome: 'needs_reconciliation', completed: ['FOR-54'], unstarted: ['FOR-56'] })
    expect(f.launch).toHaveBeenCalledTimes(2)
  })
  it('rejects a mismatched receipt and stops if the receipt cannot be journaled', async () => {
    const mismatch = fixture()
    mismatch.launch.mockResolvedValueOnce({ ...receipt(approvals[0]), executionId: id(1234) })
    expect(await new WorkerSupervisor(request(), approvals, mismatch.ports, supervised).run()).toMatchObject({ outcome: 'needs_reconciliation', completed: [] })
    expect(mismatch.launch).toHaveBeenCalledTimes(1)
    const broken = fixture()
    broken.journal.append.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('disk unavailable'))
    expect(await new WorkerSupervisor(request(), approvals, broken.ports, supervised).run()).toMatchObject({ outcome: 'needs_reconciliation', completed: [] })
    expect(broken.launch).toHaveBeenCalledTimes(1)
  })
})
