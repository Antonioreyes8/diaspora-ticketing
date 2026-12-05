create table public.test_checkout_requests (
  checkout_attempt_id uuid primary key references public.checkout_attempts(id) on delete restrict,
  request jsonb not null check (jsonb_typeof(request) = 'object'),
  created_at timestamptz not null default now()
);

alter table public.test_checkout_requests enable row level security;
revoke all on public.test_checkout_requests from public, anon, authenticated, service_role;
grant select, insert on public.test_checkout_requests to service_role;
