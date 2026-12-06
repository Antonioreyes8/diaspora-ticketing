begin;

create sequence public.ticket_refund_history_sequence;
revoke all on sequence public.ticket_refund_history_sequence from public, anon, authenticated, service_role;
select pg_catalog.setval(
  'public.ticket_refund_history_sequence',
  coalesce((select max(id) from public.ticket_refund_events), 1),
  exists (select 1 from public.ticket_refund_events)
);

alter table public.ticket_refunds
  add column status_history jsonb not null default '[]'::jsonb
    check (jsonb_typeof(status_history) = 'array');
update public.ticket_refunds as refund
set status_history = (
  select jsonb_agg(to_jsonb(event) order by event.id)
  from public.ticket_refund_events as event where event.refund_id = refund.id
)
where exists (select 1 from public.ticket_refund_events where refund_id = refund.id);

create or replace function public.reserve_ticket_refund(
  p_refund_id uuid, p_order_id uuid, p_ticket_id uuid, p_requested_by uuid, p_amount bigint
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_order public.ticket_orders%rowtype;
  v_ticket public.tickets%rowtype;
  v_existing public.ticket_refunds%rowtype;
  v_committed numeric;
begin
  if p_refund_id is null or p_order_id is null or p_ticket_id is null
    or p_requested_by is null or p_amount is null or p_amount <= 0 then
    raise exception 'Invalid refund request';
  end if;
  select * into v_order from public.ticket_orders where id = p_order_id for update;
  if not found then raise exception 'Order not found'; end if;
  select * into v_existing from public.ticket_refunds where id = p_refund_id;
  if found then
    if v_existing.order_id is distinct from p_order_id
      or v_existing.ticket_id is distinct from p_ticket_id
      or v_existing.requested_by is distinct from p_requested_by
      or v_existing.amount is distinct from p_amount then
      raise exception 'Refund request ID was already used for different details';
    end if;
    return v_existing.id;
  end if;
  if v_order.status <> 'fulfilled' or v_order.checkout_attempt_id is null
    or v_order.stripe_payment_intent_id is null or v_order.amount_total <= 0 then
    raise exception 'Order is not eligible for a ticket refund';
  end if;
  select * into v_ticket from public.tickets where id = p_ticket_id and order_id = p_order_id for update;
  if not found then raise exception 'Ticket does not belong to the order'; end if;
  if v_ticket.status not in ('paid', 'issued', 'checked_in', 'refunded') then
    raise exception 'Ticket is not eligible for a refund';
  end if;
  if exists (
    select 1 from public.ticket_refunds
    where ticket_id = p_ticket_id and status in ('reserved', 'pending', 'unknown')
  ) then raise exception 'Ticket already has an unresolved refund'; end if;
  select coalesce(sum(amount), 0) into v_committed from public.ticket_refunds
  where order_id = p_order_id and status in ('reserved', 'pending', 'unknown', 'succeeded');
  if p_amount::numeric > v_order.amount_total::numeric - v_committed then
    raise exception 'Refund exceeds the remaining order balance';
  end if;
  insert into public.ticket_refunds (
    id, order_id, ticket_id, requested_by, amount, ticket_status_at_request, status_history
  ) values (
    p_refund_id, p_order_id, p_ticket_id, p_requested_by, p_amount, v_ticket.status,
    jsonb_build_array(jsonb_build_object(
      'id', nextval('public.ticket_refund_history_sequence'), 'refund_id', p_refund_id,
      'status', 'reserved', 'stripe_status', null, 'ticket_status_before_change', null, 'created_at', now()))
  );
  return p_refund_id;
end;
$$;

create or replace function public.claim_ticket_refund(p_refund_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_order_id uuid;
  v_order public.ticket_orders%rowtype;
  v_refund public.ticket_refunds%rowtype;
begin
  select order_id into v_order_id from public.ticket_refunds where id = p_refund_id;
  if not found then raise exception 'Ticket refund reservation not found'; end if;
  select * into v_order from public.ticket_orders where id = v_order_id for update;
  select * into v_refund from public.ticket_refunds where id = p_refund_id for update;
  if v_refund.ticket_id is null then raise exception 'Ticket refund reservation not found'; end if;
  if v_refund.status <> 'reserved' then return 'already_started'; end if;
  if v_order.status <> 'fulfilled' or v_order.checkout_attempt_id is null
    or v_order.stripe_payment_intent_id is null or v_refund.stripe_refund_id is not null
    or v_refund.stripe_status is not null then
    raise exception 'Ticket refund cannot be started';
  end if;
  if exists (
    select 1 from public.ticket_refunds where order_id = v_order_id
      and id <> p_refund_id and status in ('unknown', 'pending')
  ) then raise exception 'Another refund outcome is unresolved'; end if;
  update public.ticket_refunds set status = 'unknown', version = version + 1, updated_at = now(),
    status_history = status_history || jsonb_build_array(jsonb_build_object(
      'id', nextval('public.ticket_refund_history_sequence'), 'refund_id', p_refund_id,
      'status', 'unknown', 'stripe_status', null, 'ticket_status_before_change', null, 'created_at', now()))
  where id = p_refund_id;
  return 'claimed';
end;
$$;

create or replace function public.record_ticket_refund_outcome(
  p_refund_id uuid, p_expected_version bigint, p_stripe_refund_id text, p_payment_intent_id text,
  p_amount bigint, p_currency text, p_stripe_status text
)
returns text language plpgsql security definer set search_path = '' as $$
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
    or p_amount is null or p_amount <= 0 or nullif(btrim(p_currency), '') is null
    or p_stripe_status is null
    or p_stripe_status not in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled') then
    raise exception 'Invalid refund outcome';
  end if;
  select order_id into v_order_id from public.ticket_refunds where id = p_refund_id;
  if not found then raise exception 'Refund request not found'; end if;
  select * into v_order from public.ticket_orders where id = v_order_id for update;
  select * into v_refund from public.ticket_refunds where id = p_refund_id for update;
  if v_refund.ticket_id is null then raise exception 'Refund request not found'; end if;
  if v_refund.version <> p_expected_version then
    raise exception 'Refund outcome is stale; reconcile with Stripe again';
  end if;
  if v_order.stripe_payment_intent_id is distinct from p_payment_intent_id
    or v_order.currency is distinct from lower(btrim(p_currency))
    or v_refund.amount is distinct from p_amount
    or (v_refund.stripe_refund_id is not null and v_refund.stripe_refund_id <> p_stripe_refund_id) then
    raise exception 'Stripe refund does not match the request';
  end if;
  v_status := case when p_stripe_status = 'requires_action' then 'pending' else p_stripe_status end;
  if v_refund.status = v_status
    and v_refund.stripe_status = p_stripe_status
    and v_refund.stripe_refund_id = p_stripe_refund_id then return 'already_current'; end if;
  select project_id into v_event_id from public.tickets where id = v_refund.ticket_id;
  perform 1 from public.event_sales where event_id = v_event_id for update;
  select * into v_ticket from public.tickets where id = v_refund.ticket_id for update;
  if v_ticket.project_id is distinct from v_event_id or v_ticket.order_id is distinct from v_order_id then
    raise exception 'Ticket changed while recording the refund outcome';
  end if;
  if v_status = 'succeeded' and v_refund.status <> 'succeeded' then
    if v_ticket.status in ('paid', 'issued', 'checked_in') then
      v_previous_ticket_status := v_ticket.status;
      update public.tickets set status = 'refunded' where id = v_ticket.id;
    end if;
  elsif v_refund.status = 'succeeded' and v_status <> 'succeeded' and v_ticket.status = 'refunded' then
    select event.value ->> 'ticket_status_before_change' into v_restore_status
    from public.ticket_refunds as refund
    cross join lateral jsonb_array_elements(refund.status_history) as event(value)
    where refund.ticket_id = v_ticket.id and event.value ->> 'status' = 'succeeded'
      and event.value ->> 'ticket_status_before_change' in ('paid', 'issued', 'checked_in')
    order by (event.value ->> 'id')::bigint desc limit 1;
    if not found then raise exception 'Cannot restore ticket without its previous status'; end if;
    v_previous_ticket_status := v_ticket.status;
    update public.tickets set status = v_restore_status where id = v_ticket.id;
  end if;
  update public.ticket_refunds
  set status = v_status, stripe_status = p_stripe_status,
    stripe_refund_id = p_stripe_refund_id, version = version + 1, updated_at = now(),
    status_history = status_history || jsonb_build_array(jsonb_build_object(
      'id', nextval('public.ticket_refund_history_sequence'), 'refund_id', p_refund_id,
      'status', v_status, 'stripe_status', p_stripe_status,
      'ticket_status_before_change', v_previous_ticket_status, 'created_at', now()))
  where id = p_refund_id;
  return 'updated';
end;
$$;

drop table public.ticket_refund_events;

commit;
