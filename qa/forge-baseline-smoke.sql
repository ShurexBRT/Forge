-- Run only on the disposable fixture; synthetic data is rolled back.
do $$
begin
 if (select count(*) from public.agents) <> 6 then raise exception 'Expected six generic agent roles'; end if;
 if exists(select 1 from public.projects) or exists(select 1 from public.agent_credentials) then raise exception 'Baseline must not contain production data'; end if;
 if not exists(select 1 from pg_constraint where conrelid='public.ticket_runtime_blockers'::regclass and conname='ticket_runtime_blockers_ticket_unique') then raise exception 'Blocker requires unique ticket constraint'; end if;
 if not exists(select 1 from pg_indexes where schemaname='public' and tablename='orchestrator_leases' and indexdef ilike '%unique%where%active%') then raise exception 'Missing unique active lease constraint'; end if;
end $$;
