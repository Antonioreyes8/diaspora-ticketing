begin;

create or replace function public.reserve_failed_ticket_email_retry(
  p_attempt_id uuid, p_order_id uuid, p_requested_by uuid
)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_order public.ticket_orders%rowtype;
begin
  if p_attempt_id is null or p_order_id is null or p_requested_by is null then
    raise exception 'Invalid email resend';
  end if;
  select * into v_order from public.ticket_orders where id = p_order_id for update;
  if not found then raise exception 'Order not found'; end if;
  if exists (select 1 from public.ticket_email_attempts where id = p_attempt_id) then
    return public.reserve_ticket_email_attempt(p_attempt_id, p_order_id, p_requested_by);
  end if;
  if v_order.status <> 'fulfilled' or v_order.ticket_email_status not in ('accepted', 'failed')
    or not exists (
      select 1 from public.ticket_email_attempts
      where order_id = p_order_id and status = v_order.ticket_email_status
    ) then
    raise exception 'Order is not eligible for email resend';
  end if;
  if exists (
    select 1 from public.ticket_refunds
    where order_id = p_order_id and status in ('reserved', 'pending', 'unknown')
  ) then raise exception 'A refund outcome is unresolved'; end if;
  return public.reserve_ticket_email_attempt(p_attempt_id, p_order_id, p_requested_by);
end;
$$;

create or replace function public.reserve_new_ticket_refund(
  p_refund_id uuid, p_order_id uuid, p_ticket_id uuid, p_requested_by uuid, p_amount bigint
)
returns uuid language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.ticket_orders where id = p_order_id for update;
  if not found then raise exception 'Order not found'; end if;
  if exists (
    select 1 from public.ticket_email_attempts
    where order_id = p_order_id and status in ('pending', 'unknown')
  ) then raise exception 'An email outcome is unresolved'; end if;
  if not exists (select 1 from public.ticket_refunds where id = p_refund_id)
    and exists (select 1 from public.ticket_refunds where ticket_id = p_ticket_id) then
    raise exception 'Ticket already has a refund request';
  end if;
  return public.reserve_ticket_refund(p_refund_id, p_order_id, p_ticket_id, p_requested_by, p_amount);
end;
$$;

commit;
