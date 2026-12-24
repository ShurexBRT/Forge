create table if not exists public.ticket_runtime_blockers (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets(id) on delete cascade,
  source_agent_id uuid references public.agents(id) on delete set null,
  source_role text not null,
  source_execution_id uuid,
  reason text not null default '',
  status text not null default 'active' check (status in ('active','resolved')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by_actor text,
  resolution_note text not null default ''
);
create unique index if not exists ticket_runtime_blockers_one_active_idx on public.ticket_runtime_blockers(ticket_id) where status='active';
create index if not exists ticket_runtime_blockers_ticket_idx on public.ticket_runtime_blockers(ticket_id, created_at desc);
alter table public.ticket_runtime_blockers enable row level security;
drop policy if exists ticket_runtime_blockers_admin_all on public.ticket_runtime_blockers;
create policy ticket_runtime_blockers_admin_all on public.ticket_runtime_blockers for all to authenticated using (private.current_user_is_admin()) with check (private.current_user_is_admin());