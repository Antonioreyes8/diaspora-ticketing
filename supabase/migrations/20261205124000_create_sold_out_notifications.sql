create table public.sold_out_notifications (
  order_id uuid primary key references public.ticket_orders(id) on delete restrict,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'failed', 'unknown')),
  provider_email_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.sold_out_notifications enable row level security;
revoke all on public.sold_out_notifications from public, anon, authenticated, service_role;
grant select on public.sold_out_notifications to service_role;

create function public.reserve_sold_out_notification(p_order_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare v_order public.ticket_orders%rowtype;
begin
  select * into v_order from public.ticket_orders where id = p_order_id for update;
  if not found or v_order.status not in ('capacity_exceeded', 'refunded') then
    raise exception 'Order is not eligible for sold-out notification';
  end if;
  if exists (select 1 from public.sold_out_notifications where order_id = p_order_id) then
    return 'already_exists';
  end if;
  insert into public.sold_out_notifications (order_id) values (p_order_id);
  return 'created';
end;
$$;

create function public.record_sold_out_notification(p_order_id uuid, p_status text, p_provider_email_id text)
returns text language plpgsql security definer set search_path = '' as $$
declare v_notification public.sold_out_notifications%rowtype;
begin
  if p_status not in ('accepted', 'failed', 'unknown') or p_status is null
    or (p_status = 'accepted' and (p_provider_email_id is null or btrim(p_provider_email_id) = ''))
    or (p_status <> 'accepted' and p_provider_email_id is not null) then
    raise exception 'Invalid notification result';
  end if;
  select * into v_notification from public.sold_out_notifications where order_id = p_order_id for update;
  if not found then raise exception 'Notification not found'; end if;
  if v_notification.status = p_status and v_notification.provider_email_id is not distinct from p_provider_email_id then
    return 'already_current';
  end if;
  if v_notification.status <> 'pending' then raise exception 'Notification outcome is already recorded'; end if;
  update public.sold_out_notifications set status = p_status, provider_email_id = p_provider_email_id, updated_at = now()
  where order_id = p_order_id;
  return 'updated';
end;
$$;

revoke all on function public.reserve_sold_out_notification(uuid) from public, anon, authenticated;
revoke all on function public.record_sold_out_notification(uuid, text, text) from public, anon, authenticated;
grant execute on function public.reserve_sold_out_notification(uuid) to service_role;
grant execute on function public.record_sold_out_notification(uuid, text, text) to service_role;
