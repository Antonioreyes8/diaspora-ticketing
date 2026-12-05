create function public.claim_capacity_refund(p_refund_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order_id uuid;
  v_order public.ticket_orders%rowtype;
  v_refund public.capacity_refunds%rowtype;
begin
  if p_refund_id is null then
    raise exception 'Capacity refund ID is required';
  end if;

  select order_id into v_order_id from public.capacity_refunds where id = p_refund_id;
  if not found then
    raise exception 'Capacity refund reservation not found';
  end if;
  select * into v_order from public.ticket_orders where id = v_order_id for update;
  select * into v_refund from public.capacity_refunds where id = p_refund_id for update;
  if v_order.checkout_attempt_id is null
    or v_order.stripe_payment_intent_id is distinct from v_refund.payment_intent_id
    or v_order.amount_total is distinct from v_refund.amount
    or v_order.currency is distinct from v_refund.currency
    or exists (select 1 from public.tickets where order_id = v_order_id) then
    raise exception 'Order does not match the capacity refund';
  end if;
  if v_refund.status <> 'reserved' then
    return 'already_started';
  end if;
  if v_order.status <> 'capacity_exceeded'
    or v_refund.stripe_refund_id is not null or v_refund.stripe_status is not null then
    raise exception 'Capacity refund cannot be started';
  end if;

  update public.capacity_refunds
  set status = 'unknown', version = version + 1, updated_at = now()
  where id = p_refund_id;
  insert into public.capacity_refund_events (refund_id, status)
  values (p_refund_id, 'unknown');
  return 'claimed';
end;
$$;

revoke all on function public.claim_capacity_refund(uuid) from public, anon, authenticated;
grant execute on function public.claim_capacity_refund(uuid) to service_role;
