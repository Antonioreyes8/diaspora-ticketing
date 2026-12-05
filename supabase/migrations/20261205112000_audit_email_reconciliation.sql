create table public.ticket_email_reconciliation_actions (
  id bigint generated always as identity primary key,
  attempt_id uuid not null references public.ticket_email_attempts(id) on delete restrict,
  provider_email_id text not null check (length(btrim(provider_email_id)) > 0),
  actor_id uuid not null,
  result text not null check (result in ('updated', 'already_current')),
  created_at timestamptz not null default now()
);

alter table public.ticket_email_reconciliation_actions enable row level security;
revoke all on public.ticket_email_reconciliation_actions from public, anon, authenticated, service_role;
grant select on public.ticket_email_reconciliation_actions to service_role;

create function public.admin_reconcile_ticket_email_acceptance(
  p_order_id uuid,
  p_attempt_id uuid,
  p_provider_email_id text,
  p_recipient text,
  p_actor_id uuid
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result text;
begin
  if p_order_id is null or p_attempt_id is null or p_actor_id is null then
    raise exception 'Invalid admin email reconciliation';
  end if;
  if not exists (
    select 1 from public.ticket_email_attempts
    where id = p_attempt_id and order_id = p_order_id
  ) then
    raise exception 'Email attempt does not belong to the order';
  end if;
  v_result := public.reconcile_ticket_email_acceptance(p_attempt_id, p_provider_email_id, p_recipient);
  insert into public.ticket_email_reconciliation_actions (attempt_id, provider_email_id, actor_id, result)
  values (p_attempt_id, p_provider_email_id, p_actor_id, v_result);
  return v_result;
end;
$$;

revoke all on function public.admin_reconcile_ticket_email_acceptance(uuid, uuid, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.admin_reconcile_ticket_email_acceptance(uuid, uuid, text, text, uuid)
  to service_role;
