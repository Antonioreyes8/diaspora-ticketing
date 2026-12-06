begin;

alter table public.ticket_refunds
  alter column ticket_id drop not null,
  alter column requested_by drop not null,
  alter column ticket_status_at_request drop not null,
  add column kind text not null default 'ticket' check (kind in ('ticket', 'capacity')),
  add column payment_intent_id text,
  add column currency text,
  add constraint refund_kind_fields check (
    (kind = 'ticket' and ticket_id is not null and requested_by is not null
      and ticket_status_at_request is not null and payment_intent_id is null and currency is null)
    or (kind = 'capacity' and ticket_id is null and requested_by is null
      and ticket_status_at_request is null and nullif(btrim(payment_intent_id), '') is not null
      and currency is not distinct from 'usd')
  );
create unique index one_capacity_refund_per_order on public.ticket_refunds(order_id) where kind = 'capacity';

insert into public.ticket_refunds (
  id, order_id, amount, status, stripe_refund_id, stripe_status, version, created_at, updated_at,
  status_history, reconciliation_history, kind, payment_intent_id, currency
)
select id, order_id, amount, status, stripe_refund_id, stripe_status, version, created_at, updated_at,
  status_history, reconciliation_history, 'capacity', payment_intent_id, currency
from public.capacity_refunds;

create or replace function public.reserve_capacity_refund(p_order_id uuid)
returns table (outcome text, refund_id uuid)
language plpgsql security definer set search_path = '' as $$
declare v_order public.ticket_orders%rowtype; v_refund public.ticket_refunds%rowtype;
begin
  if p_order_id is null then raise exception 'Order ID is required'; end if;
  select * into v_order from public.ticket_orders where id = p_order_id for update;
  if not found then raise exception 'Order not found'; end if;
  select * into v_refund from public.ticket_refunds where order_id = p_order_id and kind = 'capacity';
  if found then
    if v_order.stripe_payment_intent_id is distinct from v_refund.payment_intent_id
      or v_order.amount_total is distinct from v_refund.amount
      or v_order.currency is distinct from v_refund.currency then
      raise exception 'Order no longer matches the refund reservation';
    end if;
    return query select 'already_reserved'::text, v_refund.id;
    return;
  end if;
  if v_order.status <> 'capacity_exceeded' or v_order.checkout_attempt_id is null or v_order.currency <> 'usd' then
    raise exception 'Order is not eligible for a capacity refund';
  end if;
  if v_order.amount_total = 0 then
    if v_order.stripe_payment_intent_id is not null then raise exception 'Zero-total order has a payment intent'; end if;
    return query select 'no_payment_required'::text, null::uuid;
    return;
  end if;
  if nullif(btrim(v_order.stripe_payment_intent_id), '') is null then raise exception 'Paid order has no payment intent'; end if;
  insert into public.ticket_refunds (id, order_id, kind, payment_intent_id, amount, currency, status_history)
  values (gen_random_uuid(), v_order.id, 'capacity', v_order.stripe_payment_intent_id, v_order.amount_total, v_order.currency,
    jsonb_build_array(jsonb_build_object('status', 'reserved', 'stripe_status', null, 'created_at', now())))
  returning * into v_refund;
  return query select 'reserved'::text, v_refund.id;
end;
$$;

