-- FOR-48 owner/member workflow boundaries. Disposable database only.
insert into auth.users(id,email) values ('00000000-0000-4000-8000-000000000002','operator@example.invalid');
update public.profiles set role='admin' where id='00000000-0000-4000-8000-000000000002';
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $$
declare p uuid:='00000000-0000-4000-8000-000000000011'; owner uuid:='00000000-0000-4000-8000-000000000001'; t uuid; n bigint;
begin
 t:=public.forge_create_ticket(p,'member ordinary ticket','Fixture description','Task','High',array['initial criterion']);
 if (select count(*) from public.acceptance_criteria where ticket_id=t)<>1 then raise exception 'atomic creation lost criteria'; end if;
 begin
   perform public.forge_create_ticket(p,'invalid atomic creation','Fixture','Task','High',array['']);
   raise exception 'invalid atomic ticket accepted';
 exception when check_violation then null; end;
 if exists(select 1 from public.tickets where title='invalid atomic creation') then raise exception 'invalid atomic ticket persisted'; end if;
 update public.tickets set title='member edited title' where id=t;
 if (select title from public.tickets where id=t) is distinct from 'member edited title' then raise exception 'ordinary member edit broken'; end if;
 begin
   update public.tickets set status='Done' where id=t;
 exception when insufficient_privilege then null; end;
 if (select status from public.tickets where id=t) is distinct from 'Backlog' then raise exception 'member changed workflow directly'; end if;
 begin
   insert into public.tickets(project_id,title,type,priority,status,created_by) values(p,'invalid member ticket','Task','High','Done',owner);
   raise exception 'member created ticket in Done';
 exception when insufficient_privilege then null; end;
 begin
   insert into public.acceptance_criteria(ticket_id,text,done) values(t,'member forged criterion',true);
   raise exception 'member inserted checked criterion';
 exception when insufficient_privilege then null; end;
 select id into t from public.tickets where title='full pipeline fixture';
 begin
   update public.acceptance_criteria set done=false where ticket_id=t;
 exception when insufficient_privilege or check_violation then null; end;
 if exists(select 1 from public.acceptance_criteria where ticket_id=t and not done) then raise exception 'member changed verification evidence'; end if;
 begin
   delete from public.tickets where id=t;
 exception when insufficient_privilege or check_violation then null; end;
 if not exists(select 1 from public.tickets where id=t) then raise exception 'member deleted execution history'; end if;
 begin
   insert into public.agent_runs(ticket_id,role,status) values(t,'QA','pending');
   raise exception 'member inserted fake pending attempt';
 exception when insufficient_privilege then null; end;
 begin
   insert into public.ticket_activity(ticket_id,actor_name,actor_type,action) values(t,'Operator','human','forged audit');
   raise exception 'member forged audit';
 exception when insufficient_privilege then null; end;
 raise notice 'PASS: member controls, immutable attempts and ordinary ticket creation';
end $$;
reset role;

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
do $$
declare t uuid;
begin
 select id into t from public.tickets where title='member edited title';
 update public.tickets set status='Ready' where id=t;
 if not exists(select 1 from public.tickets where id=t and status='Ready' and assigned_agent='Planner') then raise exception 'operator planning broken'; end if;
 begin
   update public.tickets set status='Done' where id=t;
   raise exception 'operator bypassed Release';
 exception when insufficient_privilege then null; end;
 insert into public.acceptance_criteria(ticket_id,text,done) values(t,'operator verified fixture',true);
 if not exists(select 1 from public.ticket_activity where ticket_id=t and action like '%acceptance criterion%') then raise exception 'operator criterion audit absent'; end if;
 select id into t from public.tickets where title='full pipeline fixture';
 begin
   update public.tickets set status='QA' where id=t;
 exception when insufficient_privilege then null; end;
 if (select status from public.tickets where id=t) is distinct from 'Done' then raise exception 'operator direct mutation of bound workflow'; end if;
 begin
   delete from public.projects where id='00000000-0000-4000-8000-000000000011';
 exception when check_violation or insufficient_privilege then null; end;
 if not exists(select 1 from public.tickets where id=t) then raise exception 'project delete erased execution history'; end if;
 begin
   update public.acceptance_criteria set done=false where ticket_id=t;
   raise exception 'operator changed completed verification';
 exception when check_violation then null; end;
 raise notice 'PASS: operator audit, completed verification and cascade protection';
end $$;
reset role;

do $$
begin
 if to_regprocedure('public.forge_operator_unblock(uuid,uuid,text)') is null then raise exception 'operator unblock missing'; end if;
 if has_function_privilege('authenticated','public.forge_operator_unblock(uuid,uuid,text)','EXECUTE') or has_function_privilege('anon','public.forge_operator_unblock(uuid,uuid,text)','EXECUTE') then raise exception 'operator unblock RPC broadly executable'; end if;
