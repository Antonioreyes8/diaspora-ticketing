create table public.sold_out_notification_retries (
  id uuid primary key,
  order_id uuid not null references public.sold_out_notifications(order_id) on delete restrict,
  requested_by uuid not null,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'failed', 'unknown')),
  provider_email_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.sold_out_notification_retries enable row level security;
revoke all on public.sold_out_notification_retries from public, anon, authenticated, service_role;
grant select on public.sold_out_notification_retries to service_role;

create function public.reserve_failed_sold_out_notification_retry(p_order_id uuid, p_attempt_id uuid, p_requested_by uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_notice public.sold_out_notifications%rowtype;
  v_attempt public.sold_out_notification_retries%rowtype;
begin
  if p_order_id is null or p_attempt_id is null or p_requested_by is null then
    raise exception 'Invalid notification retry';
  end if;
  select * into v_notice from public.sold_out_notifications where order_id = p_order_id for update;
  if not found then raise exception 'Notification not found'; end if;
  select * into v_attempt from public.sold_out_notification_retries where id = p_attempt_id;
  if found then
    if v_attempt.order_id <> p_order_id or v_attempt.requested_by <> p_requested_by then
      raise exception 'Retry attempt does not match';
    end if;
    return 'already_exists';
  end if;
  if v_notice.status <> 'failed' then raise exception 'Notification is not eligible for retry'; end if;
  insert into public.sold_out_notification_retries (id, order_id, requested_by)
  values (p_attempt_id, p_order_id, p_requested_by);
  update public.sold_out_notifications set status = 'pending', updated_at = now() where order_id = p_order_id;
  return 'created';
end;
$$;

create function public.record_sold_out_notification_retry(p_order_id uuid, p_attempt_id uuid, p_status text, p_provider_email_id text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_notice public.sold_out_notifications%rowtype;
  v_attempt public.sold_out_notification_retries%rowtype;
begin
  if p_status is null or p_status not in ('accepted', 'failed', 'unknown')
    or (p_status = 'accepted' and (p_provider_email_id is null or btrim(p_provider_email_id) = ''))
    or (p_status <> 'accepted' and p_provider_email_id is not null) then
    raise exception 'Invalid notification result';
  end if;
  select * into v_notice from public.sold_out_notifications where order_id = p_order_id for update;
  if not found then raise exception 'Notification not found'; end if;
  select * into v_attempt from public.sold_out_notification_retries where id = p_attempt_id and order_id = p_order_id for update;
  if not found then raise exception 'Notification retry not found'; end if;
  if v_attempt.status = p_status and v_attempt.provider_email_id is not distinct from p_provider_email_id then
    return 'already_current';
  end if;
  if v_attempt.status <> 'pending' or v_notice.status <> 'pending' then
    raise exception 'Notification retry outcome is already recorded';
  end if;
  update public.sold_out_notification_retries
  set status = p_status, provider_email_id = p_provider_email_id, updated_at = now() where id = p_attempt_id;
  update public.sold_out_notifications set status = p_status, provider_email_id = p_provider_email_id, updated_at = now()
  where order_id = p_order_id;
  return 'updated';
end;
$$;

revoke all on function public.reserve_failed_sold_out_notification_retry(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.record_sold_out_notification_retry(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.reserve_failed_sold_out_notification_retry(uuid, uuid, uuid) to service_role;
grant execute on function public.record_sold_out_notification_retry(uuid, uuid, text, text) to service_role;
