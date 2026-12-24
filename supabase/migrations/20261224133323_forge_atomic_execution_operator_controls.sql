-- FOR-47/FOR-48 reviewed forward migration. Never re-run manually against a migrated project.
-- Existing tickets are held for operator reconciliation, not rewritten or silently redispatched.
alter table public.tickets add column workflow_version text not null default 'legacy' check(workflow_version in ('legacy','atomic'));
alter table public.tickets alter column workflow_version set default 'atomic';
alter table public.agent_runs add column execution_id uuid unique
 references public.orchestrator_leases(execution_id) deferrable initially deferred;
alter table public.orchestrator_leases add column handoff_hash text, add column handoff_receipt jsonb,
 add constraint forge_handoff_receipt_pair check ((handoff_hash is null) = (handoff_receipt is null));

create function public.forge_execution_action(
 p_action text, p_credential_id uuid, p_ticket_id uuid, p_execution_id uuid,
 p_result text, p_note text, p_report text, p_extend_minutes integer, p_reason text
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
 t public.tickets%rowtype; l public.orchestrator_leases%rowtype; r public.agent_runs%rowtype;
 v_project uuid; v_agent uuid; v_role text; v_name text; v_ticket uuid;
 v_now timestamptz; v_direction text; v_valid boolean; v_hash text; v_receipt jsonb;
 v_next_status text; v_next_agent text; v_run_status text;
 v_note text:=coalesce(p_note,''); v_report text:=coalesce(p_report,'');
begin
 if p_action is null or p_action not in ('claim','reserve','handoff','heartbeat','release_lease') then
   return jsonb_build_object('http_status',400,'error','Invalid execution action');
 end if;
 if p_action='handoff' and (p_result is null or p_result not in ('PASS','FAIL','BLOCKED','CHANGES_REQUESTED')) then
   return jsonb_build_object('http_status',400,'error','Invalid handoff result');
 end if;
 if p_action in ('handoff','heartbeat','release_lease') and p_execution_id is null then
   return jsonb_build_object('http_status',case when p_action='handoff' then 409 else 400 end,'error','execution_id required; claim first');
 end if;
 if (p_action='heartbeat' and (p_extend_minutes is null or p_extend_minutes not between 5 and 60)) or (p_action='reserve' and (p_execution_id is not null or p_extend_minutes is null or p_extend_minutes not between 5 and 120)) then
   return jsonb_build_object('http_status',400,'error','Invalid heartbeat duration');
 end if;

 -- Authenticate again in the transaction, not solely in the Edge Function.
 select c.project_id,a.id,a.role,a.name into v_project,v_agent,v_role,v_name
 from public.agent_credentials c join public.agents a on a.id=c.agent_id
 join public.project_agents pa on pa.project_id=c.project_id and pa.agent_id=c.agent_id
 where c.id=p_credential_id and c.active and c.revoked_at is null and a.status='active' and pa.enabled
 for share of c,a,pa;
 if not found then return jsonb_build_object('http_status',403,'error','Agent is not authorized'); end if;

 v_ticket:=p_ticket_id;
 if p_action in ('heartbeat','release_lease') then
   select ticket_id into v_ticket from public.orchestrator_leases where execution_id=p_execution_id;
   if not found or (p_ticket_id is not null and v_ticket is distinct from p_ticket_id) then
     return jsonb_build_object('http_status',404,'error','Execution not found');
   end if;
 end if;
 -- Lock the ticket first, then its lease. Every mutation below uses this order.
 select * into t from public.tickets where id=v_ticket and project_id=v_project for update;
 if not found then return jsonb_build_object('http_status',404,'error','Ticket not found'); end if;

 if p_execution_id is not null then
   select * into l from public.orchestrator_leases where execution_id=p_execution_id and ticket_id=t.id
     and agent_id=v_agent and agent_role=v_role for update;
   if not found then return jsonb_build_object('http_status',case when p_action in ('heartbeat','release_lease') then 404 else 409 end,'error','Execution does not own this ticket'); end if;
 end if;

 -- A committed retry may arrive after the ticket advanced to the next role.
 -- Only the same authorized execution and exact payload may receive its original receipt.
 if p_action='handoff' then
   v_hash:=encode(sha256(convert_to(jsonb_build_array(p_result,v_note,v_report)::text,'UTF8')),'hex');
   if l.handoff_receipt is not null then
     if l.handoff_hash=v_hash then return l.handoff_receipt; end if;
     return jsonb_build_object('http_status',409,'error','Conflicting handoff retry');
   end if;
 end if;

 if p_action<>'release_lease' and t.assigned_agent is distinct from v_role then return jsonb_build_object('http_status',409,'error','Ticket is assigned to a different role'); end if;
 v_valid:=case
   when v_role in ('Planner','Builder') then t.status in ('Ready','In Progress')
   when v_role='Reviewer' then t.status='Review'
   when v_role in ('QA','Browser') then t.status='QA'
   when v_role='Release' then t.status='Ready to Release'
   else false end;
 if p_action<>'release_lease' and not v_valid then return jsonb_build_object('http_status',409,'error','Role cannot execute the current ticket status'); end if;

 if p_action in ('claim','reserve') then
   if t.workflow_version<>'atomic' then return jsonb_build_object('http_status',409,'error','Legacy ticket requires operator replan'); end if;
   if btrim(t.description)='' or not exists(select 1 from public.acceptance_criteria where ticket_id=t.id) then
     return jsonb_build_object('http_status',409,'error','Ticket needs a description and acceptance criteria');
   end if;
 end if;
 if p_action in ('claim','reserve') or (p_action='handoff' and p_result='PASS') then
   -- Lock present guard rows before rechecking. Ticket FOR UPDATE also serializes
   -- new child inserts which require its FK lock.
   select status into v_direction from public.project_direction where project_id=t.project_id for share;
   if coalesce(v_direction,'unreviewed')<>'defined' and (v_role<>'Planner' or p_action='handoff') then
     return jsonb_build_object('http_status',409,'error','Product Direction is not defined');
   end if;
   perform 1 from public.decision_requests where ticket_id=t.id for share;
   perform 1 from public.ticket_runtime_blockers where ticket_id=t.id for share;
   perform 1 from public.ticket_dependencies where ticket_id=t.id for share;
   perform 1 from public.tickets dep join public.ticket_dependencies d on d.depends_on_ticket_id=dep.id where d.ticket_id=t.id order by dep.id for share of dep;
   if exists(select 1 from public.decision_requests where ticket_id=t.id and status='open')
     or exists(select 1 from public.ticket_runtime_blockers where ticket_id=t.id and status='active')
     or exists(select 1 from public.ticket_dependencies d left join public.tickets dep on dep.id=d.depends_on_ticket_id where d.ticket_id=t.id and (dep.id is null or dep.status<>'Done')) then
       return jsonb_build_object('http_status',409,'error','Ticket has an open guard');
   end if;
 end if;

 -- The timestamp must be acquired AFTER locking and guard reads.
 v_now:=clock_timestamp();
 if p_execution_id is not null and (l.status<>'active' or l.lease_until<=v_now) then
   return jsonb_build_object('http_status',409,'error','Execution lease expired or inactive');
 end if;

 if p_action in ('claim','reserve') then
   if p_execution_id is null then
     with expired as (
       update public.orchestrator_leases set status='expired',released_at=v_now,release_reason='Lease expired before claim'
       where ticket_id=t.id and status='active' and lease_until<=v_now returning execution_id
     )
     update public.agent_runs set status='failed',completed_at=v_now,note='Execution lease expired'
       where execution_id in (select execution_id from expired) and status='active' and completed_at is null;
     if exists(select 1 from public.orchestrator_leases where ticket_id=t.id and status='active') then
       return jsonb_build_object('http_status',409,'error','Ticket already leased');
     end if;
     insert into public.orchestrator_leases(ticket_id,agent_id,agent_role,lease_until,acquired_at,heartbeat_at,metadata)
     values(t.id,v_agent,v_role,v_now+make_interval(mins=>case when p_action='reserve' then p_extend_minutes else 30 end),v_now,v_now,jsonb_build_object('selected_by',case when p_action='reserve' then 'orchestrator-dispatch' else 'agent-gateway' end)) returning * into l;
   end if;
   if p_action='reserve' then
     insert into public.ticket_activity(ticket_id,actor_name,actor_type,action)
     values(t.id,'Orchestrator','system','Dispatch lease reserved for '||v_role||' (execution '||l.execution_id::text||')');
     return jsonb_build_object('http_status',200,'execution_id',l.execution_id,'lease',to_jsonb(l)-'handoff_hash'-'handoff_receipt');
   end if;
   select * into r from public.agent_runs where execution_id=l.execution_id for update;
   if found then
     v_now:=clock_timestamp();
     if l.lease_until<=v_now then return jsonb_build_object('http_status',409,'error','Execution lease expired'); end if;
     if r.ticket_id<>t.id or r.agent_id is distinct from v_agent or r.role<>v_role or r.status<>'active' or r.completed_at is not null then
       return jsonb_build_object('http_status',409,'error','Execution run is not claimable');
     end if;
   else
     -- Never update ticket_id + role: retain existing attempts and initialize a
     -- distinct row for the exact execution (including pre-reserved dispatch).
     insert into public.agent_runs(ticket_id,role,status,agent_id,execution_id,started_at,created_at)
     values(t.id,v_role,'active',v_agent,l.execution_id,v_now,v_now) returning * into r;
     if v_role in ('Planner','Builder') and t.status='Ready' then update public.tickets set status='In Progress' where id=t.id; end if;
     insert into public.ticket_activity(ticket_id,actor_name,actor_type,action)
     values(t.id,v_name,'agent',v_role||' claimed ticket (execution '||l.execution_id::text||')');
   end if;
   return jsonb_build_object('http_status',200,'execution_id',l.execution_id,'run_id',r.id);
 end if;

 if p_action='heartbeat' then
   update public.orchestrator_leases set heartbeat_at=v_now,lease_until=greatest(l.lease_until,v_now+make_interval(mins=>p_extend_minutes)) where id=l.id returning * into l;
   return jsonb_build_object('http_status',200,'lease',to_jsonb(l)-'handoff_hash'-'handoff_receipt');
 end if;
 if p_action='release_lease' then
   update public.agent_runs set status='failed',completed_at=v_now,note=coalesce(nullif(p_reason,''),'Execution released by agent')
     where execution_id=l.execution_id and status='active' and completed_at is null;
   update public.orchestrator_leases set status='cancelled',released_at=v_now,release_reason=coalesce(nullif(p_reason,''),'Released by agent') where id=l.id;
   return jsonb_build_object('http_status',200,'ok',true);
 end if;

 select * into r from public.agent_runs where execution_id=l.execution_id for update;
 if not found or r.ticket_id<>t.id or r.agent_id is distinct from v_agent or r.role<>v_role or r.status<>'active' or r.completed_at is not null then
   return jsonb_build_object('http_status',409,'error','Claim the exact execution before handoff');
 end if;
 -- Recheck the database time after run lock acquisition as well.
 v_now:=clock_timestamp();
 if l.lease_until<=v_now then return jsonb_build_object('http_status',409,'error','Execution lease expired'); end if;
 if p_result='PASS' and v_role='Release' then
   perform 1 from public.acceptance_criteria where ticket_id=t.id for share;
   if not exists(select 1 from public.acceptance_criteria where ticket_id=t.id)
     or exists(select 1 from public.acceptance_criteria where ticket_id=t.id and not done)
     or exists(
       select 1 from unnest(array['Planner','Builder','Reviewer','QA','Browser']) as needed(role_name)
       where not exists (
         select 1 from (
           select ar.status, ar.execution_id from public.agent_runs ar where ar.ticket_id=t.id and ar.role=needed.role_name and ar.execution_id is not null
           order by ar.created_at desc, ar.id desc limit 1
         ) latest join public.orchestrator_leases prior on prior.execution_id=latest.execution_id
         where latest.status='passed' and prior.handoff_receipt->>'result'='PASS'
       )
     ) then
       return jsonb_build_object('http_status',409,'error','Release requires checked acceptance criteria and prior execution evidence');
   end if;
 end if;
 v_next_status:=t.status; v_next_agent:=v_role;
 if p_result='PASS' then
   case v_role
     when 'Planner' then v_next_status:='Ready'; v_next_agent:='Builder';
     when 'Builder' then v_next_status:='Review'; v_next_agent:='Reviewer';
     when 'Reviewer' then v_next_status:='QA'; v_next_agent:='QA';
     when 'QA' then v_next_status:='QA'; v_next_agent:='Browser';
     when 'Browser' then v_next_status:='Ready to Release'; v_next_agent:='Release';
     when 'Release' then v_next_status:='Done'; v_next_agent:=null;
   end case;
 elsif p_result in ('FAIL','CHANGES_REQUESTED') and v_role in ('Builder','Reviewer','QA','Browser') then
   v_next_status:='In Progress'; v_next_agent:='Builder';
 end if;

 -- BLOCKED keeps the prior UI status vocabulary but closes this attempt.
 v_run_status:=case when p_result='PASS' then 'passed' when p_result='BLOCKED' then 'active' else 'failed' end;
 update public.agent_runs set status=v_run_status,note=v_note,report=v_report,completed_at=v_now where id=r.id;
 insert into public.ticket_comments(ticket_id,author_name,author_type,body)
 values(t.id,v_name,'agent','### '||v_role||' Report'||chr(10)||chr(10)||'**Result:** '||p_result||chr(10)||chr(10)||coalesce(nullif(v_report,''),nullif(v_note,''),'No additional details.'));
 if p_result='BLOCKED' then
   insert into public.ticket_runtime_blockers(ticket_id,source_agent_id,source_role,source_execution_id,reason,status)
   values(t.id,v_agent,v_role,l.execution_id,coalesce(nullif(v_note,''),nullif(v_report,''),v_role||' reported a blocker.'),'active')
   on conflict(ticket_id) do update set source_agent_id=excluded.source_agent_id,source_role=excluded.source_role,
      source_execution_id=excluded.source_execution_id,reason=excluded.reason,status='active',
      created_at=v_now,resolved_at=null,resolved_by_actor=null,resolution_note='';
 else
   update public.tickets set status=v_next_status,assigned_agent=v_next_agent where id=t.id;
 end if;
 v_receipt:=jsonb_build_object('http_status',200,'execution_id',l.execution_id,'run_id',r.id,'result',p_result,'ticket_status',v_next_status,'assigned_agent',v_next_agent);
 update public.orchestrator_leases set status=case when p_result='BLOCKED' then 'cancelled' else 'released' end,
   released_at=v_now,release_reason='Handoff '||p_result,handoff_hash=v_hash,handoff_receipt=v_receipt where id=l.id;
 insert into public.ticket_activity(ticket_id,actor_name,actor_type,action)
 values(t.id,v_name,'agent',v_role||' handoff: '||p_result||case when p_result='BLOCKED' then ' -> runtime blocker active' else ' -> '||coalesce(v_next_agent,'closed') end);
 return v_receipt;
end;
$$;
revoke all on function public.forge_execution_action(text,uuid,uuid,uuid,text,text,text,integer,text) from public, anon, authenticated;
grant execute on function public.forge_execution_action(text,uuid,uuid,uuid,text,text,text,integer,text) to service_role;
-- Existing authenticated human workflow may create pending unbound rows.
-- Machine-owned attempts must not be inserted, edited, detached or removed via browser RLS.
create policy forge_runs_bound_insert_guard on public.agent_runs as restrictive for insert to authenticated with check (execution_id is null);
create policy forge_runs_bound_update_guard on public.agent_runs as restrictive for update to authenticated using (execution_id is null) with check (execution_id is null);
create policy forge_runs_bound_delete_guard on public.agent_runs as restrictive for delete to authenticated using (execution_id is null);

-- FOR-48: role-managed workflow is independent of ordinary browser CRUD.
-- The existing trusted operator can plan unleased tickets, while machine-owned
-- transitions must use the transaction. Preserve all historical execution evidence.
create function private.forge_ticket_browser_guard() returns trigger language plpgsql security invoker set search_path='' as $$
begin
 if current_user<>'authenticated' then return new; end if;
 if tg_op='INSERT' then
   if new.status<>'Backlog' or new.assigned_agent is not null or new.workflow_version<>'atomic' then
     raise insufficient_privilege using message='Browser tickets must start in Backlog without an assigned agent';
   end if;
 elsif new.id is distinct from old.id or new.project_id is distinct from old.project_id or new.created_by is distinct from old.created_by or new.ticket_number is distinct from old.ticket_number or new.workflow_version is distinct from old.workflow_version then
   raise insufficient_privilege using message='Ticket identity is immutable';
 elsif (new.title is distinct from old.title or new.description is distinct from old.description or new.type is distinct from old.type)
    and old.workflow_version='atomic' and private.forge_ticket_has_execution(old.id) then
   raise insufficient_privilege using message='Execution scope is frozen after work starts';
 elsif new.status is distinct from old.status or new.assigned_agent is distinct from old.assigned_agent then
   if old.workflow_version='legacy' then raise insufficient_privilege using message='Use audited legacy replan'; end if;
   if not private.current_user_is_admin() then raise insufficient_privilege using message='Only an operator can plan workflow state'; end if;
   if private.forge_ticket_has_execution(old.id) then
     raise insufficient_privilege using message='Use the agent execution workflow for tickets with execution history';
   end if;
   if new.status='Ready' and old.status in ('Backlog','Ready') then
     if btrim(new.description)='' or not exists(select 1 from public.acceptance_criteria where ticket_id=old.id) then
       raise check_violation using message='Planning requires a description and at least one acceptance criterion';
     end if;
     new.assigned_agent:='Planner';
   elsif new.status='Backlog' and old.status in ('Ready','Backlog') then
     new.assigned_agent:=null;
   else
     raise insufficient_privilege using message='Only Backlog and Ready planning transitions are manual; agents own subsequent stages';
   end if;
 end if;
 return new;
end $$;
revoke all on function private.forge_ticket_browser_guard() from public, anon, authenticated;
create trigger forge_ticket_browser_guard before insert or update on public.tickets for each row execute function private.forge_ticket_browser_guard();

-- This invariant deliberately runs with complete catalog visibility even during
-- cascading project/user deletion. It cannot be called as a public RPC.
create function private.forge_preserve_ticket_history() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if exists(select 1 from public.orchestrator_leases where ticket_id=old.id)
   or exists(select 1 from public.agent_runs where ticket_id=old.id and (status<>'pending' or execution_id is not null or completed_at is not null)) then
     raise check_violation using message='Execution history must be retained; archive rather than delete this ticket or parent project';
 end if;
 return old;
end $$;
revoke all on function private.forge_preserve_ticket_history() from public, anon, authenticated;
create trigger forge_preserve_ticket_history before delete on public.tickets for each row execute function private.forge_preserve_ticket_history();
create policy forge_tickets_operator_delete_guard on public.tickets as restrictive for delete to authenticated using (private.current_user_is_admin());

create function private.forge_ticket_has_execution(target uuid) returns boolean language sql volatile security definer set search_path='' as $$
 select exists(select 1 from public.tickets t where t.id=target and private.can_access_project(t.project_id)
  and (exists(select 1 from public.orchestrator_leases l where l.ticket_id=t.id)
    or exists(select 1 from public.agent_runs r where r.ticket_id=t.id and r.execution_id is not null)));
$$;
revoke all on function private.forge_ticket_has_execution(uuid) from public,anon;
grant execute on function private.forge_ticket_has_execution(uuid) to authenticated;
create function private.forge_legacy_scope_editable(target uuid) returns boolean language sql volatile security definer set search_path='' as $$
 select exists(select 1 from public.tickets t where t.id=target and t.workflow_version='legacy'
  and private.current_user_is_admin()
  and not exists(select 1 from public.orchestrator_leases l where l.ticket_id=t.id and l.status='active' and l.lease_until>clock_timestamp())
  and not exists(select 1 from public.agent_runs r where r.ticket_id=t.id and r.execution_id is not null));
$$;
revoke all on function private.forge_legacy_scope_editable(uuid) from public,anon;
grant execute on function private.forge_legacy_scope_editable(uuid) to authenticated;
create function private.forge_criteria_browser_guard() returns trigger language plpgsql security invoker set search_path='' as $$
declare target uuid; ticket_state text; bound boolean;
begin
 if current_user<>'authenticated' then
   if tg_op='DELETE' then return old; else return new; end if;
 end if;
 target:=case when tg_op='DELETE' then old.ticket_id else new.ticket_id end;
 -- Serialize criterion changes against claim/handoff/release.
 select status into ticket_state from public.tickets where id=target for update;
 if tg_op='DELETE' and not found then return old; end if;
 if ticket_state='Done' then raise check_violation using message='Completed ticket verification is immutable'; end if;
 bound:=private.forge_ticket_has_execution(target);
 if bound and (tg_op<>'UPDATE' or new.text is distinct from old.text) and not (tg_op='INSERT' and private.forge_legacy_scope_editable(target)) then
   raise check_violation using message='Criteria scope is frozen once execution has started';
 end if;
 if tg_op='INSERT' then
   if new.done and not private.current_user_is_admin() then raise insufficient_privilege using message='Only an operator may record criterion verification'; end if;
 elsif not private.current_user_is_admin() then
   raise insufficient_privilege using message='Only an operator may change or remove acceptance criteria';
 elsif tg_op='UPDATE' then
   if new.ticket_id is distinct from old.ticket_id or new.id is distinct from old.id then raise insufficient_privilege using message='Acceptance criterion identity is immutable'; end if;
   if new.text is distinct from old.text and new.done then raise check_violation using message='Changed criterion requires fresh verification'; end if;

 end if;
 if tg_op='DELETE' then return old; else return new; end if;
end $$;
revoke all on function private.forge_criteria_browser_guard() from public, anon, authenticated;
create trigger forge_criteria_browser_guard before insert or update or delete on public.acceptance_criteria for each row execute function private.forge_criteria_browser_guard();

-- Audit is written by the database, not by arbitrary browser payloads.
create function private.forge_criteria_browser_audit() returns trigger language plpgsql security definer set search_path='' as $$
declare target uuid;
begin
 if current_setting('role',true)<>'authenticated' or not private.current_user_is_admin() then return null; end if;
 target:=case when tg_op='DELETE' then old.ticket_id else new.ticket_id end;
 if not exists(select 1 from public.tickets where id=target) then return null; end if;
 insert into public.ticket_activity(ticket_id,actor_id,actor_name,actor_type,action)
 values(target,auth.uid(),'Operator','human',lower(tg_op)||' acceptance criterion '||
   case when tg_op='DELETE' then old.id::text else new.id::text end||
   case when tg_op='DELETE' then '' else ' (verified='||new.done::text||')' end);
 return null;
end $$;
revoke all on function private.forge_criteria_browser_audit() from public,anon,authenticated;
create trigger forge_criteria_browser_audit after insert or update or delete on public.acceptance_criteria for each row execute function private.forge_criteria_browser_audit();
alter function public.log_ticket_activity() security definer;
revoke all on function public.log_ticket_activity() from public,anon,authenticated;
revoke insert on public.ticket_activity from authenticated,anon;

-- The browser does not own specialist run results, runtime blockers, or leases.
-- Only the existing ticket insert trigger generates the six pending placeholders.
alter function public.create_default_agent_runs() security definer;
revoke all on function public.create_default_agent_runs() from public,anon,authenticated;
create policy forge_runs_service_insert_only on public.agent_runs as restrictive for insert to authenticated with check(false);
create policy forge_runs_service_update_only on public.agent_runs as restrictive for update to authenticated using(false) with check(false);
create policy forge_runs_service_delete_only on public.agent_runs as restrictive for delete to authenticated using(false);
revoke insert, update, delete on public.ticket_runtime_blockers,public.orchestrator_leases from anon,authenticated;
grant select on public.ticket_runtime_blockers to authenticated;

-- Operator unblock: user identity supplied only by trusted authenticated Edge path.
create function public.forge_operator_unblock(p_actor_id uuid,p_ticket_id uuid,p_reason text)
 returns jsonb language plpgsql security invoker set search_path='' as $$
declare t public.tickets%rowtype; b public.ticket_runtime_blockers%rowtype; why text:=btrim(coalesce(p_reason,''));
begin
 if why='' or length(why)>4000 then return jsonb_build_object('http_status',400,'error','A concise reason is required'); end if;
 perform 1 from public.profiles where id=p_actor_id and role='admin' for share;
 if not found then return jsonb_build_object('http_status',403,'error','Operator access required'); end if;
 select * into t from public.tickets where id=p_ticket_id for update;
 if not found then return jsonb_build_object('http_status',404,'error','Ticket not found'); end if;
 select * into b from public.ticket_runtime_blockers where ticket_id=t.id and status='active' for update;
 if not found then return jsonb_build_object('http_status',404,'error','No active runtime blocker'); end if;
 if exists(select 1 from public.orchestrator_leases where ticket_id=t.id and status='active' and lease_until>clock_timestamp()) then
   return jsonb_build_object('http_status',409,'error','An active execution still owns this ticket');
 end if;
 update public.ticket_runtime_blockers set status='resolved',resolved_at=clock_timestamp(),resolved_by_actor='Operator '||p_actor_id::text,resolution_note=why where id=b.id;
 insert into public.ticket_activity(ticket_id,actor_id,actor_name,actor_type,action)
 values(t.id,p_actor_id,'Operator','human','Runtime blocker resolved for retry: '||why);
 insert into public.ticket_comments(ticket_id,author_id,author_name,author_type,body)
 values(t.id,p_actor_id,'Operator','human','Runtime blocker resolved for retry.'||chr(10)||chr(10)||'Reason: '||why);
 return jsonb_build_object('http_status',200,'ok',true,'ticket_id',t.id);
end $$;
revoke all on function public.forge_operator_unblock(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.forge_operator_unblock(uuid,uuid,text) to service_role;

-- User-authenticated creation is atomic: no orphaned partial tickets if criteria fail.
create function public.forge_create_ticket(p_project_id uuid,p_title text,p_description text,p_type text,p_priority text,p_criteria text[])
returns uuid language plpgsql security invoker set search_path='' as $$
declare t uuid;
begin
 if auth.uid() is null then raise insufficient_privilege using message='Sign in to create tickets'; end if;
 if btrim(coalesce(p_title,''))='' or btrim(coalesce(p_description,''))='' or coalesce(cardinality(p_criteria),0) not between 1 and 30
   or exists(select 1 from unnest(p_criteria) c where c is null or length(btrim(c)) not between 1 and 500) then
   raise check_violation using message='Title, description and 1–30 acceptance criteria of up to 500 characters are required';
 end if;
 insert into public.tickets(project_id,title,description,type,priority,status,created_by)
 values(p_project_id,btrim(p_title),btrim(p_description),p_type,p_priority,'Backlog',auth.uid()) returning id into t;
 insert into public.acceptance_criteria(ticket_id,text,sort_order,done)
 select t,btrim(c.criterion),c.ordinality::integer-1,false from unnest(p_criteria) with ordinality c(criterion,ordinality);
 return t;
end $$;
revoke all on function public.forge_create_ticket(uuid,text,text,text,text,text[]) from public,anon;
grant execute on function public.forge_create_ticket(uuid,text,text,text,text,text[]) to authenticated;

-- Explicit owner replan preserves all historical rows. No automatic migration of legacy tickets.
create function public.forge_operator_replan_legacy(p_actor_id uuid,p_ticket_id uuid,p_reason text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare t public.tickets%rowtype; why text:=btrim(coalesce(p_reason,''));
begin
 if why='' or length(why)>4000 then return jsonb_build_object('http_status',400,'error','A concise reason is required'); end if;
 perform 1 from public.profiles where id=p_actor_id and role='admin' for share;
 if not found then return jsonb_build_object('http_status',403,'error','Operator access required'); end if;
 select * into t from public.tickets where id=p_ticket_id for update;
 if not found then return jsonb_build_object('http_status',404,'error','Ticket not found'); end if;
 if t.workflow_version<>'legacy' or t.status='Done' then return jsonb_build_object('http_status',409,'error','Only unfinished legacy tickets can be replanned'); end if;
 if btrim(t.description)='' or not exists(select 1 from public.acceptance_criteria where ticket_id=t.id) then return jsonb_build_object('http_status',409,'error','Add a description and real acceptance criteria first'); end if;
 if exists(select 1 from public.agent_runs where ticket_id=t.id and execution_id is not null)
  or exists(select 1 from public.orchestrator_leases where ticket_id=t.id and status='active' and lease_until>clock_timestamp()) then
   return jsonb_build_object('http_status',409,'error','Existing bound execution or live lease must be reconciled first');
 end if;
 update public.tickets set workflow_version='atomic',status='Ready',assigned_agent='Planner' where id=t.id;
 insert into public.ticket_activity(ticket_id,actor_id,actor_name,actor_type,action)
 values(t.id,p_actor_id,'Operator','human','Legacy ticket replanned from '||t.status||' / '||coalesce(t.assigned_agent,'unassigned')||': '||why);
 insert into public.ticket_comments(ticket_id,author_id,author_name,author_type,body)
 values(t.id,p_actor_id,'Operator','human','Restart at Planner; earlier evidence retained.'||chr(10)||chr(10)||'Reason: '||why);
 return jsonb_build_object('http_status',200,'ok',true,'ticket_id',t.id);
end $$;
revoke all on function public.forge_operator_replan_legacy(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.forge_operator_replan_legacy(uuid,uuid,text) to service_role;
