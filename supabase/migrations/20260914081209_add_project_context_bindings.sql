create table if not exists public.project_context_bindings (
  project_id uuid primary key references public.projects(id) on delete cascade,
  chatgpt_project_name text not null,
  context_version text not null default 'v1',
  repo_context_path text not null default '.forge/PROJECT-CONTEXT.md',
  source_of_truth text not null default 'Forge = work truth; GitHub = code truth; ChatGPT Project = product/knowledge context',
  escalation_path text not null default 'Agent -> Orchestrator -> PM -> Owner',
  notes text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.project_context_bindings enable row level security;

drop policy if exists "project_context_bindings_select" on public.project_context_bindings;
create policy "project_context_bindings_select"
on public.project_context_bindings
for select
to authenticated
using (private.can_access_project(project_id));

drop policy if exists "project_context_bindings_admin_write" on public.project_context_bindings;
create policy "project_context_bindings_admin_write"
on public.project_context_bindings
for all
to authenticated
using (private.current_user_is_admin())
with check (private.current_user_is_admin());

create index if not exists project_context_bindings_chatgpt_project_name_idx
  on public.project_context_bindings(chatgpt_project_name);

-- Existing-project workspace mappings are deliberately omitted from the public fresh-install baseline.
