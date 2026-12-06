begin;

do $test$
declare
  v_event_id bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_attempt uuid;
  v_order_id uuid;
  v_ticket_id uuid;
  v_actor uuid := gen_random_uuid();
  v_refund1 uuid := gen_random_uuid();
  v_refund2 uuid := gen_random_uuid();
  v_refund3 uuid := gen_random_uuid();
  v_intent text := 'pi_test_' || gen_random_uuid();
  v_stripe1 text := 're_test_' || gen_random_uuid();
  v_stripe2 text := 're_test_' || gen_random_uuid();
  v_stripe3 text := 're_test_' || gen_random_uuid();
  v_result text;
  v_caught boolean;
begin
  if has_function_privilege('anon', 'public.record_ticket_refund_outcome(uuid,bigint,text,text,bigint,text,text)', 'execute')
    or has_function_privilege('authenticated', 'public.record_ticket_refund_outcome(uuid,bigint,text,text,bigint,text,text)', 'execute')
    or not has_function_privilege('service_role', 'public.record_ticket_refund_outcome(uuid,bigint,text,text,bigint,text,text)', 'execute') then
    raise exception 'Unexpected refund outcome permissions';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (v_event_id, 2500, 2, 5);
  v_attempt := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event_id, 'quantity', 2)
  ));
  perform public.fulfill_checkout_attempt(
    v_attempt, 'cs_test_' || gen_random_uuid(), 'evt_test_refund_outcome',
    v_intent, 'test@example.invalid', 'Test', 'Buyer', 5000, 'usd'
  );
  select id into v_order_id from public.ticket_orders where checkout_attempt_id = v_attempt;
  select id into v_ticket_id from public.tickets
  where order_id = v_order_id and order_ticket_number = 1;

  perform public.reserve_ticket_refund(v_refund1, v_order_id, v_ticket_id, v_actor, 1000);
  execute 'set local role service_role';
  v_result := public.record_ticket_refund_outcome(v_refund1, 0, v_stripe1, v_intent, 1000, 'usd', 'pending');
  execute 'reset role';
  if v_result <> 'updated' or (select status from public.tickets where id = v_ticket_id) <> 'issued' then
    raise exception 'Pending refund changed ticket validity';
  end if;
  update public.tickets set status = 'checked_in' where id = v_ticket_id;
  v_result := public.record_ticket_refund_outcome(v_refund1, 1, v_stripe1, v_intent, 1000, 'usd', 'pending');
  if v_result <> 'already_current'
    or (select jsonb_array_length(status_history) from public.ticket_refunds where id = v_refund1) <> 2 then
    raise exception 'Duplicate outcome was not idempotent';
  end if;

  v_caught := false;
  begin
    perform public.record_ticket_refund_outcome(v_refund1, 0, v_stripe1, v_intent, 1000, 'usd', 'succeeded');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Stale outcome was accepted'; end if;

  v_caught := false;
  begin
    perform public.record_ticket_refund_outcome(v_refund1, 1, v_stripe1, v_intent, 1001, 'usd', 'succeeded');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Mismatched refund amount was accepted'; end if;

  perform public.record_ticket_refund_outcome(v_refund1, 1, v_stripe1, v_intent, 1000, 'usd', 'succeeded');
  if (select status from public.tickets where id = v_ticket_id) <> 'refunded'
    or not exists (
      select 1 from public.ticket_refunds as refund,
        jsonb_array_elements(refund.status_history) as event(value)
      where refund.id = v_refund1 and event.value ->> 'status' = 'succeeded'
        and event.value ->> 'ticket_status_before_change' = 'checked_in'
    ) then
    raise exception 'Successful refund did not preserve check-in state';
  end if;

  perform public.reserve_ticket_refund(v_refund2, v_order_id, v_ticket_id, v_actor, 1000);
  perform public.record_ticket_refund_outcome(v_refund2, 0, v_stripe2, v_intent, 1000, 'usd', 'succeeded');

  v_attempt := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event_id, 'quantity', 1)
  ));
  perform public.fulfill_checkout_attempt(
    v_attempt, 'cs_test_' || gen_random_uuid(), 'evt_test_replacement',
    'pi_test_' || gen_random_uuid(), 'test@example.invalid', 'Test', 'Buyer', 2500, 'usd'
  );
  perform public.record_ticket_refund_outcome(v_refund1, 2, v_stripe1, v_intent, 1000, 'usd', 'failed');
  if (select status from public.tickets where id = v_ticket_id) <> 'checked_in'
    or (select count(*) from public.tickets
      where project_id = v_event_id and status in ('paid', 'issued', 'checked_in')) <> 3
    or (select status from public.ticket_refunds where id = v_refund2) <> 'succeeded' then
    raise exception 'Late failure did not restore the checked-in ticket over capacity';
  end if;

  v_caught := false;
  begin
    perform public.create_checkout_attempt(jsonb_build_array(
      jsonb_build_object('event_id', v_event_id, 'quantity', 1)
    ));
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Over-capacity event accepted another checkout'; end if;

  perform public.reserve_ticket_refund(v_refund3, v_order_id, v_ticket_id, v_actor, 500);
  perform public.record_ticket_refund_outcome(v_refund3, 0, v_stripe3, v_intent, 500, 'usd', 'pending');
  perform public.record_ticket_refund_outcome(v_refund2, 1, v_stripe2, v_intent, 1000, 'usd', 'requires_action');
  if (select status from public.ticket_refunds where id = v_refund2) <> 'pending'
    or (select stripe_status from public.ticket_refunds where id = v_refund2) <> 'requires_action'
    or (select status from public.tickets where id = v_ticket_id) <> 'checked_in' then
    raise exception 'Reopened refund was not recorded correctly';
  end if;

  perform public.record_ticket_refund_outcome(v_refund2, 2, v_stripe2, v_intent, 1000, 'usd', 'succeeded');
  if (select status from public.tickets where id = v_ticket_id) <> 'refunded' then
    raise exception 'Reprocessed refund did not invalidate the ticket';
  end if;
  perform public.record_ticket_refund_outcome(v_refund2, 3, v_stripe2, v_intent, 1000, 'usd', 'requires_action');
  if (select status from public.tickets where id = v_ticket_id) <> 'checked_in' then
    raise exception 'Refund requiring action did not restore the checked-in ticket';
  end if;

  v_caught := false;
  begin
    perform public.reserve_ticket_refund(gen_random_uuid(), v_order_id, v_ticket_id, v_actor, 100);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'New refund was accepted while refunds remained unresolved'; end if;
end;
$test$;

rollback;
