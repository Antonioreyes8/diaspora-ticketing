begin;

do $test$
declare
  v_event_id bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_checkout uuid;
  v_order_id uuid;
  v_attempt uuid := gen_random_uuid();
  v_actor uuid := gen_random_uuid();
  v_caught boolean;
begin
  if has_function_privilege('anon', 'public.admin_reconcile_ticket_email_acceptance(uuid,uuid,text,text,uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.admin_reconcile_ticket_email_acceptance(uuid,uuid,text,text,uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.admin_reconcile_ticket_email_acceptance(uuid,uuid,text,text,uuid)', 'execute')
    or has_table_privilege('service_role', 'public.ticket_email_attempts', 'update') then
    raise exception 'Unexpected reconciliation audit permissions';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (v_event_id, 2500, 5, 5);
  v_checkout := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event_id, 'quantity', 1)
  ));
  perform public.fulfill_checkout_attempt(
    v_checkout, 'cs_test_' || gen_random_uuid(), 'evt_test_email_audit',
    'pi_test_' || gen_random_uuid(), 'test@example.invalid', 'Test', 'Buyer', 2500, 'usd'
  );
  select id into v_order_id from public.ticket_orders where checkout_attempt_id = v_checkout;
  perform public.reserve_ticket_email_attempt(v_attempt, v_order_id, null);
  perform public.record_ticket_email_attempt_result(v_attempt, 'unknown', null, 'provider_timeout');

  v_caught := false;
  begin
    perform public.admin_reconcile_ticket_email_acceptance(
      gen_random_uuid(), v_attempt, 'email_1', 'test@example.invalid', v_actor
    );
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught or (select jsonb_array_length(reconciliation_history)
    from public.ticket_email_attempts where id = v_attempt) <> 0 then
    raise exception 'Mismatched order changed or audited an attempt';
  end if;

  execute 'set local role service_role';
  if public.admin_reconcile_ticket_email_acceptance(
    v_order_id, v_attempt, 'email_1', 'test@example.invalid', v_actor
  ) <> 'updated' then raise exception 'Acceptance was not reconciled'; end if;
  execute 'reset role';
  if not exists (
    select 1 from public.ticket_email_attempts as attempt,
      jsonb_array_elements(attempt.reconciliation_history) as action
    where attempt.id = v_attempt and action->>'actor_id' = v_actor::text
      and action->>'provider_email_id' = 'email_1' and action->>'result' = 'updated'
  ) or (select ticket_email_status from public.ticket_orders where id = v_order_id) <> 'accepted' then
    raise exception 'Acceptance and actor were not recorded';
  end if;
  if public.admin_reconcile_ticket_email_acceptance(
    v_order_id, v_attempt, 'email_1', 'test@example.invalid', v_actor
  ) <> 'already_current' then raise exception 'Repeated acceptance was not idempotent'; end if;
  if (select jsonb_array_length(reconciliation_history)
    from public.ticket_email_attempts where id = v_attempt) <> 2 then
    raise exception 'Successful repeated verification was not audited';
  end if;
end;
$test$;

rollback;
