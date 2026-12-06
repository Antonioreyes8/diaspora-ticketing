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
  if has_function_privilege('anon', 'public.record_capacity_refund_outcome(uuid,bigint,text,text,bigint,text,text)', 'execute')
    or has_function_privilege('authenticated', 'public.record_capacity_refund_outcome(uuid,bigint,text,text,bigint,text,text)', 'execute')
    or not has_function_privilege('service_role', 'public.record_capacity_refund_outcome(uuid,bigint,text,text,bigint,text,text)', 'execute') then
    raise exception 'Unexpected capacity refund outcome permissions';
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

  execute 'set local role service_role';
  v_result := public.record_capacity_refund_outcome(v_refund, 0, v_stripe, v_intent, 2000, 'usd', 'pending');
  execute 'reset role';
  if v_result <> 'updated' or (select status from public.ticket_orders where id = v_order) <> 'capacity_exceeded'
    or (select version from public.ticket_refunds where id = v_refund) <> 1 then
    raise exception 'Pending capacity refund was not recorded';
  end if;
  v_result := public.record_capacity_refund_outcome(v_refund, 1, v_stripe, v_intent, 2000, 'usd', 'pending');
  if v_result <> 'already_current'
    or (select jsonb_array_length(status_history) from public.ticket_refunds where id = v_refund) <> 2 then
    raise exception 'Duplicate outcome was not idempotent';
  end if;

  v_caught := false;
  begin
    perform public.record_capacity_refund_outcome(v_refund, 0, v_stripe, v_intent, 2000, 'usd', 'succeeded');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Stale outcome was accepted'; end if;
  v_caught := false;
  begin
    perform public.record_capacity_refund_outcome(v_refund, 1, v_stripe, v_intent, 1999, 'usd', 'succeeded');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Wrong refund amount was accepted'; end if;
  v_caught := false;
  begin
    perform public.record_capacity_refund_outcome(v_refund, 1, 're_other', v_intent, 2000, 'usd', 'succeeded');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Different Stripe refund was accepted'; end if;
  v_caught := false;
  begin
    perform public.record_capacity_refund_outcome(v_refund, 1, v_stripe, 'pi_other', 2000, 'usd', 'succeeded');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Different payment intent was accepted'; end if;
  update public.ticket_orders set status = 'fulfilled' where id = v_order;
  v_caught := false;
  begin
    perform public.record_capacity_refund_outcome(v_refund, 1, v_stripe, v_intent, 2000, 'usd', 'succeeded');
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Inconsistent order status was accepted'; end if;
  update public.ticket_orders set status = 'capacity_exceeded' where id = v_order;

  perform public.record_capacity_refund_outcome(v_refund, 1, v_stripe, v_intent, 2000, 'USD', 'succeeded');
  if (select status from public.ticket_orders where id = v_order) <> 'refunded'
    or (select status from public.ticket_refunds where id = v_refund) <> 'succeeded'
    or exists (select 1 from public.tickets where order_id = v_order) then
    raise exception 'Successful capacity refund was not recorded';
  end if;
  perform public.record_capacity_refund_outcome(v_refund, 2, v_stripe, v_intent, 2000, 'usd', 'requires_action');
  if (select status from public.ticket_orders where id = v_order) <> 'capacity_exceeded'
    or not exists (select 1 from public.ticket_refunds where id = v_refund
      and status = 'pending' and stripe_status = 'requires_action' and version = 3) then
    raise exception 'Reopened refund was not recorded';
  end if;
  perform public.record_capacity_refund_outcome(v_refund, 3, v_stripe, v_intent, 2000, 'usd', 'failed');
  if (select status from public.ticket_orders where id = v_order) <> 'capacity_exceeded'
    or (select status from public.ticket_refunds where id = v_refund) <> 'failed'
    or (select status_history -> 4 ->> 'stripe_status' from public.ticket_refunds where id = v_refund) <> 'failed' then
    raise exception 'Failed capacity refund was not recorded';
  end if;
end;
$test$;

rollback;
