begin;

do $test$
declare
  v_event bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_request uuid := gen_random_uuid();
  v_first uuid;
  v_second uuid;
  v_items jsonb;
  v_caught boolean;
begin
  if has_function_privilege('anon', 'public.create_ticket_checkout_start(uuid,jsonb)', 'execute')
    or has_function_privilege('authenticated', 'public.create_ticket_checkout_start(uuid,jsonb)', 'execute')
    or not has_function_privilege('service_role', 'public.create_ticket_checkout_start(uuid,jsonb)', 'execute') then
    raise exception 'Unexpected checkout start permissions';
  end if;
  insert into public.event_sales (event_id, price_usd_cents, capacity, max_tickets_per_order)
  values (v_event, 2500, 5, 5);
  v_items := jsonb_build_array(jsonb_build_object('event_id', v_event, 'quantity', 2));
  execute 'set local role service_role';
  v_first := public.create_ticket_checkout_start(v_request, v_items);
  v_second := public.create_ticket_checkout_start(v_request, v_items);
  execute 'reset role';
  if v_first is distinct from v_second
    or (select count(*) from public.checkout_attempts where checkout_request_id = v_request) <> 1
    or (select count(*) from public.checkout_attempt_items where checkout_attempt_id = v_first) <> 1 then
    raise exception 'Checkout retry created another attempt';
  end if;
  v_caught := false;
  begin
    perform public.create_ticket_checkout_start(v_request,
      jsonb_build_array(jsonb_build_object('event_id', v_event, 'quantity', 3)));
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught or (select quantity from public.checkout_attempt_items where checkout_attempt_id = v_first) <> 2 then
    raise exception 'Changed checkout request was accepted';
  end if;
  v_caught := false;
  begin
    perform public.create_ticket_checkout_start(gen_random_uuid(), '[]'::jsonb);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught or (select count(*) from public.checkout_attempts where checkout_request_id = v_request) <> 1 then
    raise exception 'Invalid checkout request was accepted';
  end if;
  v_caught := false;
  begin
    update public.checkout_attempts set checkout_request_items = '[]'::jsonb where id = v_first;
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then
    raise exception 'Checkout request was replaced';
  end if;
end;
$test$;

rollback;
