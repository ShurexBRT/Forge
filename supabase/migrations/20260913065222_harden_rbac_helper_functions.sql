create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

create or replace function private.current_user_is_admin()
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

create or replace function private.can_access_project(target_project_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select private.current_user_is_admin()
    or exists (
      select 1 from public.project_members
      where project_id = target_project_id and user_id = auth.uid()
    );
$$;

create or replace function private.handle_new_auth_user()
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
  on conflict (id) do update set email = excluded.email;
  return new;
end;
$$;

revoke all on function private.current_user_is_admin() from public, anon;
revoke all on function private.can_access_project(uuid) from public, anon;
revoke all on function private.handle_new_auth_user() from public, anon, authenticated;
grant execute on function private.current_user_is_admin() to authenticated;
grant execute on function private.can_access_project(uuid) to authenticated;

-- Repoint auth trigger to private function.
drop trigger if exists on_auth_user_created_forge_profile on auth.users;
create trigger on_auth_user_created_forge_profile
after insert or update of email on auth.users
for each row execute function private.handle_new_auth_user();

-- Rebuild policies that call helper functions.
drop policy if exists "profiles_select_self_or_admin" on public.profiles;
drop policy if exists "profiles_admin_update" on public.profiles;
create policy "profiles_select_self_or_admin" on public.profiles for select to authenticated
using (id = auth.uid() or private.current_user_is_admin());
create policy "profiles_admin_update" on public.profiles for update to authenticated
using (private.current_user_is_admin()) with check (private.current_user_is_admin());

drop policy if exists "project_members_select_self_or_admin" on public.project_members;
drop policy if exists "project_members_admin_insert" on public.project_members;
drop policy if exists "project_members_admin_update" on public.project_members;
drop policy if exists "project_members_admin_delete" on public.project_members;
create policy "project_members_select_self_or_admin" on public.project_members for select to authenticated
using (user_id = auth.uid() or private.current_user_is_admin());
create policy "project_members_admin_insert" on public.project_members for insert to authenticated
with check (private.current_user_is_admin());
create policy "project_members_admin_update" on public.project_members for update to authenticated
using (private.current_user_is_admin()) with check (private.current_user_is_admin());
create policy "project_members_admin_delete" on public.project_members for delete to authenticated
using (private.current_user_is_admin());

drop policy if exists "projects_select_accessible" on public.projects;
drop policy if exists "projects_admin_insert" on public.projects;
drop policy if exists "projects_admin_update" on public.projects;
drop policy if exists "projects_admin_delete" on public.projects;
create policy "projects_select_accessible" on public.projects for select to authenticated
using (private.current_user_is_admin() or exists (
  select 1 from public.project_members pm where pm.project_id = id and pm.user_id = auth.uid()
));
create policy "projects_admin_insert" on public.projects for insert to authenticated
with check (private.current_user_is_admin() and created_by = auth.uid());
create policy "projects_admin_update" on public.projects for update to authenticated
using (private.current_user_is_admin()) with check (private.current_user_is_admin());
create policy "projects_admin_delete" on public.projects for delete to authenticated
using (private.current_user_is_admin());

drop policy if exists "tickets_select_accessible_project" on public.tickets;
drop policy if exists "tickets_insert_accessible_project" on public.tickets;
drop policy if exists "tickets_update_accessible_project" on public.tickets;
drop policy if exists "tickets_delete_accessible_project" on public.tickets;
create policy "tickets_select_accessible_project" on public.tickets for select to authenticated
using (private.can_access_project(project_id));
create policy "tickets_insert_accessible_project" on public.tickets for insert to authenticated
with check (created_by = auth.uid() and private.can_access_project(project_id));
create policy "tickets_update_accessible_project" on public.tickets for update to authenticated
using (private.can_access_project(project_id)) with check (private.can_access_project(project_id));
create policy "tickets_delete_accessible_project" on public.tickets for delete to authenticated
using (private.can_access_project(project_id));

-- Criteria
drop policy if exists "criteria_select_accessible_project" on public.acceptance_criteria;
drop policy if exists "criteria_insert_accessible_project" on public.acceptance_criteria;
drop policy if exists "criteria_update_accessible_project" on public.acceptance_criteria;
drop policy if exists "criteria_delete_accessible_project" on public.acceptance_criteria;
create policy "criteria_select_accessible_project" on public.acceptance_criteria for select to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));
create policy "criteria_insert_accessible_project" on public.acceptance_criteria for insert to authenticated
with check (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));
create policy "criteria_update_accessible_project" on public.acceptance_criteria for update to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)))
with check (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));
create policy "criteria_delete_accessible_project" on public.acceptance_criteria for delete to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));

-- Comments
drop policy if exists "comments_select_accessible_project" on public.ticket_comments;
drop policy if exists "comments_insert_accessible_project" on public.ticket_comments;
drop policy if exists "comments_update_own_or_admin" on public.ticket_comments;
drop policy if exists "comments_delete_own_or_admin" on public.ticket_comments;
create policy "comments_select_accessible_project" on public.ticket_comments for select to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));
create policy "comments_insert_accessible_project" on public.ticket_comments for insert to authenticated
with check (author_id = auth.uid() and exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));
create policy "comments_update_own_or_admin" on public.ticket_comments for update to authenticated
using (author_id = auth.uid() or private.current_user_is_admin())
with check (author_id = auth.uid() or private.current_user_is_admin());
create policy "comments_delete_own_or_admin" on public.ticket_comments for delete to authenticated
using (author_id = auth.uid() or private.current_user_is_admin());

-- Agent runs
drop policy if exists "agent_runs_select_accessible_project" on public.agent_runs;
drop policy if exists "agent_runs_insert_accessible_project" on public.agent_runs;
drop policy if exists "agent_runs_update_accessible_project" on public.agent_runs;
drop policy if exists "agent_runs_delete_accessible_project" on public.agent_runs;
create policy "agent_runs_select_accessible_project" on public.agent_runs for select to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));
create policy "agent_runs_insert_accessible_project" on public.agent_runs for insert to authenticated
with check (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));
create policy "agent_runs_update_accessible_project" on public.agent_runs for update to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)))
with check (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));
create policy "agent_runs_delete_accessible_project" on public.agent_runs for delete to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));

-- Activity
drop policy if exists "activity_select_accessible_project" on public.ticket_activity;
drop policy if exists "activity_insert_accessible_project" on public.ticket_activity;
create policy "activity_select_accessible_project" on public.ticket_activity for select to authenticated
using (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));
create policy "activity_insert_accessible_project" on public.ticket_activity for insert to authenticated
with check (exists (select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)));

-- Remove public RPC surface from old helpers.
revoke all on function public.current_user_is_admin() from public, anon, authenticated;
revoke all on function public.can_access_project(uuid) from public, anon, authenticated;
revoke all on function public.handle_new_auth_user() from public, anon, authenticated;
drop function public.current_user_is_admin();
drop function public.can_access_project(uuid);
drop function public.handle_new_auth_user();