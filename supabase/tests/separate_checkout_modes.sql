begin;

do $test$
declare
  event_test bigint := 8100000000000000 + floor(random() * 1000000000)::bigint;
  event_live bigint := event_test + 1;
  event_archive bigint := event_test + 2;
  test_request uuid := gen_random_uuid();
  live_attempt uuid;
  caught boolean;
begin
  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (event_test, 1000, 20, 1), (event_live, 1000, 20, 1), (event_archive, 1000, 20, 1);
  insert into public.historical_ticket_orders (source_order_id, created_at, order_data, tickets_data)
  values (gen_random_uuid(), now(), '{}'::jsonb, jsonb_build_array(jsonb_build_object('project_id', event_archive)));

  perform public.create_ticket_checkout_start(test_request,
    jsonb_build_array(jsonb_build_object('event_id', event_test, 'quantity', 2)), 'test');
  live_attempt := public.create_ticket_checkout_start(gen_random_uuid(),
    jsonb_build_array(jsonb_build_object('event_id', event_live, 'quantity', 2)), 'live');
  if (select payment_mode from public.checkout_attempts where id = live_attempt) <> 'live' then
    raise exception 'Live attempt has incorrect mode';
  end if;

  caught := false;
  begin
    perform public.create_ticket_checkout_start(gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('event_id', event_test, 'quantity', 1)), 'live');
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Live checkout accepted test event'; end if;

  caught := false;
  begin
    perform public.create_ticket_checkout_start(gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('event_id', event_live, 'quantity', 1)), 'test');
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Test checkout accepted live event'; end if;

  caught := false;
  begin
    perform public.create_ticket_checkout_start(gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('event_id', event_archive, 'quantity', 1)), 'live');
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Live checkout accepted an event with historical tickets'; end if;

  caught := false;
  begin
    perform public.create_ticket_checkout_start(test_request,
      jsonb_build_array(jsonb_build_object('event_id', event_test, 'quantity', 2)), 'live');
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Checkout request was reused across payment modes'; end if;

  caught := false;
  begin
    update public.checkout_attempts set payment_mode = 'test' where id = live_attempt;
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Checkout payment mode was changed'; end if;

  caught := false;
  begin
    update public.checkout_attempts set stripe_checkout_session_id = 'cs_test_wrong' where id = live_attempt;
  exception when check_violation then caught := true;
  end;
  if not caught then raise exception 'Live attempt accepted a test session'; end if;

  if public.fulfill_checkout_attempt(live_attempt, 'cs_live_order', 'evt_live_order',
    'pi_live_order', 'buyer@example.invalid', 'Live', 'Buyer', 2000, 'usd') <> 'fulfilled' then
    raise exception 'Live checkout was not fulfilled';
  end if;
  if (select count(*) from public.tickets where project_id = event_live and status = 'issued') <> 2 then
    raise exception 'Live ticket inventory was not created';
  end if;
end;
$test$;

rollback;
