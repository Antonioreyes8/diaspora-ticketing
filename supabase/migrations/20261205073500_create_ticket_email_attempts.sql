create table public.ticket_email_attempts (
  id uuid primary key,
  order_id uuid not null references public.ticket_orders(id) on delete restrict,
  requested_by uuid,
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'failed', 'unknown')),
  provider_email_id text unique
    check (provider_email_id is null or length(trim(provider_email_id)) > 0),
  error_code text
    check (error_code is null or error_code in (
      'event_unavailable', 'ticket_data_invalid', 'render_failed',
      'provider_rejected', 'provider_timeout', 'provider_error',
      'configuration_error', 'internal_error'
    )),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index ticket_email_attempts_order_id_idx on public.ticket_email_attempts (order_id);
create unique index ticket_email_one_initial_attempt
  on public.ticket_email_attempts (order_id) where requested_by is null;
create unique index ticket_email_one_unresolved_attempt
  on public.ticket_email_attempts (order_id) where status in ('pending', 'unknown');

create table public.ticket_email_attempt_events (
  id bigint generated always as identity primary key,
  attempt_id uuid not null references public.ticket_email_attempts(id) on delete restrict,
  status text not null check (status in ('pending', 'accepted', 'failed', 'unknown')),
  error_code text
    check (error_code is null or error_code in (
      'event_unavailable', 'ticket_data_invalid', 'render_failed',
      'provider_rejected', 'provider_timeout', 'provider_error',
      'configuration_error', 'internal_error'
    )),
  created_at timestamptz not null default now()
);

create index ticket_email_attempt_events_attempt_id_idx
  on public.ticket_email_attempt_events (attempt_id);

alter table public.ticket_email_attempts enable row level security;
alter table public.ticket_email_attempt_events enable row level security;
revoke all on public.ticket_email_attempts, public.ticket_email_attempt_events
  from public, anon, authenticated, service_role;
grant select on public.ticket_email_attempts, public.ticket_email_attempt_events to service_role;

create function public.reserve_ticket_email_attempt(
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
  v_existing public.ticket_email_attempts%rowtype;
begin
  if p_attempt_id is null or p_order_id is null then
    raise exception 'Invalid email attempt';
  end if;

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
    select 1 from public.ticket_email_attempts
    where order_id = p_order_id and status in ('pending', 'unknown')
  ) then
    raise exception 'An email outcome is unresolved';
  end if;
  if p_requested_by is null and (v_order.ticket_email_sent_at is not null or exists (
    select 1 from public.ticket_email_attempts where order_id = p_order_id
  )) then
    raise exception 'Initial ticket email was already attempted';
  end if;

  insert into public.ticket_email_attempts (id, order_id, requested_by)
  values (p_attempt_id, p_order_id, p_requested_by);
  insert into public.ticket_email_attempt_events (attempt_id, status)
  values (p_attempt_id, 'pending');
  update public.ticket_orders
  set ticket_email_status = 'pending', ticket_email_attempted_at = now(),
    ticket_email_error_code = null, updated_at = now()
  where id = p_order_id;
  return 'created';
end;
$$;

create function public.record_ticket_email_attempt_result(
  p_attempt_id uuid,
  p_status text,
  p_provider_email_id text,
  p_error_code text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order_id uuid;
  v_attempt public.ticket_email_attempts%rowtype;
begin
  if p_attempt_id is null or p_status is null or p_status not in ('accepted', 'failed', 'unknown')
    or (p_provider_email_id is not null and nullif(btrim(p_provider_email_id), '') is null)
    or (p_error_code is not null and p_error_code not in (
      'event_unavailable', 'ticket_data_invalid', 'render_failed',
      'provider_rejected', 'provider_timeout', 'provider_error',
      'configuration_error', 'internal_error'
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
    and v_attempt.error_code is not distinct from p_error_code then
    return 'already_current';
  end if;
  if v_attempt.status <> 'pending' then
    raise exception 'Email outcome cannot be changed by this function';
  end if;

  update public.ticket_email_attempts
  set status = p_status, provider_email_id = p_provider_email_id,
    error_code = p_error_code, updated_at = now()
  where id = p_attempt_id;
  insert into public.ticket_email_attempt_events (attempt_id, status, error_code)
  values (p_attempt_id, p_status, p_error_code);
  update public.ticket_orders
  set ticket_email_status = p_status, ticket_email_error_code = p_error_code,
    ticket_email_id = case when p_status = 'accepted' then p_provider_email_id else ticket_email_id end,
    ticket_email_sent_at = case when p_status = 'accepted' then now() else ticket_email_sent_at end,
    updated_at = now()
  where id = v_order_id;
  return 'updated';
end;
$$;

revoke all on function public.reserve_ticket_email_attempt(uuid, uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.record_ticket_email_attempt_result(uuid, text, text, text)
  from public, anon, authenticated;
grant execute on function public.reserve_ticket_email_attempt(uuid, uuid, uuid) to service_role;
grant execute on function public.record_ticket_email_attempt_result(uuid, text, text, text) to service_role;
