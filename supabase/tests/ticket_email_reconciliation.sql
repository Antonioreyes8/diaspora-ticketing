begin;

do $test$
declare
  v_event_id bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_checkout uuid;
  v_order_id uuid;
  v_pending uuid := gen_random_uuid();
  v_unknown uuid := gen_random_uuid();
  v_failed uuid := gen_random_uuid();
  v_actor uuid := gen_random_uuid();
  v_caught boolean;
begin
  if has_function_privilege('anon', 'public.reconcile_ticket_email_acceptance(uuid,text,text)', 'execute')
    or has_function_privilege('authenticated', 'public.reconcile_ticket_email_acceptance(uuid,text,text)', 'execute')
    or not has_function_privilege('service_role', 'public.reconcile_ticket_email_acceptance(uuid,text,text)', 'execute') then
    raise exception 'Unexpected email reconciliation permissions';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (v_event_id, 2500, 5, 5);
  v_checkout := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event_id, 'quantity', 1)
  ));
  perform public.fulfill_checkout_attempt(
    v_checkout, 'cs_test_' || gen_random_uuid(), 'evt_test_email_reconcile',
    'pi_test_' || gen_random_uuid(), 'test@example.invalid', 'Test', 'Buyer', 2500, 'usd'
  );
  select id into v_order_id from public.ticket_orders where checkout_attempt_id = v_checkout;

  perform public.reserve_ticket_email_attempt(v_pending, v_order_id, null);
  v_caught := false;
  begin
    perform public.reconcile_ticket_email_acceptance(v_pending, 'email_1', 'other@example.invalid');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Mismatched recipient was accepted'; end if;

  execute 'set local role service_role';
  if public.reconcile_ticket_email_acceptance(v_pending, 'email_1', 'test@example.invalid') <> 'updated' then
    raise exception 'Pending acceptance was not reconciled';
  end if;
  execute 'reset role';
  if public.record_ticket_email_attempt_result(v_pending, 'unknown', null, 'provider_timeout') <> 'already_accepted'
    or public.record_ticket_email_attempt_result(v_pending, 'accepted', 'email_1', null) <> 'already_current'
    or (select ticket_email_id from public.ticket_orders where id = v_order_id) <> 'email_1' then
    raise exception 'Reconciliation race was not handled';
  end if;

  perform public.reserve_ticket_email_attempt(v_unknown, v_order_id, v_actor);
  perform public.record_ticket_email_attempt_result(v_unknown, 'unknown', null, 'provider_timeout');
  if public.reconcile_ticket_email_acceptance(v_unknown, 'email_2', 'test@example.invalid') <> 'updated' then
    raise exception 'Unknown acceptance was not reconciled';
  end if;
  if public.reconcile_ticket_email_acceptance(v_unknown, 'email_2', 'test@example.invalid') <> 'already_current'
    or (select ticket_email_id from public.ticket_orders where id = v_order_id) <> 'email_2'
    or (select jsonb_array_length(status_history) from public.ticket_email_attempts where id = v_unknown) <> 3
    or (select status_history -> 2 ->> 'status' from public.ticket_email_attempts where id = v_unknown) <> 'accepted' then
    raise exception 'Unknown acceptance was not reconciled idempotently';
  end if;

  perform public.reserve_ticket_email_attempt(v_failed, v_order_id, v_actor);
  perform public.record_ticket_email_attempt_result(v_failed, 'failed', null, 'provider_rejected');
  perform public.reconcile_ticket_email_acceptance(v_unknown, 'email_2', 'test@example.invalid');
  if (select ticket_email_status from public.ticket_orders where id = v_order_id) <> 'failed' then
    raise exception 'Replaying an old acceptance changed the latest order status';
  end if;

  v_caught := false;
  begin
    perform public.reconcile_ticket_email_acceptance(v_failed, 'email_3', 'test@example.invalid');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Conflicting failed attempt was overwritten'; end if;

  v_caught := false;
  begin
    perform public.reconcile_ticket_email_acceptance(v_unknown, 'email_other', 'test@example.invalid');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Different provider ID was accepted'; end if;
end;
$test$;

rollback;
