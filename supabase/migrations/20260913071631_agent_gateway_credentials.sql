create table if not exists public.agent_credentials (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete cascade,
  label text not null default 'default',
  token_hash text not null unique,
  token_prefix text not null,
  active boolean not null default true,
  last_used_at timestamptz,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create index if not exists agent_credentials_project_agent_idx on public.agent_credentials(project_id, agent_id);
create index if not exists agent_credentials_active_idx on public.agent_credentials(active) where active = true;

alter table public.agent_runs add column if not exists agent_id uuid references public.agents(id) on delete set null;
create index if not exists agent_runs_agent_id_idx on public.agent_runs(agent_id) where agent_id is not null;

alter table public.agent_credentials enable row level security;

create policy agent_credentials_admin_select on public.agent_credentials
for select to authenticated using (private.current_user_is_admin());
create policy agent_credentials_admin_insert on public.agent_credentials
for insert to authenticated with check (private.current_user_is_admin());
create policy agent_credentials_admin_update on public.agent_credentials
for update to authenticated using (private.current_user_is_admin()) with check (private.current_user_is_admin());
create policy agent_credentials_admin_delete on public.agent_credentials
for delete to authenticated using (private.current_user_is_admin());

revoke all on public.agent_credentials from anon;
revoke all on public.agent_credentials from authenticated;
grant select, insert, update, delete on public.agent_credentials to authenticated;