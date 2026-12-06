begin;
do $test$
declare
  v_event bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_checkout uuid;
  v_order uuid;
  v_first uuid;
  v_second uuid;
  v_actor uuid := gen_random_uuid();
  v_refund1 uuid := gen_random_uuid();
  v_refund2 uuid := gen_random_uuid();
  v_payment text := 'pi_test_' || gen_random_uuid();
  v_caught boolean;
begin
  if has_function_privilege('authenticated', 'public.claim_ticket_refund(uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.claim_ticket_refund(uuid)', 'execute')
    or has_function_privilege('anon', 'public.reserve_new_ticket_refund(uuid,uuid,uuid,uuid,bigint)', 'execute') then
    raise exception 'Unexpected ticket refund permissions';
  end if;
  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (v_event, 2500, 5, 5);
  v_checkout := public.create_checkout_attempt(jsonb_build_array(jsonb_build_object('event_id', v_event, 'quantity', 2)));
  perform public.fulfill_checkout_attempt(v_checkout, 'cs_test_' || gen_random_uuid(), 'evt_test_refund_claim',
    v_payment, 'test@example.invalid', 'Test', 'Buyer', 5000, 'usd');
  select id into v_order from public.ticket_orders where checkout_attempt_id = v_checkout;
  select id into v_first from public.tickets where order_id = v_order and order_ticket_number = 1;
  select id into v_second from public.tickets where order_id = v_order and order_ticket_number = 2;
  perform public.reserve_new_ticket_refund(v_refund1, v_order, v_first, v_actor, 2500);
  perform public.reserve_new_ticket_refund(v_refund2, v_order, v_second, v_actor, 2500);
  if public.reserve_new_ticket_refund(v_refund1, v_order, v_first, v_actor, 2500) <> v_refund1
    or public.claim_ticket_refund(v_refund1) <> 'claimed'
    or public.claim_ticket_refund(v_refund1) <> 'already_started' then
    raise exception 'Refund reservation or claim is not idempotent';
  end if;
  v_caught := false;
  begin
    perform public.claim_ticket_refund(v_refund2);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Concurrent unresolved refund was claimed'; end if;
  perform public.record_ticket_refund_outcome(v_refund1, 1, 're_first', v_payment, 2500, 'usd', 'succeeded');
  if public.admin_reconcile_ticket_refund(v_order, v_first, v_refund1, 2, 're_first', v_payment,
    2500, 'usd', 'succeeded', v_actor) <> 'already_current' then
    raise exception 'Ticket refund reconciliation failed';
  end if;
  if not exists (select 1 from public.ticket_refunds as refund,
      jsonb_array_elements(refund.reconciliation_history) as action
      where refund.id = v_refund1 and action->>'actor_id' = v_actor::text
        and action->>'result' = 'already_current') then
    raise exception 'Ticket refund reconciliation was not audited';
  end if;
  v_caught := false;
  begin
    perform public.admin_reconcile_ticket_refund(v_order, v_second, v_refund1, 2, 're_first',
      v_payment, 2500, 'usd', 'succeeded', v_actor);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Wrong ticket reconciliation was allowed'; end if;
  v_caught := false;
  begin
    perform public.reserve_new_ticket_refund(gen_random_uuid(), v_order, v_first, v_actor, 1);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Second refund request for a ticket was allowed'; end if;
  if public.claim_ticket_refund(v_refund2) <> 'claimed' then raise exception 'Second ticket refund could not proceed'; end if;
end;
$test$;
rollback;
