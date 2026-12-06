begin;
do $test$
declare
  v_event bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_checkout uuid;
  v_order uuid;
  v_caught boolean;
begin
  if has_function_privilege('authenticated', 'public.reserve_sold_out_notification(uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.reserve_sold_out_notification(uuid)', 'execute') then
    raise exception 'Unexpected notification permissions';
  end if;
  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (v_event, 2500, 2, 5);
  v_checkout := public.create_checkout_attempt(jsonb_build_array(jsonb_build_object('event_id', v_event, 'quantity', 2)));
  update public.event_sales set capacity = 1 where event_id = v_event;
  perform public.fulfill_checkout_attempt(v_checkout, 'cs_test_' || gen_random_uuid(), 'evt_test_notice',
    'pi_test_' || gen_random_uuid(), 'test@example.invalid', 'Test', 'Buyer', 5000, 'usd');
  select id into v_order from public.ticket_orders where checkout_attempt_id = v_checkout;
  if public.reserve_sold_out_notification(v_order) <> 'created'
    or public.reserve_sold_out_notification(v_order) <> 'already_exists' then
    raise exception 'Notification reservation is not idempotent';
  end if;
  perform public.record_sold_out_notification(v_order, 'unknown', null);
  v_caught := false;
  begin
    perform public.record_sold_out_notification(v_order, 'accepted', 'email_test');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Unknown notification outcome was overwritten'; end if;
  if public.reserve_sold_out_notification(v_order) <> 'already_exists' then
    raise exception 'Unknown notification outcome was eligible to resend';
  end if;
end;
$test$;
rollback;
