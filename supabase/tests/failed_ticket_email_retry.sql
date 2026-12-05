begin;

do $test$
declare
  v_event bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_checkout uuid;
  v_order uuid;
  v_initial uuid := gen_random_uuid();
  v_retry uuid := gen_random_uuid();
  v_actor uuid := gen_random_uuid();
  v_caught boolean;
begin
  if has_function_privilege('authenticated', 'public.reserve_failed_ticket_email_retry(uuid,uuid,uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.reserve_failed_ticket_email_retry(uuid,uuid,uuid)', 'execute') then
    raise exception 'Unexpected email retry permissions';
  end if;
  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (v_event, 2500, 5, 5);
  v_checkout := public.create_checkout_attempt(jsonb_build_array(jsonb_build_object('event_id', v_event, 'quantity', 1)));
  perform public.fulfill_checkout_attempt(v_checkout, 'cs_test_' || gen_random_uuid(), 'evt_test_retry',
    'pi_test_' || gen_random_uuid(), 'test@example.invalid', 'Test', 'Buyer', 2500, 'usd');
  select id into v_order from public.ticket_orders where checkout_attempt_id = v_checkout;
  perform public.reserve_ticket_email_attempt(v_initial, v_order, null);
  v_caught := false;
  begin
    perform public.reserve_failed_ticket_email_retry(v_retry, v_order, v_actor);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Pending email retry was accepted'; end if;
  perform public.record_ticket_email_attempt_result(v_initial, 'failed', null, 'provider_rejected');
  if public.reserve_failed_ticket_email_retry(v_retry, v_order, v_actor) <> 'created'
    or public.reserve_failed_ticket_email_retry(v_retry, v_order, v_actor) <> 'already_exists'
    or (select requested_by from public.ticket_email_attempts where id = v_retry) <> v_actor then
    raise exception 'Failed email retry was not reserved idempotently';
  end if;
  perform public.record_ticket_email_attempt_result(v_retry, 'unknown', null, 'provider_timeout');
  v_caught := false;
  begin
    perform public.reserve_failed_ticket_email_retry(gen_random_uuid(), v_order, v_actor);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Unknown email retry was accepted'; end if;
end;
$test$;

rollback;
