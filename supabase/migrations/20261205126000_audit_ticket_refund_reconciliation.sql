create table public.ticket_refund_reconciliation_actions (
  id bigint generated always as identity primary key,
  refund_id uuid not null references public.ticket_refunds(id) on delete restrict,
  stripe_refund_id text not null,
  stripe_status text not null check (stripe_status in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled')),
  actor_id uuid not null,
  result text not null check (result in ('updated', 'already_current')),
  created_at timestamptz not null default now()
);
alter table public.ticket_refund_reconciliation_actions enable row level security;
revoke all on public.ticket_refund_reconciliation_actions from public, anon, authenticated, service_role;
grant select on public.ticket_refund_reconciliation_actions to service_role;

create function public.admin_reconcile_ticket_refund(
  p_order_id uuid, p_ticket_id uuid, p_refund_id uuid, p_expected_version bigint,
  p_stripe_refund_id text, p_payment_intent_id text, p_amount bigint, p_currency text,
  p_stripe_status text, p_actor_id uuid
) returns text language plpgsql security definer set search_path = '' as $$
declare v_result text;
begin
  if p_order_id is null or p_ticket_id is null or p_refund_id is null or p_actor_id is null
    or not exists (select 1 from public.ticket_refunds
      where id = p_refund_id and order_id = p_order_id and ticket_id = p_ticket_id) then
    raise exception 'Ticket refund does not belong to this order and ticket';
  end if;
  v_result := public.record_ticket_refund_outcome(
    p_refund_id, p_expected_version, p_stripe_refund_id, p_payment_intent_id, p_amount, p_currency, p_stripe_status
  );
  insert into public.ticket_refund_reconciliation_actions (refund_id, stripe_refund_id, stripe_status, actor_id, result)
  values (p_refund_id, p_stripe_refund_id, p_stripe_status, p_actor_id, v_result);
  return v_result;
end;
$$;
revoke all on function public.admin_reconcile_ticket_refund(uuid, uuid, uuid, bigint, text, text, bigint, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.admin_reconcile_ticket_refund(uuid, uuid, uuid, bigint, text, text, bigint, text, text, uuid)
  to service_role;
