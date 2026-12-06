begin;

lock table public.sold_out_notification_retries in access exclusive mode;

do $$
begin
  if exists (select 1 from public.sold_out_notification_retries where status = 'pending') then
    raise exception 'Resolve pending sold-out notice retries before removing the retry workflow';
  end if;
end;
$$;

alter table public.sold_out_notifications
  add column retry_history jsonb not null default '[]'::jsonb
    check (jsonb_typeof(retry_history) = 'array');

update public.sold_out_notifications as notification
set retry_history = (
  select jsonb_agg(to_jsonb(retry) order by retry.created_at, retry.id)
  from public.sold_out_notification_retries as retry
  where retry.order_id = notification.order_id
)
where exists (
  select 1 from public.sold_out_notification_retries as retry
  where retry.order_id = notification.order_id
);

drop function public.reserve_failed_sold_out_notification_retry(uuid, uuid, uuid);
drop function public.record_sold_out_notification_retry(uuid, uuid, text, text);
drop table public.sold_out_notification_retries;

commit;
