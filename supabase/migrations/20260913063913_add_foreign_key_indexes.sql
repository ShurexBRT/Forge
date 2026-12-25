create index if not exists tickets_created_by_idx on public.tickets(created_by);
create index if not exists ticket_comments_author_id_idx on public.ticket_comments(author_id);
create index if not exists ticket_activity_actor_id_idx on public.ticket_activity(actor_id);