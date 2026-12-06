begin;

alter table public.ticket_orders
  add column sold_out_notification_status text
    check (sold_out_notification_status is null or sold_out_notification_status in ('pending', 'accepted', 'failed', 'unknown')),
  add column sold_out_notification_provider_email_id text unique,
  add column sold_out_notification_created_at timestamptz,
  add column sold_out_notification_updated_at timestamptz,
  add column sold_out_notification_retry_history jsonb not null default '[]'::jsonb
    check (jsonb_typeof(sold_out_notification_retry_history) = 'array');

update public.ticket_orders as orders
set sold_out_notification_status = notice.status,
    sold_out_notification_provider_email_id = notice.provider_email_id,
    sold_out_notification_created_at = notice.created_at,
    sold_out_notification_updated_at = notice.updated_at,
    sold_out_notification_retry_history = notice.retry_history
from public.sold_out_notifications as notice
where notice.order_id = orders.id;

create or replace function public.reserve_sold_out_notification(p_order_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare v_order public.ticket_orders%rowtype;
begin
  select * into v_order from public.ticket_orders where id = p_order_id for update;
  if not found or v_order.status not in ('capacity_exceeded', 'refunded') then
    raise exception 'Order is not eligible for sold-out notification';
  end if;
  if v_order.sold_out_notification_status is not null then return 'already_exists'; end if;
  update public.ticket_orders
  set sold_out_notification_status = 'pending', sold_out_notification_created_at = now(),
    sold_out_notification_updated_at = now()
  where id = p_order_id;
  return 'created';
end;
$$;

create or replace function public.record_sold_out_notification(p_order_id uuid, p_status text, p_provider_email_id text)
returns text language plpgsql security definer set search_path = '' as $$
declare v_order public.ticket_orders%rowtype;
begin
  if p_status not in ('accepted', 'failed', 'unknown') or p_status is null
    or (p_status = 'accepted' and (p_provider_email_id is null or btrim(p_provider_email_id) = ''))
    or (p_status <> 'accepted' and p_provider_email_id is not null) then
    raise exception 'Invalid notification result';
  end if;
  select * into v_order from public.ticket_orders where id = p_order_id for update;
  if not found or v_order.sold_out_notification_status is null then raise exception 'Notification not found'; end if;
  if v_order.sold_out_notification_status = p_status
    and v_order.sold_out_notification_provider_email_id is not distinct from p_provider_email_id then
    return 'already_current';
  end if;
  if v_order.sold_out_notification_status <> 'pending' then raise exception 'Notification outcome is already recorded'; end if;
  update public.ticket_orders
  set sold_out_notification_status = p_status, sold_out_notification_provider_email_id = p_provider_email_id,
    sold_out_notification_updated_at = now()
  where id = p_order_id;
  return 'updated';
end;
$$;

drop table public.sold_out_notifications;

commit;
