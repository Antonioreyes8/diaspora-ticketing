create function public.fulfill_checkout_attempt(
  p_attempt_id uuid,
  p_checkout_session_id text,
  p_stripe_event_id text,
  p_payment_intent_id text,
  p_user_email text,
  p_first_name text,
  p_last_name text,
  p_amount_total bigint,
  p_currency text
)
returns text
language plpgsql
set search_path = ''
as $$
declare
  attempt public.checkout_attempts%rowtype;
  existing_order public.ticket_orders%rowtype;
  order_id uuid;
  item public.checkout_attempt_items%rowtype;
  v_event_id bigint;
  first_event_id bigint;
  item_count bigint;
  total_quantity numeric;
  expected_total numeric;
  order_items jsonb;
  event_capacity integer;
  issued_count bigint;
begin
  if p_attempt_id is null
    or nullif(btrim(p_checkout_session_id), '') is null
    or nullif(btrim(p_stripe_event_id), '') is null
    or nullif(btrim(p_user_email), '') is null
    or nullif(btrim(p_first_name), '') is null
    or nullif(btrim(p_last_name), '') is null
    or p_amount_total is null or p_amount_total < 0
    or lower(coalesce(btrim(p_currency), '')) <> 'usd'
    or (p_amount_total > 0 and nullif(btrim(p_payment_intent_id), '') is null)
    or (p_payment_intent_id is not null and btrim(p_payment_intent_id) = '') then
    raise exception 'Invalid paid checkout';
  end if;

  select * into attempt
  from public.checkout_attempts
  where id = p_attempt_id
  for update;
  if not found then
    raise exception 'Checkout attempt not found';
  end if;

  if attempt.stripe_checkout_session_id is not null
    and attempt.stripe_checkout_session_id <> p_checkout_session_id then
    raise exception 'Checkout session does not match the attempt';
  end if;

  perform 1
  from public.checkout_attempt_items as i
  where i.checkout_attempt_id = p_attempt_id
  order by i.event_id
  for update;

  select min(i.event_id), count(*), sum(i.quantity::numeric),
    sum(i.quantity::numeric * i.unit_price_usd_cents),
    jsonb_agg(jsonb_build_object(
      'p', i.event_id, 'q', i.quantity, 'c', i.unit_price_usd_cents
    ) order by i.event_id)
  into first_event_id, item_count, total_quantity, expected_total, order_items
  from public.checkout_attempt_items as i
  where i.checkout_attempt_id = p_attempt_id;

  if item_count < 1 or item_count > 5
    or total_quantity > 2147483647
    or p_amount_total > expected_total then
    raise exception 'Invalid checkout items or payment amount';
  end if;

  if attempt.stripe_checkout_session_id is null then
    update public.checkout_attempts
    set stripe_checkout_session_id = p_checkout_session_id
    where id = p_attempt_id;
  end if;

  select * into existing_order
  from public.ticket_orders
  where checkout_attempt_id = p_attempt_id
  for update;
  if found then
    if existing_order.checkout_session_id <> p_checkout_session_id
      or existing_order.stripe_payment_intent_id is distinct from p_payment_intent_id
      or existing_order.user_email <> lower(btrim(p_user_email))
      or existing_order.amount_total <> p_amount_total
      or existing_order.currency <> 'usd'
      or existing_order.quantity <> total_quantity
      or existing_order.ticket_order_items <> order_items then
      raise exception 'Checkout session metadata mismatch';
    end if;

    if existing_order.status = 'fulfilled' then
      return 'already_fulfilled';
    end if;
    if existing_order.status in ('refunded', 'capacity_exceeded') then
      return existing_order.status;
    end if;
    order_id := existing_order.id;
  else
    insert into public.ticket_orders (
      checkout_attempt_id, checkout_session_id, stripe_event_id,
      stripe_payment_intent_id, project_id, user_email, quantity,
      amount_total, currency, ticket_order_items
    ) values (
      p_attempt_id, p_checkout_session_id, p_stripe_event_id,
      p_payment_intent_id, first_event_id, lower(btrim(p_user_email)),
      total_quantity::integer, p_amount_total, 'usd', order_items
    ) returning id into order_id;
  end if;

  for v_event_id in
    select i.event_id
    from public.checkout_attempt_items as i
    where i.checkout_attempt_id = p_attempt_id
    order by i.event_id
  loop
    perform 1 from public.event_sales as sales
    where sales.event_id = v_event_id
    for update;
    if not found then
      raise exception 'Ticket sales configuration not found';
    end if;
  end loop;

  for item in
    select * from public.checkout_attempt_items
    where checkout_attempt_id = p_attempt_id
    order by event_id
  loop
    select capacity into event_capacity
    from public.event_sales
    where event_id = item.event_id;

    if event_capacity is not null then
      select count(*) into issued_count
      from public.tickets
      where project_id = item.event_id
        and status in ('paid', 'issued', 'checked_in');

      if issued_count + item.quantity > event_capacity then
        update public.ticket_orders
        set status = 'capacity_exceeded', updated_at = now()
        where id = order_id;
        return 'capacity_exceeded';
      end if;
    end if;
  end loop;

  with expanded as (
    select i.event_id, ticket_number
    from public.checkout_attempt_items as i
    cross join lateral generate_series(1, i.quantity) as ticket_number
    where i.checkout_attempt_id = p_attempt_id
  ), numbered as (
    select event_id,
      row_number() over (order by event_id, ticket_number)::integer as order_ticket_number
    from expanded
  )
  insert into public.tickets (
    project_id, qr_token, status, ticket_code, issued_at, user_email,
    order_id, order_ticket_number, first_name, last_name
  )
  select event_id, gen_random_uuid()::text, 'issued',
    'TKT-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)),
    now(), lower(btrim(p_user_email)), order_id, order_ticket_number,
    btrim(p_first_name), btrim(p_last_name)
  from numbered;

  update public.ticket_orders
  set status = 'fulfilled', updated_at = now()
  where id = order_id;

  return 'fulfilled';
end;
$$;

revoke all on function public.fulfill_checkout_attempt(uuid, text, text, text, text, text, text, bigint, text)
  from public, anon, authenticated;
grant execute on function public.fulfill_checkout_attempt(uuid, text, text, text, text, text, text, bigint, text)
  to service_role;
