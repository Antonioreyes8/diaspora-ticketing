create function public.record_capacity_refund_outcome(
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
  v_refund public.capacity_refunds%rowtype;
  v_status text;
begin
  if p_refund_id is null or p_expected_version is null or p_expected_version < 0
    or nullif(btrim(p_stripe_refund_id), '') is null
    or nullif(btrim(p_payment_intent_id), '') is null
    or p_amount is null or p_amount <= 0
    or nullif(btrim(p_currency), '') is null
    or p_stripe_status is null
    or p_stripe_status not in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled') then
    raise exception 'Invalid capacity refund outcome';
  end if;

  select order_id into v_order_id from public.capacity_refunds where id = p_refund_id;
  if not found then
    raise exception 'Capacity refund reservation not found';
  end if;

  select * into v_order from public.ticket_orders where id = v_order_id for update;
  select * into v_refund from public.capacity_refunds where id = p_refund_id for update;
  if v_refund.version <> p_expected_version then
    raise exception 'Refund outcome is stale; reconcile with Stripe again';
  end if;
  if v_order.checkout_attempt_id is null
    or v_order.stripe_payment_intent_id is distinct from p_payment_intent_id
    or v_refund.payment_intent_id is distinct from p_payment_intent_id
    or v_order.amount_total is distinct from p_amount
    or v_refund.amount is distinct from p_amount
    or v_order.currency is distinct from lower(btrim(p_currency))
    or v_refund.currency is distinct from lower(btrim(p_currency))
    or (v_refund.stripe_refund_id is not null and v_refund.stripe_refund_id <> p_stripe_refund_id)
    or exists (select 1 from public.tickets where order_id = v_order_id) then
    raise exception 'Stripe refund does not match the sold-out order';
  end if;
  if (v_refund.status = 'succeeded' and v_order.status <> 'refunded')
    or (v_refund.status <> 'succeeded' and v_order.status <> 'capacity_exceeded') then
    raise exception 'Order status does not match the capacity refund';
  end if;

  v_status := case when p_stripe_status = 'requires_action' then 'pending' else p_stripe_status end;
  if v_refund.status = v_status
    and v_refund.stripe_status = p_stripe_status
    and v_refund.stripe_refund_id = p_stripe_refund_id then
    return 'already_current';
  end if;

  update public.capacity_refunds
  set status = v_status, stripe_status = p_stripe_status,
    stripe_refund_id = p_stripe_refund_id, version = version + 1, updated_at = now()
  where id = p_refund_id;
  insert into public.capacity_refund_events (refund_id, status, stripe_status)
  values (p_refund_id, v_status, p_stripe_status);
  update public.ticket_orders
  set status = case when v_status = 'succeeded' then 'refunded' else 'capacity_exceeded' end,
    updated_at = now()
  where id = v_order_id;
  return 'updated';
end;
$$;

revoke all on function public.record_capacity_refund_outcome(uuid, bigint, text, text, bigint, text, text)
  from public, anon, authenticated;
grant execute on function public.record_capacity_refund_outcome(uuid, bigint, text, text, bigint, text, text)
  to service_role;
