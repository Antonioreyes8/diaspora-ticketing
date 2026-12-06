begin;

do $test$
declare
  v_event_id bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_checkout uuid;
  v_order_id uuid;
  v_second_order_id uuid;
  v_initial uuid := gen_random_uuid();
  v_retry uuid := gen_random_uuid();
  v_unknown uuid := gen_random_uuid();
  v_actor uuid := gen_random_uuid();
  v_result text;
  v_caught boolean;
begin
  if has_function_privilege('anon', 'public.reserve_ticket_email_attempt(uuid,uuid,uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.record_ticket_email_attempt_result(uuid,text,text,text)', 'execute')
    or not has_function_privilege('service_role', 'public.reserve_ticket_email_attempt(uuid,uuid,uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.record_ticket_email_attempt_result(uuid,text,text,text)', 'execute')
    or has_table_privilege('service_role', 'public.ticket_email_attempts', 'insert') then
    raise exception 'Unexpected email attempt permissions';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (v_event_id, 2500, 5, 5);
  v_checkout := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event_id, 'quantity', 1)
  ));
  perform public.fulfill_checkout_attempt(
    v_checkout, 'cs_test_' || gen_random_uuid(), 'evt_test_email',
    'pi_test_' || gen_random_uuid(), 'test@example.invalid', 'Test', 'Buyer', 2500, 'usd'
  );
  select id into v_order_id from public.ticket_orders where checkout_attempt_id = v_checkout;

  execute 'set local role service_role';
  v_result := public.reserve_ticket_email_attempt(v_initial, v_order_id, null);
  execute 'reset role';
  if v_result <> 'created' or
    public.reserve_ticket_email_attempt(v_initial, v_order_id, null) <> 'already_exists'
    or (select jsonb_array_length(status_history) from public.ticket_email_attempts where id = v_initial) <> 1 then
    raise exception 'Initial email reservation was not idempotent';
  end if;

  v_caught := false;
  begin
    perform public.reserve_ticket_email_attempt(v_retry, v_order_id, v_actor);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Concurrent email attempt was accepted'; end if;

  v_caught := false;
  begin
    perform public.record_ticket_email_attempt_result(v_initial, 'failed', null, 'raw provider error!');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Unsanitized email error was accepted'; end if;

  v_caught := false;
  begin
    perform public.record_ticket_email_attempt_result(v_initial, 'failed', null, 'arbitrarysecret');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Unrecognized email error category was accepted'; end if;

  perform public.record_ticket_email_attempt_result(v_initial, 'failed', null, 'provider_rejected');
  if (select ticket_email_status from public.ticket_orders where id = v_order_id) <> 'failed'
    or (select ticket_email_error_code from public.ticket_orders where id = v_order_id) <> 'provider_rejected'
    or (select status_history -> 1 ->> 'error_code' from public.ticket_email_attempts where id = v_initial) <> 'provider_rejected'
    or public.record_ticket_email_attempt_result(v_initial, 'failed', null, 'provider_rejected') <> 'already_current' then
    raise exception 'Failed email result was not recorded idempotently';
  end if;

  v_caught := false;
  begin
    perform public.reserve_ticket_email_attempt(gen_random_uuid(), v_order_id, null);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Automatic email retry was accepted'; end if;

  perform public.reserve_ticket_email_attempt(v_retry, v_order_id, v_actor);
  perform public.record_ticket_email_attempt_result(v_retry, 'accepted', 'email_test_1', null);
  if (select ticket_email_status from public.ticket_orders where id = v_order_id) <> 'accepted'
    or (select ticket_email_id from public.ticket_orders where id = v_order_id) <> 'email_test_1'
    or (select requested_by from public.ticket_email_attempts where id = v_retry) <> v_actor then
    raise exception 'Admin retry acceptance was not recorded';
  end if;

  perform public.reserve_ticket_email_attempt(v_unknown, v_order_id, v_actor);
  perform public.record_ticket_email_attempt_result(v_unknown, 'unknown', null, 'provider_timeout');
  if (select ticket_email_status from public.ticket_orders where id = v_order_id) <> 'unknown'
    or (select ticket_email_id from public.ticket_orders where id = v_order_id) <> 'email_test_1' then
    raise exception 'Unknown outcome did not preserve the last accepted email';
  end if;

  v_caught := false;
  begin
    perform public.reserve_ticket_email_attempt(gen_random_uuid(), v_order_id, v_actor);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Retry after unknown outcome was accepted'; end if;

  v_caught := false;
  begin
    perform public.record_ticket_email_attempt_result(v_unknown, 'failed', null, 'provider_rejected');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Unknown outcome was changed without verified reconciliation'; end if;

  v_checkout := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event_id, 'quantity', 1)
  ));
  perform public.fulfill_checkout_attempt(
    v_checkout, 'cs_test_' || gen_random_uuid(), 'evt_test_email_manual_first',
    'pi_test_' || gen_random_uuid(), 'test@example.invalid', 'Test', 'Buyer', 2500, 'usd'
  );
  select id into v_second_order_id from public.ticket_orders where checkout_attempt_id = v_checkout;
  v_retry := gen_random_uuid();
  perform public.reserve_ticket_email_attempt(v_retry, v_second_order_id, v_actor);
  perform public.record_ticket_email_attempt_result(v_retry, 'accepted', 'email_test_2', null);
  v_caught := false;
  begin
    perform public.reserve_ticket_email_attempt(gen_random_uuid(), v_second_order_id, null);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Automatic initial send after a manual attempt was accepted'; end if;
end;
$test$;

rollback;
