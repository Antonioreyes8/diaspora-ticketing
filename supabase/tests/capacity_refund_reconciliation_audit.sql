begin;

create function pg_temp.reject_capacity_refund_audit()
returns trigger language plpgsql as $$
begin
  raise exception 'Simulated audit failure';
end;
$$;

do $test$
declare
  v_event bigint := 8000000000000000 + floor(random() * 1000000000)::bigint;
  v_first uuid;
  v_sold_out uuid;
  v_order uuid;
  v_refund uuid;
  v_actor uuid := gen_random_uuid();
  v_intent text := 'pi_test_' || gen_random_uuid();
  v_stripe text := 're_test_' || gen_random_uuid();
  v_caught boolean;
begin
  if has_function_privilege('anon', 'public.admin_reconcile_capacity_refund(uuid,uuid,bigint,text,text,bigint,text,text,uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.admin_reconcile_capacity_refund(uuid,uuid,bigint,text,text,bigint,text,text,uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.admin_reconcile_capacity_refund(uuid,uuid,bigint,text,text,bigint,text,text,uuid)', 'execute')
    or has_table_privilege('service_role', 'public.capacity_refund_reconciliation_actions', 'insert')
    or has_table_privilege('service_role', 'public.capacity_refund_reconciliation_actions', 'update')
    or has_table_privilege('service_role', 'public.capacity_refund_reconciliation_actions', 'delete') then
    raise exception 'Unexpected capacity refund audit permissions';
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

  v_caught := false;
  begin
    perform public.admin_reconcile_capacity_refund(gen_random_uuid(), v_refund, 0,
      v_stripe, v_intent, 2000, 'usd', 'pending', v_actor);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Mismatched order was accepted'; end if;
  v_caught := false;
  begin
    perform public.admin_reconcile_capacity_refund(v_order, v_refund, 0,
      v_stripe, v_intent, 2000, 'usd', 'pending', null);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught then raise exception 'Missing actor was accepted'; end if;
  v_caught := false;
  begin
    perform public.admin_reconcile_capacity_refund(v_order, v_refund, 0,
      v_stripe, v_intent, 1999, 'usd', 'pending', v_actor);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught or exists (select 1 from public.capacity_refund_reconciliation_actions where refund_id = v_refund)
    or (select version from public.capacity_refunds where id = v_refund) <> 0 then
    raise exception 'Invalid reconciliation was recorded';
  end if;

  execute 'set local role service_role';
  if public.admin_reconcile_capacity_refund(v_order, v_refund, 0,
    v_stripe, v_intent, 2000, 'usd', 'pending', v_actor) <> 'updated' then
    raise exception 'Pending refund was not reconciled';
  end if;
  execute 'reset role';
  if not exists (select 1 from public.capacity_refund_reconciliation_actions
    where refund_id = v_refund and stripe_refund_id = v_stripe
      and stripe_status = 'pending' and actor_id = v_actor and result = 'updated')
    or (select status from public.ticket_orders where id = v_order) <> 'capacity_exceeded' then
    raise exception 'Pending reconciliation was not audited';
  end if;

  if public.admin_reconcile_capacity_refund(v_order, v_refund, 1,
    v_stripe, v_intent, 2000, 'usd', 'pending', v_actor) <> 'already_current' then
    raise exception 'Repeat verification was not idempotent';
  end if;
  v_caught := false;
  begin
    perform public.admin_reconcile_capacity_refund(v_order, v_refund, 0,
      v_stripe, v_intent, 2000, 'usd', 'succeeded', v_actor);
  exception when raise_exception then v_caught := true;
  end;
  if not v_caught or (select count(*) from public.capacity_refund_reconciliation_actions where refund_id = v_refund) <> 2 then
    raise exception 'Stale verification was accepted or audited';
  end if;
  if public.admin_reconcile_capacity_refund(v_order, v_refund, 1,
    v_stripe, v_intent, 2000, 'usd', 'succeeded', v_actor) <> 'updated' then
    raise exception 'Successful refund reconciliation was not updated';
  end if;
  if (select status from public.ticket_orders where id = v_order) <> 'refunded'
    or not exists (select 1 from public.capacity_refund_reconciliation_actions
      where refund_id = v_refund and stripe_status = 'succeeded' and result = 'updated') then
    raise exception 'Successful refund was not recorded and audited';
  end if;

  execute 'create trigger reject_capacity_refund_audit before insert on public.capacity_refund_reconciliation_actions
    for each row execute function pg_temp.reject_capacity_refund_audit()';
  v_caught := false;
  begin
    perform public.admin_reconcile_capacity_refund(v_order, v_refund, 2,
      v_stripe, v_intent, 2000, 'usd', 'pending', v_actor);
  exception when raise_exception then v_caught := true;
  end;
  execute 'drop trigger reject_capacity_refund_audit on public.capacity_refund_reconciliation_actions';
  if not v_caught or (select status from public.ticket_orders where id = v_order) <> 'refunded'
    or (select version from public.capacity_refunds where id = v_refund) <> 2
    or (select count(*) from public.capacity_refund_reconciliation_actions where refund_id = v_refund) <> 3 then
    raise exception 'Audit failure did not roll back the refund update';
  end if;
end;
$test$;

rollback;