end $$;
set local role service_role;
do $$
declare t uuid; p uuid:='00000000-0000-4000-8000-000000000011'; owner uuid:='00000000-0000-4000-8000-000000000001'; admin uuid:='00000000-0000-4000-8000-000000000002'; c uuid; e uuid; r jsonb; before_count bigint;
begin
 select id into t from public.tickets where title='member edited title';
 select ac.id into c from public.agent_credentials ac join public.agents a on a.id=ac.agent_id where ac.project_id=p and a.role='Planner';
 r:=public.forge_execution_action('reserve',c,t,null,null,'','',30,'');
 if (r->>'http_status')::int is distinct from 200 then raise exception 'operator planned ticket is not dispatchable: %',r; end if;
 e:=(r->'lease'->>'execution_id')::uuid;
 r:=public.forge_execution_action('claim',c,t,e,null,'','',30,'');
 if (r->>'http_status')::int is distinct from 200 then raise exception 'operator planned ticket is not claimable: %',r; end if;
 r:=public.forge_execution_action('release_lease',c,t,e,null,'','',30,'fixture cancellation');
 if (r->>'http_status')::int is distinct from 200 then raise exception 'planned fixture cancellation failed'; end if;
 raise notice 'PASS: ordinary operator plan dispatch and claim';
 select ac.id into c from public.agent_credentials ac join public.agents a on a.id=ac.agent_id where ac.project_id=p and a.role='QA';
 insert into public.tickets(project_id,title,type,priority,status,assigned_agent,created_by) values(p,'operator unblock fixture','Task','High','QA','QA',owner) returning id into t;
 update public.tickets set description='Disposable blocker scope' where id=t;
 insert into public.acceptance_criteria(ticket_id,text) values(t,'Disposable criterion');
 r:=public.forge_execution_action('claim',c,t,null,null,'','',30,''); e:=(r->>'execution_id')::uuid;
 r:=public.forge_execution_action('handoff',c,t,e,'BLOCKED','needs decision','evidence',30,'');
 if (r->>'http_status')::int is distinct from 200 then raise exception 'fixture BLOCKED handoff failed'; end if;
 r:=public.forge_operator_unblock(owner,t,'member reason');
 if (r->>'http_status')::int is distinct from 403 then raise exception 'nonadmin unblock allowed'; end if;
 r:=public.forge_operator_unblock(admin,t,'');
 if (r->>'http_status')::int is distinct from 400 then raise exception 'unblock without reason'; end if;
 select count(*) into before_count from public.ticket_activity where ticket_id=t;
 perform set_config('forge.test.fail_table','ticket_activity',true);
 begin
   perform public.forge_operator_unblock(admin,t,'verified retry');
   raise exception 'unblock fault did not propagate';
 exception when raise_exception then if SQLERRM<>'fixture injection ticket_activity' then raise; end if; end;
 perform set_config('forge.test.fail_table','',true);
 if (select status from public.ticket_runtime_blockers where ticket_id=t) is distinct from 'active' or (select count(*) from public.ticket_activity where ticket_id=t)<>before_count then raise exception 'partial unblock'; end if;
 r:=public.forge_operator_unblock(admin,t,'verified retry');
 if (r->>'http_status')::int is distinct from 200 or (select status from public.ticket_runtime_blockers where ticket_id=t) is distinct from 'resolved' then raise exception 'operator unblock failed'; end if;
 if not exists(select 1 from public.ticket_activity where ticket_id=t and actor_id=admin and actor_type='human') then raise exception 'unblock audit owner absent'; end if;
 r:=public.forge_execution_action('claim',c,t,null,null,'','',30,'');
 if (r->>'http_status')::int is distinct from 200 or (r->>'execution_id')::uuid=e then raise exception 'retry did not create new attempt'; end if;
 raise notice 'PASS: atomic owner unblock and fresh attempt';
end $$;
reset role;

-- Explicit legacy replan must not modify historical agent rows or permit silent dispatch.
set local role service_role;
do $$
declare p uuid:='00000000-0000-4000-8000-000000000011'; owner uuid:='00000000-0000-4000-8000-000000000001'; admin uuid:='00000000-0000-4000-8000-000000000002'; t uuid; qa uuid; planner uuid; historic uuid; original jsonb; r jsonb;
begin
 insert into public.tickets(project_id,title,description,type,priority,status,assigned_agent,created_by,workflow_version)
 values(p,'legacy reconciliation fixture','Actual legacy scope','Task','High','QA','QA',owner,'legacy') returning id into t;
 insert into public.agent_runs(ticket_id,role,status,report,completed_at) values(t,'Builder','passed','preserve old evidence',clock_timestamp()) returning id into historic;
 select to_jsonb(ar) into original from public.agent_runs ar where id=historic;
 select c.id into qa from public.agent_credentials c join public.agents a on a.id=c.agent_id where c.project_id=p and a.role='QA';
 select c.id into planner from public.agent_credentials c join public.agents a on a.id=c.agent_id where c.project_id=p and a.role='Planner';
 r:=public.forge_execution_action('claim',qa,t,null,null,'','',30,'');
 if (r->>'http_status')::int<>409 or exists(select 1 from public.orchestrator_leases where ticket_id=t) then raise exception 'legacy auto-claimed'; end if;
 r:=public.forge_operator_replan_legacy(admin,t,'reviewed legacy scope');
 if (r->>'http_status')::int<>409 then raise exception 'legacy with no criteria was replanned'; end if;
 insert into public.acceptance_criteria(ticket_id,text) values(t,'Actually specified criterion');
 r:=public.forge_operator_replan_legacy(owner,t,'unauthorized');
 if (r->>'http_status')::int<>403 then raise exception 'member replanned legacy'; end if;
 r:=public.forge_operator_replan_legacy(admin,t,'reviewed legacy scope');
 if (r->>'http_status')::int<>200 or not exists(select 1 from public.tickets where id=t and status='Ready' and assigned_agent='Planner' and workflow_version='atomic') then raise exception 'legacy replan failed: %',r; end if;
 if (select to_jsonb(ar) from public.agent_runs ar where id=historic) is distinct from original then raise exception 'replan changed historical evidence'; end if;
 if not exists(select 1 from public.ticket_activity where ticket_id=t and actor_id=admin and action like 'Legacy ticket replanned%') then raise exception 'legacy replan audit missing'; end if;
 r:=public.forge_execution_action('claim',planner,t,null,null,'','',30,'');
 if (r->>'http_status')::int<>200 then raise exception 'replanned legacy ticket cannot start from Planner'; end if;
 raise notice 'PASS: explicit audited legacy replan preserves historical evidence';
end $$;
reset role;
