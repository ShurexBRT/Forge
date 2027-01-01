import { win32, posix } from 'node:path'
import { isRecord, isUuid } from './gateway.ts'

type Identity = Readonly<{
  projectKey: 'FOR'
  projectId: string
  ticketKey: string
  ticketId: string
  role: 'Builder'
  checkoutId: string
  executionId?: string
}>

// The checkout is resolved by the trusted local operator, never by the batch
// request. A future live adapter must validate realpath and filesystem identity.
export type ApprovedJob = Identity & Readonly<{ checkoutPath: string }>
export type JobReceipt = Readonly<{
  outcome: 'review_pending'
  ticketKey: string
  ticketId: string
  executionId: string
}>
export type BatchOutcome = 'dry_run' | 'completed' | 'paused' | 'stopped' | 'needs_reconciliation'
export type BatchResult = Readonly<{
  outcome: BatchOutcome
  completed: readonly string[]
  unstarted: readonly string[]
}>
type JobEvent = Readonly<{
  type: 'intent' | 'not_started' | 'needs_reconciliation'
  batchId: string
  ticketKey: string
  ticketId: string
}> | Readonly<{
  type: 'review_pending'
  batchId: string
  ticketKey: string
  ticketId: string
  executionId: string
}>
export type JournalEvent = JobEvent | Readonly<{
  type: 'batch_finished'
  batchId: string
  outcome: Exclude<BatchOutcome, 'dry_run'>
}>
export type SupervisorPorts = {
  journal: {
    // Must atomically create durable intent for the batch and refuse any previous
    // batch id or unreconciled job identity. No automatic cleanup/reopen.
    begin(batchId: string, jobs: readonly ApprovedJob[]): Promise<boolean>
    // Each resolved append must be durable; callers serialize writes.
    append(event: JournalEvent): Promise<void>
  }
  // Only an injected adapter may interpret the exact approved job. This module
  // never launches a command, reads credentials or contacts Forge/GitHub.
  launch(job: ApprovedJob, signal: AbortSignal): Promise<JobReceipt>
}
export type SupervisorOptions = Readonly<{ mode?: 'dry_run' | 'supervised'; concurrency?: number }>

