begin;

do $test$
declare
  v_event_id bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_attempt uuid;
  v_bound_attempt uuid;
  v_caught boolean := false;
begin
  if has_function_privilege('anon', 'public.reserve_checkout_request(uuid,jsonb)', 'execute')
    or has_function_privilege('authenticated', 'public.reserve_checkout_request(uuid,jsonb)', 'execute')
    or not has_function_privilege('service_role', 'public.reserve_checkout_request(uuid,jsonb)', 'execute') then
    raise exception 'Unexpected checkout request privileges';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, max_tickets_per_order)
  values (v_event_id, 2500, 5);
  v_attempt := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event_id, 'quantity', 1)
  ));
  if public.reserve_checkout_request(v_attempt, '{"version": 1}'::jsonb) <> '{"version": 1}'::jsonb
    or public.reserve_checkout_request(v_attempt, '{"version": 2}'::jsonb) <> '{"version": 1}'::jsonb then
    raise exception 'Checkout request was replaced';
  end if;

  begin
    update public.checkout_attempts set stripe_request = '{"version": 2}'::jsonb where id = v_attempt;
  exception when raise_exception then
    v_caught := true;
  end;
  if not v_caught or (select stripe_request->>'version' from public.checkout_attempts
    where id = v_attempt) <> '1' then
    raise exception 'Checkout request was replaced';
  end if;

  insert into public.checkout_attempts (stripe_checkout_session_id)
  values ('cs_test_bound_without_request') returning id into v_bound_attempt;
  v_caught := false;
  begin
    perform public.reserve_checkout_request(v_bound_attempt, '{"version": 1}'::jsonb);
  exception when raise_exception then
    v_caught := true;
  end;
  if not v_caught then
    raise exception 'A bound checkout acquired a new request';
  end if;
end;
$test$;

rollback;
