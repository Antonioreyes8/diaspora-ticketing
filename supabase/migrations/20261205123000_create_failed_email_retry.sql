create function public.reserve_failed_ticket_email_retry(
  p_attempt_id uuid,
  p_order_id uuid,
  p_requested_by uuid
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.ticket_orders%rowtype;
begin
  if p_attempt_id is null or p_order_id is null or p_requested_by is null then
    raise exception 'Invalid email retry';
  end if;
  select * into v_order from public.ticket_orders where id = p_order_id for update;
  if not found then raise exception 'Order not found'; end if;
  if exists (select 1 from public.ticket_email_attempts where id = p_attempt_id) then
    return public.reserve_ticket_email_attempt(p_attempt_id, p_order_id, p_requested_by);
  end if;
  if v_order.status <> 'fulfilled' or v_order.ticket_email_status <> 'failed'
    or v_order.ticket_email_sent_at is not null
    or not exists (select 1 from public.ticket_email_attempts where order_id = p_order_id and status = 'failed') then
    raise exception 'Order is not eligible for email retry';
  end if;
  return public.reserve_ticket_email_attempt(p_attempt_id, p_order_id, p_requested_by);
end;
$$;

revoke all on function public.reserve_failed_ticket_email_retry(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.reserve_failed_ticket_email_retry(uuid, uuid, uuid)
  to service_role;
