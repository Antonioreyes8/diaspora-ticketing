begin;

do $test$
declare
  v_event1 bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_event2 bigint := v_event1 + 1;
  v_fulfilled uuid;
  v_sold_out uuid;
  v_free uuid;
  v_order uuid;
  v_refund uuid;
  v_again uuid;
  v_outcome text;
  v_caught boolean;
begin
  if has_function_privilege('anon', 'public.reserve_capacity_refund(uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.reserve_capacity_refund(uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.reserve_capacity_refund(uuid)', 'execute')
    or has_table_privilege('service_role', 'public.capacity_refunds', 'insert')
    or not has_table_privilege('service_role', 'public.capacity_refunds', 'select') then
    raise exception 'Unexpected capacity refund permissions';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (v_event1, 2500, 1, 5), (v_event2, 3600, null, 5);
  v_fulfilled := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event1, 'quantity', 1)
  ));
  v_sold_out := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event1, 'quantity', 1),
    jsonb_build_object('event_id', v_event2, 'quantity', 1)
  ));
  v_free := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event1, 'quantity', 1)
  ));

  if public.fulfill_checkout_attempt(v_fulfilled, 'cs_test_' || v_fulfilled, 'evt_fulfilled',
    'pi_test_' || v_fulfilled, 'test@example.invalid', 'Test', 'Buyer', 2500, 'usd') <> 'fulfilled' then
    raise exception 'Could not set up fulfilled order';
  end if;
  if public.fulfill_checkout_attempt(v_sold_out, 'cs_test_' || v_sold_out, 'evt_sold_out',
    'pi_test_' || v_sold_out, 'test@example.invalid', 'Test', 'Buyer', 5000, 'usd') <> 'capacity_exceeded' then
    raise exception 'Could not set up sold-out order';
  end if;
  if public.fulfill_checkout_attempt(v_free, 'cs_test_' || v_free, 'evt_free',
    null, 'test@example.invalid', 'Test', 'Buyer', 0, 'usd') <> 'capacity_exceeded' then
    raise exception 'Could not set up free sold-out order';
  end if;

  select id into v_order from public.ticket_orders where checkout_attempt_id = v_sold_out;
  execute 'set local role service_role';
  select outcome, refund_id into v_outcome, v_refund from public.reserve_capacity_refund(v_order);
  execute 'reset role';
  if v_outcome <> 'reserved' or v_refund is null
    or not exists (
      select 1 from public.capacity_refunds
      where id = v_refund and order_id = v_order and amount = 5000
        and payment_intent_id = 'pi_test_' || v_sold_out and status = 'reserved'
    )
    or (select count(*) from public.capacity_refund_events where refund_id = v_refund) <> 1
    or exists (select 1 from public.tickets where order_id = v_order) then
    raise exception 'Sold-out order refund reservation was incorrect';
  end if;
  select outcome, refund_id into v_outcome, v_again from public.reserve_capacity_refund(v_order);
  if v_outcome <> 'already_reserved' or v_again <> v_refund
    or (select count(*) from public.capacity_refund_events where refund_id = v_refund) <> 1 then
    raise exception 'Retry created another refund reservation';
  end if;

  select id into v_order from public.ticket_orders where checkout_attempt_id = v_free;
  select outcome, refund_id into v_outcome, v_again from public.reserve_capacity_refund(v_order);
  if v_outcome <> 'no_payment_required' or v_again is not null
    or exists (select 1 from public.capacity_refunds where order_id = v_order) then
    raise exception 'Zero-total order created a refund';
  end if;

  select id into v_order from public.ticket_orders where checkout_attempt_id = v_fulfilled;
  v_caught := false;
  begin
    perform public.reserve_capacity_refund(v_order);
  exception when raise_exception then
    v_caught := true;
  end;
  if not v_caught then raise exception 'Fulfilled order accepted for capacity refund'; end if;
end;
$test$;

rollback;
