alter table public.ticket_refunds
  add column stripe_status text
    check (stripe_status is null or stripe_status in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled')),
  add column version bigint not null default 0 check (version >= 0);

alter table public.ticket_refund_events
  add column stripe_status text
    check (stripe_status is null or stripe_status in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled')),
  add column ticket_status_before_change text
    check (ticket_status_before_change is null or ticket_status_before_change in ('paid', 'issued', 'checked_in', 'refunded'));

-- A previously successful refund can become pending again after another refund
-- was started for the same ticket. New reservations are serialized by order.
drop index public.ticket_refunds_one_unresolved_per_ticket;
create index ticket_refunds_unresolved_ticket_idx
  on public.ticket_refunds (ticket_id)
  where status in ('reserved', 'pending', 'unknown');

create function public.record_ticket_refund_outcome(
  p_refund_id uuid,
  p_expected_version bigint,
  p_stripe_refund_id text,
  p_payment_intent_id text,
  p_amount bigint,
  p_currency text,
  p_stripe_status text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order_id uuid;
  v_order public.ticket_orders%rowtype;
  v_refund public.ticket_refunds%rowtype;
  v_ticket public.tickets%rowtype;
  v_event_id bigint;
  v_status text;
  v_previous_ticket_status text;
  v_restore_status text;
begin
  if p_refund_id is null or p_expected_version is null or p_expected_version < 0
    or nullif(btrim(p_stripe_refund_id), '') is null
    or nullif(btrim(p_payment_intent_id), '') is null
    or p_amount is null or p_amount <= 0
    or nullif(btrim(p_currency), '') is null
    or p_stripe_status is null
    or p_stripe_status not in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled') then
    raise exception 'Invalid refund outcome';
  end if;

  select order_id into v_order_id
  from public.ticket_refunds where id = p_refund_id;
  if not found then
    raise exception 'Refund request not found';
  end if;

  select * into v_order from public.ticket_orders where id = v_order_id for update;
  select * into v_refund from public.ticket_refunds where id = p_refund_id for update;
  if v_refund.version <> p_expected_version then
    raise exception 'Refund outcome is stale; reconcile with Stripe again';
  end if;
  if v_order.stripe_payment_intent_id is distinct from p_payment_intent_id
    or v_order.currency is distinct from lower(btrim(p_currency))
    or v_refund.amount is distinct from p_amount
    or (v_refund.stripe_refund_id is not null
      and v_refund.stripe_refund_id <> p_stripe_refund_id) then
    raise exception 'Stripe refund does not match the request';
  end if;

  v_status := case when p_stripe_status = 'requires_action' then 'pending' else p_stripe_status end;
  if v_refund.status = v_status
    and v_refund.stripe_status = p_stripe_status
    and v_refund.stripe_refund_id = p_stripe_refund_id then
    return 'already_current';
  end if;

  select project_id into v_event_id from public.tickets where id = v_refund.ticket_id;
  perform 1 from public.event_sales where event_id = v_event_id for update;
  select * into v_ticket from public.tickets where id = v_refund.ticket_id for update;
  if v_ticket.project_id is distinct from v_event_id
    or v_ticket.order_id is distinct from v_order_id then
    raise exception 'Ticket changed while recording the refund outcome';
  end if;

  if v_status = 'succeeded' and v_refund.status <> 'succeeded' then
    if v_ticket.status in ('paid', 'issued', 'checked_in') then
      v_previous_ticket_status := v_ticket.status;
      update public.tickets set status = 'refunded' where id = v_ticket.id;
    end if;
  elsif v_refund.status = 'succeeded' and v_status <> 'succeeded'
    and v_ticket.status = 'refunded' then
    select e.ticket_status_before_change into v_restore_status
    from public.ticket_refund_events as e
    join public.ticket_refunds as r on r.id = e.refund_id
    where r.ticket_id = v_ticket.id and e.status = 'succeeded'
      and e.ticket_status_before_change in ('paid', 'issued', 'checked_in')
    order by e.id desc
    limit 1;
    if not found then
      raise exception 'Cannot restore ticket without its previous status';
    end if;
    v_previous_ticket_status := v_ticket.status;
    update public.tickets set status = v_restore_status where id = v_ticket.id;
  end if;

  update public.ticket_refunds
  set status = v_status, stripe_status = p_stripe_status,
    stripe_refund_id = p_stripe_refund_id, version = version + 1, updated_at = now()
  where id = p_refund_id;
  insert into public.ticket_refund_events (
    refund_id, status, stripe_status, ticket_status_before_change
  ) values (
    p_refund_id, v_status, p_stripe_status, v_previous_ticket_status
  );
  return 'updated';
end;
$$;

revoke all on function public.record_ticket_refund_outcome(uuid, bigint, text, text, bigint, text, text)
  from public, anon, authenticated;
grant execute on function public.record_ticket_refund_outcome(uuid, bigint, text, text, bigint, text, text)
  to service_role;
