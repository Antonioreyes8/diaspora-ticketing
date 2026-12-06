begin;

alter table public.checkout_attempts
  add column payment_mode text not null default 'test'
    check (payment_mode in ('test', 'live')),
  add constraint checkout_session_mode_matches check (
    stripe_checkout_session_id is null
    or (payment_mode = 'test' and stripe_checkout_session_id ~ '^cs_test_[A-Za-z0-9_-]+$')
    or (payment_mode = 'live' and stripe_checkout_session_id ~ '^cs_live_[A-Za-z0-9_-]+$')
  );

create function public.protect_checkout_payment_mode()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.payment_mode is distinct from old.payment_mode then
    raise exception 'Checkout payment mode cannot be changed';
  end if;
  return new;
end;
$$;

create trigger checkout_payment_mode_immutable
before update of payment_mode on public.checkout_attempts
for each row execute function public.protect_checkout_payment_mode();

create function public.create_checkout_attempt(p_items jsonb, p_mode text)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  item jsonb;
  sale public.event_sales%rowtype;
  v_event_id bigint;
  v_quantity integer;
  issued_count bigint;
  attempt_id uuid;
begin
  if p_mode not in ('test', 'live') or p_mode is null then
    raise exception 'Invalid checkout payment mode';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'Invalid checkout items';
  end if;
  if jsonb_array_length(p_items) < 1 or jsonb_array_length(p_items) > 5 then
    raise exception 'Checkout must contain between 1 and 5 events';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) as entry(value)
    where jsonb_typeof(entry.value) <> 'object'
      or coalesce(jsonb_typeof(entry.value->'event_id'), '') <> 'number'
      or coalesce(jsonb_typeof(entry.value->'quantity'), '') <> 'number'
      or coalesce(entry.value->>'event_id', '') !~ '^[1-9][0-9]*$'
      or coalesce(entry.value->>'quantity', '') !~ '^[1-9][0-9]*$'
  ) then
    raise exception 'Invalid checkout event or quantity';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) as entry(value)
    where (entry.value->>'event_id')::numeric > 9007199254740991
      or (entry.value->>'quantity')::numeric > 2147483647
  ) then
    raise exception 'Checkout event or quantity is out of range';
  end if;
  if (
    select count(*) <> count(distinct (entry.value->>'event_id')::bigint)
    from jsonb_array_elements(p_items) as entry(value)
  ) then
    raise exception 'Duplicate checkout event';
  end if;
  if (
    select sum((entry.value->>'quantity')::numeric) > 2147483647
    from jsonb_array_elements(p_items) as entry(value)
  ) then
    raise exception 'Checkout quantity is out of range';
  end if;

  insert into public.checkout_attempts (payment_mode) values (p_mode)
  returning id into attempt_id;
  for item in
    select entry.value from jsonb_array_elements(p_items) as entry(value)
    order by (entry.value->>'event_id')::bigint
  loop
    v_event_id := (item->>'event_id')::bigint;
    v_quantity := (item->>'quantity')::integer;
    select * into sale from public.event_sales as sales
    where sales.event_id = v_event_id for update;
    if not found then
      raise exception 'Ticket sales are not configured for an event';
    end if;

    if exists (
      select 1 from public.checkout_attempt_items as previous_item
      join public.checkout_attempts as previous_attempt
        on previous_attempt.id = previous_item.checkout_attempt_id
      where previous_item.event_id = v_event_id and previous_attempt.payment_mode <> p_mode
    ) then
      raise exception 'Event has checkout history in another payment mode';
    end if;
    if p_mode = 'live' and exists (
      select 1 from public.historical_ticket_orders as archive
      cross join lateral jsonb_array_elements(archive.tickets_data) as ticket(value)
      where ticket.value->>'project_id' = v_event_id::text
    ) then
      raise exception 'Event has historical tickets requiring inventory transfer';
    end if;
    if sale.capacity is not null then
      select count(*) into issued_count from public.tickets as ticket
      where ticket.project_id = v_event_id
        and ticket.status in ('paid', 'issued', 'checked_in');
      if issued_count + v_quantity > sale.capacity then
        raise exception 'Not enough tickets are available';
      end if;
    end if;
    insert into public.checkout_attempt_items (
      checkout_attempt_id, event_id, quantity, unit_price_usd_cents, order_limit_at_checkout
    ) values (
      attempt_id, v_event_id, v_quantity, sale.price_usd_cents, coalesce(sale.capacity, 2147483647)
    );
  end loop;
  return attempt_id;
end;
$$;

create or replace function public.create_checkout_attempt(p_items jsonb)
returns uuid language sql set search_path = ''
as $$ select public.create_checkout_attempt(p_items, 'test') $$;

create function public.create_ticket_checkout_start(p_request_id uuid, p_items jsonb, p_mode text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.checkout_attempts%rowtype;
  v_attempt uuid;
begin
  if p_request_id is null or p_items is null or p_mode is null or p_mode not in ('test', 'live') then
    raise exception 'Invalid checkout request';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_request_id::text, 0));
  select * into v_existing from public.checkout_attempts where checkout_request_id = p_request_id;
  if found then
    if v_existing.checkout_request_items is distinct from p_items
      or v_existing.payment_mode is distinct from p_mode then
      raise exception 'Checkout request was already used with different items or payment mode';
    end if;
    return v_existing.id;
  end if;
  v_attempt := public.create_checkout_attempt(p_items, p_mode);
  update public.checkout_attempts
  set checkout_request_id = p_request_id, checkout_request_items = p_items, checkout_request_created_at = now()
  where id = v_attempt;
  return v_attempt;
end;
$$;

create or replace function public.create_ticket_checkout_start(p_request_id uuid, p_items jsonb)
returns uuid language sql security definer set search_path = ''
as $$ select public.create_ticket_checkout_start(p_request_id, p_items, 'test') $$;

revoke all on function public.create_checkout_attempt(jsonb, text) from public, anon, authenticated;
grant execute on function public.create_checkout_attempt(jsonb, text) to service_role;
revoke all on function public.create_ticket_checkout_start(uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.create_ticket_checkout_start(uuid, jsonb, text) to service_role;

commit;
