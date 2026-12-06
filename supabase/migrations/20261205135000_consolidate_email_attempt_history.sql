begin;

alter table public.ticket_email_attempts
  add column status_history jsonb not null default '[]'::jsonb
    check (jsonb_typeof(status_history) = 'array');

update public.ticket_email_attempts as attempt
set status_history = (
  select jsonb_agg(to_jsonb(event) order by event.id)
  from public.ticket_email_attempt_events as event
  where event.attempt_id = attempt.id
)
where exists (select 1 from public.ticket_email_attempt_events where attempt_id = attempt.id);

create or replace function public.reserve_ticket_email_attempt(p_attempt_id uuid, p_order_id uuid, p_requested_by uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_order public.ticket_orders%rowtype;
  v_existing public.ticket_email_attempts%rowtype;
begin
  if p_attempt_id is null or p_order_id is null then raise exception 'Invalid email attempt'; end if;
  select * into v_order from public.ticket_orders where id = p_order_id for update;
  if not found then raise exception 'Order not found'; end if;
  select * into v_existing from public.ticket_email_attempts where id = p_attempt_id;
  if found then
    if v_existing.order_id is distinct from p_order_id
      or v_existing.requested_by is distinct from p_requested_by then
      raise exception 'Email attempt ID was already used for different details';
    end if;
    return 'already_exists';
  end if;
  if v_order.status <> 'fulfilled' or v_order.checkout_attempt_id is null then
    raise exception 'Order is not eligible for ticket email';
  end if;
  if v_order.ticket_email_status = 'unknown' or exists (
    select 1 from public.ticket_email_attempts where order_id = p_order_id and status in ('pending', 'unknown')
  ) then raise exception 'An email outcome is unresolved'; end if;
  if p_requested_by is null and (v_order.ticket_email_sent_at is not null or exists (
    select 1 from public.ticket_email_attempts where order_id = p_order_id
  )) then raise exception 'Initial ticket email was already attempted'; end if;
  insert into public.ticket_email_attempts (id, order_id, requested_by, status_history)
  values (p_attempt_id, p_order_id, p_requested_by,
    jsonb_build_array(jsonb_build_object('status', 'pending', 'error_code', null, 'created_at', now())));
  update public.ticket_orders
  set ticket_email_status = 'pending', ticket_email_attempted_at = now(),
    ticket_email_error_code = null, updated_at = now()
  where id = p_order_id;
  return 'created';
end;
$$;

create or replace function public.record_ticket_email_attempt_result(
  p_attempt_id uuid, p_status text, p_provider_email_id text, p_error_code text
)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_order_id uuid;
  v_attempt public.ticket_email_attempts%rowtype;
begin
  if p_attempt_id is null or p_status is null or p_status not in ('accepted', 'failed', 'unknown')
    or (p_provider_email_id is not null and nullif(btrim(p_provider_email_id), '') is null)
    or (p_error_code is not null and p_error_code not in (
      'event_unavailable', 'ticket_data_invalid', 'render_failed',
      'provider_rejected', 'provider_timeout', 'provider_error', 'configuration_error', 'internal_error'
    ))
    or (p_status = 'accepted' and (p_provider_email_id is null or p_error_code is not null))
    or (p_status in ('failed', 'unknown') and p_error_code is null)
    or (p_status = 'failed' and p_provider_email_id is not null) then
    raise exception 'Invalid email attempt result';
  end if;
  select order_id into v_order_id from public.ticket_email_attempts where id = p_attempt_id;
  if not found then raise exception 'Email attempt not found'; end if;
  perform 1 from public.ticket_orders where id = v_order_id for update;
  select * into v_attempt from public.ticket_email_attempts where id = p_attempt_id for update;
  if v_attempt.status = p_status
    and v_attempt.provider_email_id is not distinct from p_provider_email_id
    and v_attempt.error_code is not distinct from p_error_code then return 'already_current'; end if;
  if v_attempt.status = 'accepted' and p_status in ('failed', 'unknown') then return 'already_accepted'; end if;
  if v_attempt.status <> 'pending' then raise exception 'Email outcome cannot be changed by this function'; end if;
  update public.ticket_email_attempts
  set status = p_status, provider_email_id = p_provider_email_id, error_code = p_error_code, updated_at = now(),
    status_history = status_history || jsonb_build_array(
      jsonb_build_object('status', p_status, 'error_code', p_error_code, 'created_at', now()))
  where id = p_attempt_id;
  update public.ticket_orders
  set ticket_email_status = p_status, ticket_email_error_code = p_error_code,
    ticket_email_id = case when p_status = 'accepted' then p_provider_email_id else ticket_email_id end,
    ticket_email_sent_at = case when p_status = 'accepted' then now() else ticket_email_sent_at end,
    updated_at = now()
  where id = v_order_id;
  return 'updated';
end;
$$;

create or replace function public.reconcile_ticket_email_acceptance(
  p_attempt_id uuid, p_provider_email_id text, p_recipient text
)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_order_id uuid;
  v_order public.ticket_orders%rowtype;
  v_attempt public.ticket_email_attempts%rowtype;
begin
  if p_attempt_id is null or nullif(btrim(p_provider_email_id), '') is null
    or nullif(btrim(p_recipient), '') is null then raise exception 'Invalid email reconciliation'; end if;
  select order_id into v_order_id from public.ticket_email_attempts where id = p_attempt_id;
  if not found then raise exception 'Email attempt not found'; end if;
  select * into v_order from public.ticket_orders where id = v_order_id for update;
  select * into v_attempt from public.ticket_email_attempts where id = p_attempt_id for update;
  if v_order.checkout_attempt_id is null
    or lower(btrim(v_order.user_email)) <> lower(btrim(p_recipient)) then
    raise exception 'Email recipient does not match the ticket order';
  end if;
  if v_attempt.status = 'accepted' and v_attempt.provider_email_id = p_provider_email_id then
    return 'already_current';
  end if;
  if v_attempt.status not in ('pending', 'unknown')
    or (v_attempt.provider_email_id is not null and v_attempt.provider_email_id <> p_provider_email_id) then
    raise exception 'Email acceptance conflicts with the recorded attempt';
  end if;
  update public.ticket_email_attempts
  set status = 'accepted', provider_email_id = p_provider_email_id, error_code = null, updated_at = now(),
    status_history = status_history || jsonb_build_array(
      jsonb_build_object('status', 'accepted', 'error_code', null, 'created_at', now()))
  where id = p_attempt_id;
  update public.ticket_orders
  set ticket_email_status = 'accepted', ticket_email_error_code = null,
    ticket_email_id = p_provider_email_id, ticket_email_sent_at = now(), updated_at = now()
  where id = v_order_id;
  return 'updated';
end;
$$;

drop table public.ticket_email_attempt_events;

commit;
