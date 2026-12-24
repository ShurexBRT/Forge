-- FOR-47 candidate, exercised only by disposable CI. Not a production migration yet.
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
   if exists(select 1 from public.acceptance_criteria where ticket_id=t.id and not done)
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
