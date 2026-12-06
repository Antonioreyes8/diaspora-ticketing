alter table public.checkout_attempts
  add column stripe_request jsonb,
  add column stripe_request_created_at timestamptz,
  add constraint stripe_request_complete check (
    (stripe_request is null and stripe_request_created_at is null)
    or (stripe_request is not null and stripe_request_created_at is not null
      and jsonb_typeof(stripe_request) = 'object')
  );

update public.checkout_attempts as attempt
set stripe_request = request.request, stripe_request_created_at = request.created_at
from public.test_checkout_requests as request
where request.checkout_attempt_id = attempt.id;

create function public.protect_checkout_request()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.stripe_request is not null
    and (new.stripe_request is distinct from old.stripe_request
      or new.stripe_request_created_at is distinct from old.stripe_request_created_at) then
    raise exception 'Checkout request cannot be changed';
  end if;
  if old.stripe_request is null and new.stripe_request is not null
    and old.stripe_checkout_session_id is not null then
    raise exception 'Bound checkout has no stored request';
  end if;
  return new;
end;
$$;

create trigger checkout_request_immutable
before update of stripe_request, stripe_request_created_at on public.checkout_attempts
for each row execute function public.protect_checkout_request();

create function public.reserve_checkout_request(p_attempt_id uuid, p_request jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt public.checkout_attempts%rowtype;
begin
  if p_attempt_id is null or p_request is null or jsonb_typeof(p_request) <> 'object' then
    raise exception 'Invalid checkout request';
  end if;

  select * into v_attempt from public.checkout_attempts
  where id = p_attempt_id for update;
  if not found then
    raise exception 'Checkout attempt not found';
  end if;
  if v_attempt.stripe_request is not null then
    return v_attempt.stripe_request;
  end if;
  if v_attempt.stripe_checkout_session_id is not null then
    raise exception 'Bound checkout has no stored request';
  end if;

  update public.checkout_attempts
  set stripe_request = p_request, stripe_request_created_at = now()
  where id = p_attempt_id;
  return p_request;
end;
$$;

revoke all on function public.reserve_checkout_request(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.reserve_checkout_request(uuid, jsonb) to service_role;

drop table public.test_checkout_requests;