const invalid = () => new Error('Invalid or unauthorized supervisor batch.')
const validUuid = (value: unknown): value is string => isUuid(value) && value === value.toLowerCase()
const identityKeys = ['projectKey', 'projectId', 'ticketKey', 'ticketId', 'role', 'checkoutId']
function exactKeys(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}
function parseIdentity(value: unknown, approved: boolean): Identity {
  if (!isRecord(value)) throw invalid()
  const keys = [...identityKeys, ...(approved ? ['checkoutPath'] : []), ...('executionId' in value ? ['executionId'] : [])]
  if (!exactKeys(value, keys) || value.projectKey !== 'FOR' || value.role !== 'Builder'
    || !validUuid(value.projectId) || !validUuid(value.ticketId)
    || typeof value.ticketKey !== 'string' || !/^FOR-[1-9]\d*$/.test(value.ticketKey)
    || typeof value.checkoutId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(value.checkoutId)
    || ('executionId' in value && !validUuid(value.executionId))) throw invalid()
  return Object.freeze({
    projectKey: 'FOR', projectId: value.projectId, ticketKey: value.ticketKey, ticketId: value.ticketId,
    role: 'Builder', checkoutId: value.checkoutId, ...(value.executionId ? { executionId: value.executionId as string } : {}),
  })
}
function comparedPath(value: unknown) {
  if (typeof value !== 'string' || value.length > 1024 || Array.from(value).some(character => character.charCodeAt(0) < 32)) throw invalid()
  const windows = /^[A-Za-z]:\\/.test(value)
  const path = windows ? win32 : posix
  // Require canonical absolute local paths; reject UNC, drive-relative,
  // traversal, slash aliases, trailing separators and mixed path dialects.
  if ((!windows && !value.startsWith('/')) || (!windows && value.includes('\\')) || (!windows && value.startsWith('//'))
    || !path.isAbsolute(value) || path.normalize(value) !== value || path.parse(value).root === value
    || value.endsWith(path.sep)) throw invalid()
  if (windows && value.slice(3).split('\\').some(part => /[. ]$/.test(part) || /[:*?"<>|/]/.test(part))) throw invalid()
  return value.replaceAll('\\', '/').toLowerCase()
}
function unique(jobs: readonly ApprovedJob[]) {
  const ticketKeys = new Set<string>(), ticketIds = new Set<string>(), checkoutIds = new Set<string>(), executions = new Set<string>()
  const paths: string[] = []
  const projectId = jobs[0]?.projectId
  for (const job of jobs) {
    if (job.projectId !== projectId || ticketKeys.has(job.ticketKey) || ticketIds.has(job.ticketId)
      || checkoutIds.has(job.checkoutId) || (job.executionId && executions.has(job.executionId))) throw invalid()
    const path = comparedPath(job.checkoutPath)
    if (paths.some(existing => path === existing || path.startsWith(existing + '/') || existing.startsWith(path + '/'))) throw invalid()
    ticketKeys.add(job.ticketKey); ticketIds.add(job.ticketId); checkoutIds.add(job.checkoutId)
    if (job.executionId) executions.add(job.executionId)
    paths.push(path)
  }
}
function parseBatch(raw: unknown, approvals: readonly ApprovedJob[]) {
  if (!isRecord(raw) || !exactKeys(raw, ['batchId','jobs']) || !validUuid(raw.batchId)
    || !Array.isArray(raw.jobs) || raw.jobs.length < 1 || raw.jobs.length > 3
    || !Array.isArray(approvals) || approvals.length < 1 || approvals.length > 3) throw invalid()
  const approved = approvals.map(value => {
    const identity = parseIdentity(value, true)
    comparedPath(value.checkoutPath)
    return Object.freeze({ ...identity, checkoutPath: value.checkoutPath })
  })
  unique(approved)
  const jobs = raw.jobs.map(value => {
    const identity = parseIdentity(value, false)
    const match = approved.find(job => job.ticketKey === identity.ticketKey)
    if (!match || identityKeys.some(key => match[key as keyof Identity] !== identity[key as keyof Identity])
      || identity.executionId !== match.executionId) throw invalid()
    return match
  })
  unique(jobs)
  return { batchId: raw.batchId, jobs: Object.freeze(jobs) }
}
function verifyReceipt(value: unknown, job: ApprovedJob): value is JobReceipt {
  return isRecord(value) && exactKeys(value, ['outcome','ticketKey','ticketId','executionId'])
    && value.outcome === 'review_pending' && value.ticketKey === job.ticketKey && value.ticketId === job.ticketId
    && validUuid(value.executionId) && (!job.executionId || job.executionId === value.executionId)
}

// Single-use, bounded offline supervisor. Pause drains active work; stop signals
// cancellation and waits for every adapter promise. An uncertain outcome is
// never retried automatically. These outcomes are local, not Forge statuses.
export class WorkerSupervisor {
  readonly #batchId: string
  readonly #jobs: readonly ApprovedJob[]
  readonly #ports: SupervisorPorts
  readonly #mode: 'dry_run' | 'supervised'
  readonly #concurrency: number
  readonly #controller = new AbortController()
  #started = false
  #paused = false
  #stopped = false
  #uncertain = false
  #journalTail: Promise<void> = Promise.resolve()
  #cursor = 0
  readonly #launched = new Set<string>()
  readonly #completed = new Set<string>()
  readonly #receipts = new Set<string>()

  constructor(raw: unknown, approvals: readonly ApprovedJob[], ports: SupervisorPorts, options: SupervisorOptions = {}) {
    const { batchId, jobs } = parseBatch(raw, approvals)
    if (!isRecord(options) || Object.keys(options).some(key => key !== 'mode' && key !== 'concurrency')
      || ('mode' in options && options.mode !== 'dry_run' && options.mode !== 'supervised')
      || ('concurrency' in options && (!Number.isInteger(options.concurrency) || Number(options.concurrency) < 1 || Number(options.concurrency) > 3))) throw invalid()
    this.#batchId = batchId; this.#jobs = jobs; this.#ports = ports
    this.#mode = (options.mode ?? 'dry_run') as 'dry_run' | 'supervised'
    this.#concurrency = (options.concurrency ?? 1) as number
  }

  pause() { this.#paused = true }
  stop() { this.#stopped = true; this.#controller.abort() }

  #result(outcome: BatchOutcome): BatchResult {
    return Object.freeze({
      outcome,
      completed: Object.freeze(this.#jobs.filter(j => this.#completed.has(j.ticketKey)).map(j => j.ticketKey)),
      unstarted: Object.freeze(this.#jobs.filter(j => !this.#launched.has(j.ticketKey)).map(j => j.ticketKey)),
    })
  }

  #record(event: JournalEvent) {
    const copy = Object.freeze(event)
    this.#journalTail = this.#journalTail.then(() => this.#ports.journal.append(copy))
    return this.#journalTail
  }

  #accepting() { return !this.#paused && !this.#stopped && !this.#uncertain }

  #fail() { this.#uncertain = true; this.#controller.abort() }

  async #slot() {
    while (this.#accepting()) {
      const job = this.#jobs[this.#cursor++]
      if (!job) return
      const identity = { batchId: this.#batchId, ticketKey: job.ticketKey, ticketId: job.ticketId }
      try {
        // Record the intent before side effects, then recheck pause/stop/failure
        // after awaiting durability. The journal owns restart reconciliation.
        await this.#record({ type: 'intent', ...identity })
        if (!this.#accepting()) {
          await this.#record({ type: 'not_started', ...identity })
          return
        }
        this.#launched.add(job.ticketKey)
        const result = await this.#ports.launch(job, this.#controller.signal)
        if (this.#controller.signal.aborted || !verifyReceipt(result, job) || this.#receipts.has(result.executionId)) throw invalid()
        this.#receipts.add(result.executionId)
        await this.#record({ type: 'review_pending', ...identity, executionId: result.executionId })
        this.#completed.add(job.ticketKey)
      } catch {
        this.#fail()
        // Journal failure itself may prevent this append. Preserve the prior
        // durable intent; never retry an ambiguous operation or log raw errors.
        try { await this.#record({ type: 'needs_reconciliation', ...identity }) } catch { /* durable store unavailable */ }
        return
      }
    }
  }

  async run(): Promise<BatchResult> {
    if (this.#started) throw new Error('Supervisor batch is single-use; reconcile before another attempt.')
    this.#started = true
    if (this.#mode === 'dry_run') return this.#result('dry_run')
    try {
      if (await this.#ports.journal.begin(this.#batchId, this.#jobs) !== true) return this.#result('needs_reconciliation')
    } catch { return this.#result('needs_reconciliation') }
    await Promise.all(Array.from({ length: Math.min(this.#concurrency, this.#jobs.length) }, () => this.#slot()))
    let outcome: Exclude<BatchOutcome, 'dry_run'> = this.#uncertain ? 'needs_reconciliation'
      : this.#completed.size === this.#jobs.length ? 'completed'
      : this.#stopped ? 'stopped' : this.#paused ? 'paused' : 'needs_reconciliation'
    try { await this.#record({ type: 'batch_finished', batchId: this.#batchId, outcome }) }
    catch { outcome = 'needs_reconciliation' }
    return this.#result(outcome)
  }
}
