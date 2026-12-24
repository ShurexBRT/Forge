create table if not exists public.agents (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  role text not null check (role in ('Planner','Builder','Reviewer','QA','Browser','Release')),
  description text not null default '',
  status text not null default 'active' check (status in ('active','disabled')),
  system_prompt_version text not null default 'v1',
  default_permissions jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.project_agents (
  project_id uuid not null references public.projects(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete cascade,
  enabled boolean not null default true,
  specialization text not null default '',
  permissions jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (project_id, agent_id)
);

create table if not exists public.project_direction (
  project_id uuid primary key references public.projects(id) on delete cascade,
  status text not null default 'needs_alignment' check (status in ('defined','needs_alignment','blocked_on_owner')),
  product_brief text not null default '',
  pm_notes text not null default '',
  last_aligned_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.decision_requests (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  ticket_id uuid references public.tickets(id) on delete set null,
  requested_by_agent_id uuid references public.agents(id) on delete set null,
  title text not null,
  context text not null default '',
  question text not null,
  options jsonb not null default '[]'::jsonb,
  status text not null default 'open' check (status in ('open','resolved','dismissed')),
  pm_summary text not null default '',
  owner_decision text not null default '',
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists project_agents_agent_id_idx on public.project_agents(agent_id);
create index if not exists decision_requests_project_status_idx on public.decision_requests(project_id, status);
create index if not exists decision_requests_ticket_id_idx on public.decision_requests(ticket_id) where ticket_id is not null;

create trigger agents_set_updated_at before update on public.agents for each row execute function public.set_updated_at();
create trigger project_agents_set_updated_at before update on public.project_agents for each row execute function public.set_updated_at();
create trigger project_direction_set_updated_at before update on public.project_direction for each row execute function public.set_updated_at();
create trigger decision_requests_set_updated_at before update on public.decision_requests for each row execute function public.set_updated_at();

alter table public.agents enable row level security;
alter table public.project_agents enable row level security;
alter table public.project_direction enable row level security;
alter table public.decision_requests enable row level security;

create policy agents_select_authenticated on public.agents for select to authenticated using (true);
create policy agents_admin_insert on public.agents for insert to authenticated with check (private.current_user_is_admin());
create policy agents_admin_update on public.agents for update to authenticated using (private.current_user_is_admin()) with check (private.current_user_is_admin());
create policy agents_admin_delete on public.agents for delete to authenticated using (private.current_user_is_admin());

create policy project_agents_select_accessible on public.project_agents for select to authenticated using (private.can_access_project(project_id));
create policy project_agents_admin_insert on public.project_agents for insert to authenticated with check (private.current_user_is_admin());
create policy project_agents_admin_update on public.project_agents for update to authenticated using (private.current_user_is_admin()) with check (private.current_user_is_admin());
create policy project_agents_admin_delete on public.project_agents for delete to authenticated using (private.current_user_is_admin());

create policy project_direction_select_accessible on public.project_direction for select to authenticated using (private.can_access_project(project_id));
create policy project_direction_admin_insert on public.project_direction for insert to authenticated with check (private.current_user_is_admin());
create policy project_direction_admin_update on public.project_direction for update to authenticated using (private.current_user_is_admin()) with check (private.current_user_is_admin());
create policy project_direction_admin_delete on public.project_direction for delete to authenticated using (private.current_user_is_admin());

create policy decision_requests_select_accessible on public.decision_requests for select to authenticated using (private.can_access_project(project_id));
create policy decision_requests_insert_accessible on public.decision_requests for insert to authenticated with check (private.can_access_project(project_id));
create policy decision_requests_admin_update on public.decision_requests for update to authenticated using (private.current_user_is_admin()) with check (private.current_user_is_admin());
create policy decision_requests_admin_delete on public.decision_requests for delete to authenticated using (private.current_user_is_admin());

insert into public.agents (slug, name, role, description, default_permissions)
values
  ('planner', 'Planner', 'Planner', 'Inspects ticket and repository, narrows scope, identifies risks and prepares implementation plan. Does not implement production code.', '{"can_read":true,"can_plan":true,"can_implement":false,"can_review":false,"can_pass_qa":false,"can_release":false,"allowed_transitions":["Ready->In Progress"]}'::jsonb),
  ('builder', 'Builder', 'Builder', 'Implements approved scope and relevant automated checks. Cannot approve its own work.', '{"can_read":true,"can_plan":false,"can_implement":true,"can_review":false,"can_pass_qa":false,"can_release":false,"allowed_transitions":["Ready->In Progress","In Progress->Review"]}'::jsonb),
  ('reviewer', 'Reviewer', 'Reviewer', 'Reviews diff for correctness, regression, architecture, security and scope creep.', '{"can_read":true,"can_plan":false,"can_implement":false,"can_review":true,"can_pass_qa":false,"can_release":false,"allowed_transitions":["Review->In Progress","Review->QA"]}'::jsonb),
  ('qa', 'QA', 'QA', 'Independently validates acceptance criteria, negative cases and regression scope.', '{"can_read":true,"can_plan":false,"can_implement":false,"can_review":false,"can_pass_qa":true,"can_release":false,"allowed_transitions":["QA->In Progress","QA->Ready to Release"]}'::jsonb),
  ('browser-runtime', 'Browser / Runtime', 'Browser', 'Validates actual user or runtime behavior in the environment appropriate to the project.', '{"can_read":true,"can_plan":false,"can_implement":false,"can_review":false,"can_pass_qa":true,"can_release":false,"allowed_transitions":["QA->In Progress","QA->Ready to Release"]}'::jsonb),
  ('release', 'Release', 'Release', 'Validates build, deployment, versioning and release gates. Only role allowed to complete release transition.', '{"can_read":true,"can_plan":false,"can_implement":false,"can_review":false,"can_pass_qa":false,"can_release":true,"allowed_transitions":["Ready to Release->Done"]}'::jsonb)
on conflict (slug) do update set
  name=excluded.name,
  role=excluded.role,
  description=excluded.description,
  default_permissions=excluded.default_permissions,
  updated_at=now();

-- Existing-project data backfills are deliberately omitted from the public fresh-install baseline.
