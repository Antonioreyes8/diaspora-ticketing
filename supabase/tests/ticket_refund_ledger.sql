begin;

do $test$
declare
  event_id bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  attempt_id uuid;
  v_order_id uuid;
  ticket1 uuid;
  ticket2 uuid;
  actor_id uuid := gen_random_uuid();
  request1 uuid := gen_random_uuid();
  request2 uuid := gen_random_uuid();
  result uuid;
  caught boolean;
begin
  if has_function_privilege('anon', 'public.reserve_ticket_refund(uuid,uuid,uuid,uuid,bigint)', 'execute')
    or has_function_privilege('authenticated', 'public.reserve_ticket_refund(uuid,uuid,uuid,uuid,bigint)', 'execute')
    or not has_function_privilege('service_role', 'public.reserve_ticket_refund(uuid,uuid,uuid,uuid,bigint)', 'execute')
    or has_table_privilege('service_role', 'public.ticket_refunds', 'insert')
    or has_table_privilege('service_role', 'public.ticket_refunds', 'update')
    or has_table_privilege('service_role', 'public.ticket_refund_events', 'insert') then
    raise exception 'Unexpected refund permissions';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (event_id, 2500, 5, 5);
  attempt_id := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', event_id, 'quantity', 2)
  ));
  perform public.fulfill_checkout_attempt(
    attempt_id, 'cs_test_' || gen_random_uuid(), 'evt_test_refund',
    'pi_test_' || gen_random_uuid(), 'test@example.invalid', 'Test', 'Buyer', 5000, 'usd'
  );
  select id into v_order_id from public.ticket_orders where checkout_attempt_id = attempt_id;
  select id into ticket1 from public.tickets where order_id = v_order_id and order_ticket_number = 1;
  select id into ticket2 from public.tickets where order_id = v_order_id and order_ticket_number = 2;
  update public.tickets set status = 'checked_in' where id = ticket1;

  execute 'set local role service_role';
  result := public.reserve_ticket_refund(request1, v_order_id, ticket1, actor_id, 1000);
  execute 'reset role';
  if result <> request1
    or (select status from public.tickets where id = ticket1) <> 'checked_in'
    or (select ticket_status_at_request from public.ticket_refunds where id = request1) <> 'checked_in'
    or (select count(*) from public.ticket_refund_events where refund_id = request1 and status = 'reserved') <> 1 then
    raise exception 'Refund reservation or checked-in ticket state is incorrect';
  end if;

  result := public.reserve_ticket_refund(request1, v_order_id, ticket1, actor_id, 1000);
  if result <> request1
    or (select count(*) from public.ticket_refund_events where refund_id = request1) <> 1 then
    raise exception 'Refund retry was not idempotent';
  end if;

  caught := false;
  begin
    perform public.reserve_ticket_refund(request1, v_order_id, ticket1, actor_id, 1100);
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Changed refund request was accepted'; end if;

  caught := false;
  begin
    perform public.reserve_ticket_refund(request2, v_order_id, ticket1, actor_id, 100);
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Overlapping ticket refunds were accepted'; end if;

  caught := false;
  begin
    perform public.reserve_ticket_refund(request2, v_order_id, ticket2, actor_id, 4001);
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Reserved amounts exceeded the order total'; end if;

  update public.ticket_refunds set status = 'succeeded' where id = request1;
  update public.tickets set status = 'refunded' where id = ticket1;
  result := public.reserve_ticket_refund(request2, v_order_id, ticket1, actor_id, 4000);
  if result <> request2 then raise exception 'Additional ticket refund was rejected'; end if;

  caught := false;
  begin
    perform public.reserve_ticket_refund(gen_random_uuid(), v_order_id, ticket2, actor_id, 1);
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Successful and reserved refunds exceeded the order total'; end if;

  update public.ticket_refunds set status = 'failed' where id = request2;
  result := public.reserve_ticket_refund(gen_random_uuid(), v_order_id, ticket2, actor_id, 4000);
  if result is null then raise exception 'Failed refund did not release its balance'; end if;

  caught := false;
  begin
    perform public.reserve_ticket_refund(gen_random_uuid(), v_order_id, ticket2, actor_id, 0);
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Zero refund was accepted'; end if;

  update public.ticket_orders set checkout_attempt_id = null where id = v_order_id;
  caught := false;
  begin
    perform public.reserve_ticket_refund(gen_random_uuid(), v_order_id, ticket2, actor_id, 1);
  exception when raise_exception then caught := true;
  end;
  if not caught then raise exception 'Historical order was eligible for refund'; end if;
end;
$test$;

rollback;