create or replace function public.claim_capacity_refund(p_refund_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare v_order_id uuid; v_order public.ticket_orders%rowtype; v_refund public.ticket_refunds%rowtype;
begin
  if p_refund_id is null then raise exception 'Capacity refund ID is required'; end if;
  select order_id into v_order_id from public.ticket_refunds where id = p_refund_id and kind = 'capacity';
  if not found then raise exception 'Capacity refund reservation not found'; end if;
  select * into v_order from public.ticket_orders where id = v_order_id for update;
  select * into v_refund from public.ticket_refunds where id = p_refund_id and kind = 'capacity' for update;
  if v_order.checkout_attempt_id is null
    or v_order.stripe_payment_intent_id is distinct from v_refund.payment_intent_id
    or v_order.amount_total is distinct from v_refund.amount or v_order.currency is distinct from v_refund.currency
    or exists (select 1 from public.tickets where order_id = v_order_id) then
    raise exception 'Order does not match the capacity refund';
  end if;
  if v_refund.status <> 'reserved' then return 'already_started'; end if;
  if v_order.status <> 'capacity_exceeded' or v_refund.stripe_refund_id is not null or v_refund.stripe_status is not null then
    raise exception 'Capacity refund cannot be started';
  end if;
  update public.ticket_refunds
  set status = 'unknown', version = version + 1, updated_at = now(),
    status_history = status_history || jsonb_build_array(
      jsonb_build_object('status', 'unknown', 'stripe_status', null, 'created_at', now()))
  where id = p_refund_id;
  return 'claimed';
end;
$$;

create or replace function public.record_capacity_refund_outcome(
  p_refund_id uuid, p_expected_version bigint, p_stripe_refund_id text,
  p_payment_intent_id text, p_amount bigint, p_currency text, p_stripe_status text
)
returns text language plpgsql security definer set search_path = '' as $$
declare v_order_id uuid; v_order public.ticket_orders%rowtype; v_refund public.ticket_refunds%rowtype; v_status text;
begin
  if p_refund_id is null or p_expected_version is null or p_expected_version < 0
    or nullif(btrim(p_stripe_refund_id), '') is null or nullif(btrim(p_payment_intent_id), '') is null
    or p_amount is null or p_amount <= 0 or nullif(btrim(p_currency), '') is null
    or p_stripe_status is null or p_stripe_status not in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled') then
    raise exception 'Invalid capacity refund outcome';
  end if;
  select order_id into v_order_id from public.ticket_refunds where id = p_refund_id and kind = 'capacity';
  if not found then raise exception 'Capacity refund reservation not found'; end if;
  select * into v_order from public.ticket_orders where id = v_order_id for update;
  select * into v_refund from public.ticket_refunds where id = p_refund_id and kind = 'capacity' for update;
  if v_refund.version <> p_expected_version then raise exception 'Refund outcome is stale; reconcile with Stripe again'; end if;
  if v_order.checkout_attempt_id is null
    or v_order.stripe_payment_intent_id is distinct from p_payment_intent_id
    or v_refund.payment_intent_id is distinct from p_payment_intent_id
    or v_order.amount_total is distinct from p_amount or v_refund.amount is distinct from p_amount
    or v_order.currency is distinct from lower(btrim(p_currency)) or v_refund.currency is distinct from lower(btrim(p_currency))
    or (v_refund.stripe_refund_id is not null and v_refund.stripe_refund_id <> p_stripe_refund_id)
    or exists (select 1 from public.tickets where order_id = v_order_id) then
    raise exception 'Stripe refund does not match the sold-out order';
  end if;
  if (v_refund.status = 'succeeded' and v_order.status <> 'refunded')
    or (v_refund.status <> 'succeeded' and v_order.status <> 'capacity_exceeded') then
    raise exception 'Order status does not match the capacity refund';
  end if;
  v_status := case when p_stripe_status = 'requires_action' then 'pending' else p_stripe_status end;
  if v_refund.status = v_status and v_refund.stripe_status = p_stripe_status
    and v_refund.stripe_refund_id = p_stripe_refund_id then return 'already_current'; end if;
  update public.ticket_refunds set status = v_status, stripe_status = p_stripe_status,
    stripe_refund_id = p_stripe_refund_id, version = version + 1, updated_at = now(),
    status_history = status_history || jsonb_build_array(
      jsonb_build_object('status', v_status, 'stripe_status', p_stripe_status, 'created_at', now()))
  where id = p_refund_id;
  update public.ticket_orders set status = case when v_status = 'succeeded' then 'refunded' else 'capacity_exceeded' end,
    updated_at = now() where id = v_order_id;
  return 'updated';
end;
$$;

create or replace function public.admin_reconcile_capacity_refund(
  p_order_id uuid, p_refund_id uuid, p_expected_version bigint, p_stripe_refund_id text,
  p_payment_intent_id text, p_amount bigint, p_currency text, p_stripe_status text, p_actor_id uuid
)
returns text language plpgsql security definer set search_path = '' as $$
declare v_result text;
begin
  if p_order_id is null or p_refund_id is null or p_actor_id is null then raise exception 'Invalid admin capacity refund reconciliation'; end if;
  if not exists (select 1 from public.ticket_refunds where id = p_refund_id and order_id = p_order_id and kind = 'capacity') then
    raise exception 'Capacity refund does not belong to the order';
  end if;
  v_result := public.record_capacity_refund_outcome(
    p_refund_id, p_expected_version, p_stripe_refund_id, p_payment_intent_id, p_amount, p_currency, p_stripe_status
  );
  update public.ticket_refunds set reconciliation_history = reconciliation_history || jsonb_build_array(jsonb_build_object(
    'refund_id', p_refund_id, 'stripe_refund_id', p_stripe_refund_id,
    'stripe_status', p_stripe_status, 'actor_id', p_actor_id, 'result', v_result, 'created_at', now()))
  where id = p_refund_id;
  return v_result;
end;
$$;

drop table public.capacity_refunds;

commit;
