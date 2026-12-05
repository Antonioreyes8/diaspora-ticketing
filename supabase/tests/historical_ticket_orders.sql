begin;
do $test$
declare v_id uuid := gen_random_uuid();
begin
  if has_table_privilege('authenticated', 'public.historical_ticket_orders', 'select')
    or not has_table_privilege('service_role', 'public.historical_ticket_orders', 'insert')
    or has_table_privilege('service_role', 'public.historical_ticket_orders', 'delete') then
    raise exception 'Unexpected historical archive permissions';
  end if;
  insert into public.historical_ticket_orders (source_order_id, created_at, order_data, tickets_data)
  values (v_id, now(), jsonb_build_object('id', v_id), '[]'::jsonb);
  insert into public.historical_ticket_orders (source_order_id, created_at, order_data, tickets_data)
  values (v_id, now(), jsonb_build_object('id', v_id), '[{"status":"issued"}]'::jsonb)
  on conflict (source_order_id) do update set tickets_data = excluded.tickets_data;
  if (select jsonb_array_length(tickets_data) from public.historical_ticket_orders where source_order_id = v_id) <> 1 then
    raise exception 'Historical archive upsert failed';
  end if;
end;
$test$;
rollback;
