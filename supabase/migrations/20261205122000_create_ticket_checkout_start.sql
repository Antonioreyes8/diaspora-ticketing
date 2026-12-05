create table public.ticket_checkout_start_requests (
  request_id uuid primary key,
  items jsonb not null,
  checkout_attempt_id uuid not null unique references public.checkout_attempts(id) on delete restrict,
  created_at timestamptz not null default now()
);

alter table public.ticket_checkout_start_requests enable row level security;
revoke all on public.ticket_checkout_start_requests from public, anon, authenticated, service_role;
grant select on public.ticket_checkout_start_requests to service_role;

create function public.create_ticket_checkout_start(p_request_id uuid, p_items jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.ticket_checkout_start_requests%rowtype;
  v_attempt uuid;
begin
  if p_request_id is null or p_items is null then
    raise exception 'Invalid checkout request';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_request_id::text, 0));
  select * into v_existing from public.ticket_checkout_start_requests where request_id = p_request_id;
  if found then
    if v_existing.items is distinct from p_items then
      raise exception 'Checkout request was already used with different items';
    end if;
    return v_existing.checkout_attempt_id;
  end if;
  v_attempt := public.create_checkout_attempt(p_items);
  insert into public.ticket_checkout_start_requests (request_id, items, checkout_attempt_id)
  values (p_request_id, p_items, v_attempt);
  return v_attempt;
end;
$$;

revoke all on function public.create_ticket_checkout_start(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.create_ticket_checkout_start(uuid, jsonb) to service_role;
