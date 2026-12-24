# FOR-47 transaction candidate

This PR tests a service-only PostgreSQL RPC in a disposable fixture, not a production migration. Claim creates an exact run per execution; handoff requires a claimed active execution, verifies ownership and state under lock, writes evidence and state in one transaction, and stores a payload-bound idempotent receipt. Previous no-lease handoff is deliberately disallowed; clients must claim first. BLOCKED preserves the current run-status vocabulary (active), but records completed_at and cancels its lease so that a later claim creates a new attempt. Production history is untouched.

Release remains blocked: integrate the RPC into Gateway and dispatcher (all paths must use the same DB-clock locking semantics), verify UI latest-run projection and permissions, exercise real simultaneous sessions and full Supabase runtime/credential path, and obtain independent QA. The candidate is not an authorized migration; do not apply the file to production.
