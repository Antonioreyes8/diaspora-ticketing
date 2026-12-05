create function public.create_checkout_attempt(p_items jsonb)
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
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'Invalid checkout items';
  end if;

  if jsonb_array_length(p_items) < 1 or jsonb_array_length(p_items) > 5 then
    raise exception 'Checkout must contain between 1 and 5 events';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_items) as entry(value)
    where jsonb_typeof(entry.value) <> 'object'
      or coalesce(jsonb_typeof(entry.value->'event_id'), '') <> 'number'
      or coalesce(jsonb_typeof(entry.value->'quantity'), '') <> 'number'
      or coalesce(entry.value->>'event_id', '') !~ '^[1-9][0-9]*$'
      or coalesce(entry.value->>'quantity', '') !~ '^[1-9][0-9]*$'
  ) then
    raise exception 'Invalid checkout event or quantity';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_items) as entry(value)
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

  insert into public.checkout_attempts default values
  returning id into attempt_id;

  for item in
    select entry.value
    from jsonb_array_elements(p_items) as entry(value)
    order by (entry.value->>'event_id')::bigint
  loop
    v_event_id := (item->>'event_id')::bigint;
    v_quantity := (item->>'quantity')::integer;

    select * into sale
    from public.event_sales as sales
    where sales.event_id = v_event_id
    for update;
    if not found then
      raise exception 'Ticket sales are not configured for an event';
    end if;

    if v_quantity > sale.max_tickets_per_order then
      raise exception 'Ticket quantity exceeds the event purchase limit';
    end if;

    if sale.capacity is not null then
      select count(*) into issued_count
      from public.tickets as ticket
      where ticket.project_id = v_event_id
        and ticket.status in ('paid', 'issued', 'checked_in');

      if issued_count + v_quantity > sale.capacity then
        raise exception 'Not enough tickets are available';
      end if;
    end if;

    insert into public.checkout_attempt_items (
      checkout_attempt_id, event_id, quantity,
      unit_price_usd_cents, order_limit_at_checkout
    ) values (
      attempt_id, v_event_id, v_quantity,
      sale.price_usd_cents, sale.max_tickets_per_order
    );
  end loop;

  return attempt_id;
end;
$$;

revoke all on function public.create_checkout_attempt(jsonb) from public, anon, authenticated;
grant execute on function public.create_checkout_attempt(jsonb) to service_role;
