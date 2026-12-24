drop policy if exists "profiles_select_self_or_admin" on public.profiles;
create policy "profiles_select_self_or_admin" on public.profiles for select to authenticated
using (id = (select auth.uid()) or private.current_user_is_admin());

drop policy if exists "project_members_select_self_or_admin" on public.project_members;
create policy "project_members_select_self_or_admin" on public.project_members for select to authenticated
using (user_id = (select auth.uid()) or private.current_user_is_admin());

drop policy if exists "projects_select_accessible" on public.projects;
create policy "projects_select_accessible" on public.projects for select to authenticated
using (private.current_user_is_admin() or exists (
  select 1 from public.project_members pm where pm.project_id = id and pm.user_id = (select auth.uid())
));

drop policy if exists "projects_admin_insert" on public.projects;
create policy "projects_admin_insert" on public.projects for insert to authenticated
with check (private.current_user_is_admin() and created_by = (select auth.uid()));

drop policy if exists "tickets_insert_accessible_project" on public.tickets;
create policy "tickets_insert_accessible_project" on public.tickets for insert to authenticated
with check (created_by = (select auth.uid()) and private.can_access_project(project_id));

drop policy if exists "comments_insert_accessible_project" on public.ticket_comments;
create policy "comments_insert_accessible_project" on public.ticket_comments for insert to authenticated
with check (author_id = (select auth.uid()) and exists (
  select 1 from public.tickets t where t.id = ticket_id and private.can_access_project(t.project_id)
));

drop policy if exists "comments_update_own_or_admin" on public.ticket_comments;
create policy "comments_update_own_or_admin" on public.ticket_comments for update to authenticated
using (author_id = (select auth.uid()) or private.current_user_is_admin())
with check (author_id = (select auth.uid()) or private.current_user_is_admin());

drop policy if exists "comments_delete_own_or_admin" on public.ticket_comments;
create policy "comments_delete_own_or_admin" on public.ticket_comments for delete to authenticated
using (author_id = (select auth.uid()) or private.current_user_is_admin());