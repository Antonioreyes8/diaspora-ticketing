alter table public.checkout_attempts
  add column checkout_request_id uuid unique,
  add column checkout_request_items jsonb,
  add column checkout_request_created_at timestamptz,
  add constraint checkout_start_request_complete check (
    (checkout_request_id is null and checkout_request_items is null and checkout_request_created_at is null)
    or (checkout_request_id is not null and checkout_request_items is not null and checkout_request_created_at is not null
      and jsonb_typeof(checkout_request_items) = 'array')
  );

update public.checkout_attempts as attempt
set checkout_request_id = request.request_id,
    checkout_request_items = request.items,
    checkout_request_created_at = request.created_at
from public.ticket_checkout_start_requests as request
where request.checkout_attempt_id = attempt.id;

create function public.protect_checkout_start_request()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.checkout_request_id is not null
    and (new.checkout_request_id is distinct from old.checkout_request_id
      or new.checkout_request_items is distinct from old.checkout_request_items
      or new.checkout_request_created_at is distinct from old.checkout_request_created_at) then
    raise exception 'Checkout start request cannot be changed';
  end if;
  return new;
end;
$$;

create trigger checkout_start_request_immutable
before update of checkout_request_id, checkout_request_items, checkout_request_created_at on public.checkout_attempts
for each row execute function public.protect_checkout_start_request();

create or replace function public.create_ticket_checkout_start(p_request_id uuid, p_items jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.checkout_attempts%rowtype;
  v_attempt uuid;
begin
  if p_request_id is null or p_items is null then
    raise exception 'Invalid checkout request';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_request_id::text, 0));
  select * into v_existing from public.checkout_attempts where checkout_request_id = p_request_id;
  if found then
    if v_existing.checkout_request_items is distinct from p_items then
      raise exception 'Checkout request was already used with different items';
    end if;
    return v_existing.id;
  end if;
  v_attempt := public.create_checkout_attempt(p_items);
  update public.checkout_attempts
  set checkout_request_id = p_request_id, checkout_request_items = p_items, checkout_request_created_at = now()
  where id = v_attempt;
  return v_attempt;
end;
$$;

drop table public.ticket_checkout_start_requests;
