# Worker Supervisor — FOR-58 controlled offline slice

This module is an **offline orchestration core**, not a registered worker, dispatcher, scheduler or production service. Nothing imports it from the CLI in this slice. It performs no process spawning, HTTP requests, credential provisioning, Git changes or Forge state changes. The existing runner remains the only supported one-ticket Builder execution path.

## Boundaries

- Batch requests carry an exact batch UUID and 1–3 FOR/Builder ticket identities: project key/UUID, ticket key/UUID, role, checkout ID and optionally an exact reservation UUID. The local operator-approved map contains the same identity and canonical local checkout path. Unknown fields, identity mismatches, duplicate tickets, reservations, checkout IDs, case-folded checkout aliases and nested paths are rejected before any port is called. This is intentionally conservative. Real filesystem identity (symlinks, junctions, aliases, mount points) and ownership must be validated by a future live adapter; string comparison alone cannot prove isolation.
- Default mode is dry-run: zero journal or launcher calls. The explicit supervised mode is tested with fake injected ports only. Default concurrency is one and explicit maximum is three. Batches and supervisor objects are single-use. No remote request supplies an executable, shell command, local path or write allowlist.
- A durable journal adapter must atomically create a batch and reject previously used batch IDs or unresolved job identities, including across processes. The core serializes durable append requests, records intent before launch, and records the adapter's exact verified `review_pending` receipt. A durable journal port and live launcher are **not implemented** here. The fake journal tests are not evidence of cross-process durability.
- Pause drains active jobs and prevents new launches, including when pause races with journal intent. Stop signals cancellation and waits for every in-flight adapter promise. If an operation is uncertain or its journal fails, the batch stops, aborts other active jobs, retains available evidence and reports `needs_reconciliation`. No blind retries, resume, cleanup, release of uncertain ownership or stage advancement. An adapter that ignores cancellation must be treated as unsafe; the existing runner's process-tree termination is a prerequisite for real execution.
- Local outcomes (`dry_run`, `completed`, `paused`, `stopped`, `needs_reconciliation`) are supervisor observations, **not** Forge ticket statuses. `completed` means the bounded adapter batch returned and durably recorded verified Builder handoff receipts. It does not mean QA, release or ticket Done.

## Integration roadmap (not active)

1. Complete the native runner startup fix (FOR-57), and independently validate the exact release and the controlled FOR-54/55/56 parallel pilot. Verify retry/recovery, file scopes and stop on actual Windows.
2. Implement a durable local journal port with exclusive begin and append durability, operator inspection and explicit reconciliation. Verify crash/restart, process competition, interrupted append and storage failure against real files. Preserve the existing per-ticket runner journal and lock.
3. Add a fixed launcher adapter invoking only the existing verified runner with canonical local checkout, ticket identity, approved file scope and exact reservation when present. Revalidate remote identity, project role and lease through Agent Gateway; confirm the exact execution-bound handoff receipt. Never grant the model Forge tokens or allow model-selected commands.
4. Introduce a separately reviewed ORC registration/pull API over outbound HTTPS. Register explicit host capabilities, project/role scope and bounded concurrency. No inbound port, database service-role key, admin JWT persistence or arbitrary commands. The server owns priority/stage/age order, gates, stale lease reconciliation, atomic reservations, quotas, pause/stop and worker-bound leases. Existing `orchestrator-dispatch` requires an admin session; do not persist that session on workers. Existing agent `next_ticket` alone is not the canonical portfolio selector: it uses role-scoped priority/ticket-number sorting and a list limit. Reuse the canonical selector and atomic execution RPC, not a second work-truth database.
5. Add real Planner, Reviewer, QA, Browser/Runtime and Release adapters with distinct role scopes and fresh context; preserve independent review/veto and acceptance evidence. Never allow Builder to self-approve. Add operator-controlled pause/stop, limited polling, status/heartbeat, scoped shutdown, audit logs and verified receipt reconciliation.
6. After explicit owner approval, install a dedicated Windows identity and Task Scheduler task with `IgnoreNew` single-supervisor behavior, bounded restart policy, no administrator requirement, protected credential storage, safe stop and no unattended work before gates pass. Test one worker before three; do not enable automatic merges/deployments or broader projects by default. A scheduled task is a future runtime change, not an outcome of FOR-58.

## References

The design borrows patterns, not third-party implementation code or additional infrastructure:

- GitHub self-hosted runners: https://docs.github.com/en/actions/reference/runners/self-hosted-runners — isolated job environments and ephemeral job ownership.
- Temporal durable execution: https://docs.temporal.io/durable-execution — durable step history and recovery; Forge reuses explicit journal and receipts rather than introducing Temporal.
- PostgreSQL SELECT: https://www.postgresql.org/docs/current/sql-select.html — row locking and queue consumer coordination. Keep Forge's existing transaction and invariant authoritative.
- Microsoft Task Scheduler instance policy: https://learn.microsoft.com/en-us/windows/win32/taskschd/taskschedulerschema-multipleinstancespolicy-settingstype-element — future single-supervisor IgnoreNew behavior.

## Verification

Run `npm test -- --run tests/orchestratorSupervisor.test.ts`, then the full suite, lint, runner typecheck and build. The tests exercise injected fake adapters only. They verify limits, exact identity, default dry-run, duplicate prevention, pause/stop, receipt checks, journal errors, failure and retry refusal. Native Windows runtime, durable storage, real cross-process ownership, actual Codex calls, live dispatch/polling and deployment remain unexecuted.
