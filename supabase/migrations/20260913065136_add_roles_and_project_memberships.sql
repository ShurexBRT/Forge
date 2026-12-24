create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  display_name text,
  role text not null default 'member' check (role in ('admin','member')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.project_members (
  project_id uuid not null references public.projects(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  access_role text not null default 'member' check (access_role in ('member','manager')),
  assigned_by uuid references public.profiles(id) on delete set null,
  assigned_at timestamptz not null default now(),
  primary key (project_id, user_id)
);

create index if not exists project_members_user_id_idx on public.project_members(user_id);
create index if not exists project_members_assigned_by_idx on public.project_members(assigned_by);

create trigger profiles_set_updated_at
before update on public.profiles
for each row execute function public.set_updated_at();

create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles(id, email, display_name)
  values (
    new.id,
    coalesce(new.email, ''),
    nullif(coalesce(new.raw_user_meta_data->>'display_name', new.raw_user_meta_data->>'full_name', ''), '')
  )
  on conflict (id) do update
    set email = excluded.email;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_forge_profile on auth.users;
create trigger on_auth_user_created_forge_profile
after insert or update of email on auth.users
for each row execute function public.handle_new_auth_user();

insert into public.profiles(id, email, display_name)
select id, coalesce(email, ''), nullif(coalesce(raw_user_meta_data->>'display_name', raw_user_meta_data->>'full_name', ''), '')
from auth.users
on conflict (id) do update set email = excluded.email;

create or replace function public.current_user_is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin'
  );
$$;

create or replace function public.can_access_project(target_project_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.current_user_is_admin()
    or exists (
      select 1 from public.project_members
      where project_id = target_project_id and user_id = auth.uid()
    );
$$;

revoke all on function public.current_user_is_admin() from public;
revoke all on function public.can_access_project(uuid) from public;
grant execute on function public.current_user_is_admin() to authenticated;
grant execute on function public.can_access_project(uuid) to authenticated;

alter table public.profiles enable row level security;
alter table public.project_members enable row level security;

revoke all on table public.profiles from anon, authenticated;
revoke all on table public.project_members from anon, authenticated;
grant select on table public.profiles to authenticated;
grant update on table public.profiles to authenticated;
grant select, insert, update, delete on table public.project_members to authenticated;

create policy "profiles_select_self_or_admin"
on public.profiles for select to authenticated
using (id = auth.uid() or public.current_user_is_admin());

create policy "profiles_admin_update"
on public.profiles for update to authenticated
using (public.current_user_is_admin())
with check (public.current_user_is_admin());

create policy "project_members_select_self_or_admin"
on public.project_members for select to authenticated
using (user_id = auth.uid() or public.current_user_is_admin());

create policy "project_members_admin_insert"
on public.project_members for insert to authenticated
with check (public.current_user_is_admin());

create policy "project_members_admin_update"
on public.project_members for update to authenticated
using (public.current_user_is_admin())
with check (public.current_user_is_admin());

create policy "project_members_admin_delete"
on public.project_members for delete to authenticated
using (public.current_user_is_admin());

-- Replace project ownership policies with admin/membership access.
drop policy if exists "projects_select_own" on public.projects;
drop policy if exists "projects_insert_own" on public.projects;
drop policy if exists "projects_update_own" on public.projects;
drop policy if exists "projects_delete_own" on public.projects;

create policy "projects_select_accessible"
on public.projects for select to authenticated
using (public.current_user_is_admin() or exists (
  select 1 from public.project_members pm
  where pm.project_id = id and pm.user_id = auth.uid()
));

create policy "projects_admin_insert"
on public.projects for insert to authenticated
with check (public.current_user_is_admin() and created_by = auth.uid());

create policy "projects_admin_update"
on public.projects for update to authenticated
using (public.current_user_is_admin())
with check (public.current_user_is_admin());

create policy "projects_admin_delete"
on public.projects for delete to authenticated
using (public.current_user_is_admin());

-- Tickets: assigned project members may work tickets; admins may work all.
drop policy if exists "tickets_select_owned_project" on public.tickets;
drop policy if exists "tickets_insert_owned_project" on public.tickets;
drop policy if exists "tickets_update_owned_project" on public.tickets;
drop policy if exists "tickets_delete_owned_project" on public.tickets;

create policy "tickets_select_accessible_project"
on public.tickets for select to authenticated
using (public.can_access_project(project_id));

create policy "tickets_insert_accessible_project"
on public.tickets for insert to authenticated
with check (created_by = auth.uid() and public.can_access_project(project_id));

create policy "tickets_update_accessible_project"
on public.tickets for update to authenticated
using (public.can_access_project(project_id))
with check (public.can_access_project(project_id));

create policy "tickets_delete_accessible_project"
on public.tickets for delete to authenticated
using (public.can_access_project(project_id));

-- Child tables inherit access from the parent ticket's project.
drop policy if exists "criteria_select_owned_project" on public.acceptance_criteria;
drop policy if exists "criteria_insert_owned_project" on public.acceptance_criteria;
drop policy if exists "criteria_update_owned_project" on public.acceptance_criteria;
drop policy if exists "criteria_delete_owned_project" on public.acceptance_criteria;

create policy "criteria_select_accessible_project"
on public.acceptance_criteria for select to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));
create policy "criteria_insert_accessible_project"
on public.acceptance_criteria for insert to authenticated
with check (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));
create policy "criteria_update_accessible_project"
on public.acceptance_criteria for update to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)))
with check (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));
create policy "criteria_delete_accessible_project"
on public.acceptance_criteria for delete to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));

drop policy if exists "comments_select_owned_project" on public.ticket_comments;
drop policy if exists "comments_insert_owned_project" on public.ticket_comments;
drop policy if exists "comments_update_own" on public.ticket_comments;
drop policy if exists "comments_delete_own" on public.ticket_comments;

create policy "comments_select_accessible_project"
on public.ticket_comments for select to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));
create policy "comments_insert_accessible_project"
on public.ticket_comments for insert to authenticated
with check (author_id = auth.uid() and exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));
create policy "comments_update_own_or_admin"
on public.ticket_comments for update to authenticated
using (author_id = auth.uid() or public.current_user_is_admin())
with check (author_id = auth.uid() or public.current_user_is_admin());
create policy "comments_delete_own_or_admin"
on public.ticket_comments for delete to authenticated
using (author_id = auth.uid() or public.current_user_is_admin());

drop policy if exists "agent_runs_select_owned_project" on public.agent_runs;
drop policy if exists "agent_runs_insert_owned_project" on public.agent_runs;
drop policy if exists "agent_runs_update_owned_project" on public.agent_runs;
drop policy if exists "agent_runs_delete_owned_project" on public.agent_runs;

create policy "agent_runs_select_accessible_project"
on public.agent_runs for select to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));
create policy "agent_runs_insert_accessible_project"
on public.agent_runs for insert to authenticated
with check (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));
create policy "agent_runs_update_accessible_project"
on public.agent_runs for update to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)))
with check (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));
create policy "agent_runs_delete_accessible_project"
on public.agent_runs for delete to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));

drop policy if exists "activity_select_owned_project" on public.ticket_activity;
drop policy if exists "activity_insert_owned_project" on public.ticket_activity;

create policy "activity_select_accessible_project"
on public.ticket_activity for select to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));
create policy "activity_insert_accessible_project"
on public.ticket_activity for insert to authenticated
with check (exists (select 1 from public.tickets t where t.id = ticket_id and public.can_access_project(t.project_id)));
