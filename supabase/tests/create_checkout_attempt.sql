begin;

do $test$
declare
  id1 bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  id2 bigint := id1 + 1;
  attempt uuid;
  caught boolean;
  before_count bigint;
begin
  if has_function_privilege('anon', 'public.create_checkout_attempt(jsonb)', 'execute')
    or has_function_privilege('authenticated', 'public.create_checkout_attempt(jsonb)', 'execute')
    or not has_function_privilege('service_role', 'public.create_checkout_attempt(jsonb)', 'execute') then
    raise exception 'Unexpected function permissions';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (id1, 2500, 5, 5), (id2, 3600, null, 5);

  attempt := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', id1, 'quantity', 5, 'price', 1),
    jsonb_build_object('event_id', id2, 'quantity', 5)
  ));

  if (select count(*) from public.checkout_attempt_items where checkout_attempt_id = attempt) <> 2
    or (select sum(quantity) from public.checkout_attempt_items where checkout_attempt_id = attempt) <> 10
    or (select unit_price_usd_cents from public.checkout_attempt_items where checkout_attempt_id = attempt and event_id = id1) <> 2500 then
    raise exception 'Checkout items or trusted price were incorrect';
  end if;

  update public.event_sales set price_usd_cents = 4000, max_tickets_per_order = 1 where event_id = id1;
  if (select unit_price_usd_cents from public.checkout_attempt_items where checkout_attempt_id = attempt and event_id = id1) <> 2500
    or (select order_limit_at_checkout from public.checkout_attempt_items where checkout_attempt_id = attempt and event_id = id1) <> 5 then
    raise exception 'Checkout sales details changed';
  end if;

  select count(*) into before_count from public.checkout_attempt_items where event_id in (id1, id2);
  caught := false;
  begin
    perform public.create_checkout_attempt(jsonb_build_array(jsonb_build_object('event_id', id1, 'quantity', 2)));
  exception when raise_exception then caught := true;
  end;
  if not caught or (select count(*) from public.checkout_attempt_items where event_id in (id1, id2)) <> before_count then
    raise exception 'Per-event limit failure was not atomic';
  end if;

  caught := false;
  begin
    perform public.create_checkout_attempt(jsonb_build_array(
      jsonb_build_object('event_id', id2, 'quantity', 1),
      jsonb_build_object('event_id', id2, 'quantity', 1)
    ));
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Duplicate event was accepted'; end if;

  insert into public.tickets (project_id, ticket_code, qr_token, status)
  values (id1, gen_random_uuid()::text, gen_random_uuid()::text, 'issued');
  update public.event_sales set capacity = 1 where event_id = id1;
  caught := false;
  begin
    perform public.create_checkout_attempt(jsonb_build_array(jsonb_build_object('event_id', id1, 'quantity', 1)));
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Sold-out event was accepted'; end if;
end;
$test$;

rollback;
