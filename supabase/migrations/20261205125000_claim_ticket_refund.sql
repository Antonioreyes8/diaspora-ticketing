create function public.reserve_new_ticket_refund(
  p_refund_id uuid, p_order_id uuid, p_ticket_id uuid, p_requested_by uuid, p_amount bigint
)
returns uuid language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.ticket_orders where id = p_order_id for update;
  if not found then raise exception 'Order not found'; end if;
  if not exists (select 1 from public.ticket_refunds where id = p_refund_id)
    and exists (select 1 from public.ticket_refunds where ticket_id = p_ticket_id) then
    raise exception 'Ticket already has a refund request';
  end if;
  return public.reserve_ticket_refund(p_refund_id, p_order_id, p_ticket_id, p_requested_by, p_amount);
end;
$$;
revoke all on function public.reserve_new_ticket_refund(uuid, uuid, uuid, uuid, bigint)
  from public, anon, authenticated;
grant execute on function public.reserve_new_ticket_refund(uuid, uuid, uuid, uuid, bigint) to service_role;

create function public.claim_ticket_refund(p_refund_id uuid)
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
  update public.ticket_refunds set status = 'unknown', version = version + 1, updated_at = now()
  where id = p_refund_id;
  insert into public.ticket_refund_events (refund_id, status) values (p_refund_id, 'unknown');
  return 'claimed';
end;
$$;
revoke all on function public.claim_ticket_refund(uuid) from public, anon, authenticated;
grant execute on function public.claim_ticket_refund(uuid) to service_role;
