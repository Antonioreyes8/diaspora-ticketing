begin;

set local role service_role;

do $test$
declare
  id1 bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  id2 bigint := id1 + 1;
  attempt1 uuid;
  attempt2 uuid;
  attempt3 uuid;
  session1 text := 'cs_test_' || gen_random_uuid();
  session2 text := 'cs_test_' || gen_random_uuid();
  session3 text := 'cs_test_' || gen_random_uuid();
  intent1 text := 'pi_test_' || gen_random_uuid();
  intent2 text := 'pi_test_' || gen_random_uuid();
  result text;
  caught boolean;
begin
  if has_function_privilege('anon', 'public.fulfill_checkout_attempt(uuid,text,text,text,text,text,text,bigint,text)', 'execute')
    or has_function_privilege('authenticated', 'public.fulfill_checkout_attempt(uuid,text,text,text,text,text,text,bigint,text)', 'execute')
    or not has_function_privilege('service_role', 'public.fulfill_checkout_attempt(uuid,text,text,text,text,text,text,bigint,text)', 'execute') then
    raise exception 'Unexpected fulfillment function permissions';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (id1, 2500, 2, 5), (id2, 3600, null, 5);

  attempt1 := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', id1, 'quantity', 2)
  ));
  attempt2 := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', id1, 'quantity', 1),
    jsonb_build_object('event_id', id2, 'quantity', 1)
  ));
  attempt3 := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', id2, 'quantity', 1)
  ));

  update public.event_sales
  set price_usd_cents = 4000, max_tickets_per_order = 1
  where event_id = id1;

  result := public.fulfill_checkout_attempt(
    attempt1, session1, 'evt_test_1', intent1,
    'test@example.invalid', 'Test', 'Buyer', 5000, 'usd'
  );
  if result <> 'fulfilled' then raise exception 'Paid order was not fulfilled'; end if;
  if (select count(*) from public.tickets where project_id = id1 and status = 'issued') <> 2
    or (select count(*) from public.tickets where project_id = id1 and first_name = 'Test' and last_name = 'Buyer') <> 2 then
    raise exception 'Incorrect issued tickets';
  end if;

  result := public.fulfill_checkout_attempt(
    attempt1, session1, 'evt_test_duplicate', intent1,
    'test@example.invalid', 'Test', 'Buyer', 5000, 'USD'
  );
  if result <> 'already_fulfilled'
    or (select count(*) from public.tickets where project_id = id1) <> 2 then
    raise exception 'Duplicate fulfillment issued tickets again';
  end if;

  caught := false;
  begin
    perform public.fulfill_checkout_attempt(
      attempt1, session1, 'evt_test_mismatch', intent1,
      'test@example.invalid', 'Test', 'Buyer', 4999, 'usd'
    );
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Changed payment amount was accepted'; end if;

  result := public.fulfill_checkout_attempt(
    attempt2, session2, 'evt_test_2', intent2,
    'test@example.invalid', 'Test', 'Buyer', 6100, 'usd'
  );
  if result <> 'capacity_exceeded'
    or exists (select 1 from public.tickets where project_id = id2) then
    raise exception 'A sold-out cart issued tickets';
  end if;
  result := public.fulfill_checkout_attempt(
    attempt2, session2, 'evt_test_2_retry', intent2,
    'test@example.invalid', 'Test', 'Buyer', 6100, 'usd'
  );
  if result <> 'capacity_exceeded' then raise exception 'Capacity outcome changed on retry'; end if;

  result := public.fulfill_checkout_attempt(
    attempt3, session3, 'evt_test_free', null,
    'test@example.invalid', 'Test', 'Buyer', 0, 'usd'
  );
  if result <> 'fulfilled'
    or (select count(*) from public.tickets where project_id = id2) <> 1 then
    raise exception 'Zero-total checkout was not fulfilled';
  end if;
end;
$test$;

rollback;
