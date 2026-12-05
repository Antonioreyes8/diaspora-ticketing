begin;

do $test$
declare
  v_event_id bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_attempt uuid;
  v_caught boolean := false;
begin
  if has_table_privilege('anon', 'public.test_checkout_requests', 'select')
    or has_table_privilege('authenticated', 'public.test_checkout_requests', 'insert')
    or not has_table_privilege('service_role', 'public.test_checkout_requests', 'select')
    or not has_table_privilege('service_role', 'public.test_checkout_requests', 'insert')
    or has_table_privilege('service_role', 'public.test_checkout_requests', 'update')
    or has_table_privilege('service_role', 'public.test_checkout_requests', 'delete') then
    raise exception 'Unexpected checkout request privileges';
  end if;

  insert into public.event_sales (event_id, price_usd_cents, max_tickets_per_order)
  values (v_event_id, 2500, 5);
  v_attempt := public.create_checkout_attempt(jsonb_build_array(
    jsonb_build_object('event_id', v_event_id, 'quantity', 1)
  ));
  insert into public.test_checkout_requests (checkout_attempt_id, request)
  values (v_attempt, '{"version": 1}'::jsonb);

  begin
    insert into public.test_checkout_requests (checkout_attempt_id, request)
    values (v_attempt, '{"version": 2}'::jsonb);
  exception when unique_violation then
    v_caught := true;
  end;
  if not v_caught or (select request->>'version' from public.test_checkout_requests
    where checkout_attempt_id = v_attempt) <> '1' then
    raise exception 'Checkout request was replaced';
  end if;
end;
$test$;

rollback;
