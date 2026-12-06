begin;

do $test$
declare
  v_event bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_first uuid;
  v_sold_out uuid;
  v_order uuid;
  v_refund uuid;
  v_intent text := 'pi_test_' || gen_random_uuid();
  v_stripe text := 're_test_' || gen_random_uuid();
  v_result text;
  v_caught boolean;
begin
  if has_function_privilege('anon', 'public.claim_capacity_refund(uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.claim_capacity_refund(uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.claim_capacity_refund(uuid)', 'execute') then
    raise exception 'Unexpected capacity refund claim permissions';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (v_event, 2500, 1, 5);
  v_first := public.create_checkout_attempt(jsonb_build_array(jsonb_build_object('event_id', v_event, 'quantity', 1)));
  v_sold_out := public.create_checkout_attempt(jsonb_build_array(jsonb_build_object('event_id', v_event, 'quantity', 1)));
  perform public.fulfill_checkout_attempt(v_first, 'cs_test_' || v_first, 'evt_first',
    'pi_test_' || v_first, 'test@example.invalid', 'Test', 'Buyer', 2500, 'usd');
  if public.fulfill_checkout_attempt(v_sold_out, 'cs_test_' || v_sold_out, 'evt_second',
    v_intent, 'test@example.invalid', 'Test', 'Buyer', 2000, 'usd') <> 'capacity_exceeded' then
    raise exception 'Could not set up sold-out order';
  end if;
  select id into v_order from public.ticket_orders where checkout_attempt_id = v_sold_out;
  select refund_id into v_refund from public.reserve_capacity_refund(v_order);

  update public.ticket_orders set amount_total = 1999 where id = v_order;
  v_caught := false;
  begin
    perform public.claim_capacity_refund(v_refund);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught or (select status from public.ticket_refunds where id = v_refund) <> 'reserved' then
    raise exception 'Mismatched order was claimed';
  end if;
  update public.ticket_orders set amount_total = 2000 where id = v_order;

  execute 'set local role service_role';
  v_result := public.claim_capacity_refund(v_refund);
  execute 'reset role';
  if v_result <> 'claimed' or not exists (
    select 1 from public.ticket_refunds where id = v_refund and status = 'unknown' and version = 1
  ) or (select jsonb_array_length(status_history) from public.ticket_refunds where id = v_refund) <> 2 then
    raise exception 'Claim was not recorded';
  end if;
  if public.claim_capacity_refund(v_refund) <> 'already_started'
    or (select jsonb_array_length(status_history) from public.ticket_refunds where id = v_refund) <> 2 then
    raise exception 'Refund was claimed more than once';
  end if;
  if (select status_history -> 0 ->> 'status' from public.ticket_refunds where id = v_refund) <> 'reserved'
    or (select status_history -> 1 ->> 'status' from public.ticket_refunds where id = v_refund) <> 'unknown' then
    raise exception 'Capacity refund status history is incorrect';
  end if;

  perform public.record_capacity_refund_outcome(v_refund, 1, v_stripe, v_intent, 2000, 'usd', 'pending');
  if public.claim_capacity_refund(v_refund) <> 'already_started'
    or (select version from public.ticket_refunds where id = v_refund) <> 2 then
    raise exception 'Known refund could be started again';
  end if;
  perform public.record_capacity_refund_outcome(v_refund, 2, v_stripe, v_intent, 2000, 'usd', 'succeeded');
  if (select status from public.ticket_orders where id = v_order) <> 'refunded'
    or (select status from public.ticket_refunds where id = v_refund) <> 'succeeded'
    or exists (select 1 from public.tickets where order_id = v_order)
    or (select count(*) from public.ticket_refunds where order_id = v_order) <> 1 then
    raise exception 'Sold-out refund flow did not finish correctly';
  end if;
end;
$test$;

rollback;
