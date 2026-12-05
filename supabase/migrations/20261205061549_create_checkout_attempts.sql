create table public.checkout_attempts (
  id uuid primary key default gen_random_uuid(),
  stripe_checkout_session_id text unique
    check (stripe_checkout_session_id is null or length(trim(stripe_checkout_session_id)) > 0),
  created_at timestamptz not null default now()
);

create table public.checkout_attempt_items (
  checkout_attempt_id uuid not null references public.checkout_attempts(id) on delete cascade,
  event_id bigint not null references public.event_sales(event_id) on delete restrict,
  quantity integer not null check (quantity > 0),
  unit_price_usd_cents integer not null check (unit_price_usd_cents > 0),
  order_limit_at_checkout integer not null check (order_limit_at_checkout > 0),
  primary key (checkout_attempt_id, event_id),
  check (quantity <= order_limit_at_checkout)
);

create index checkout_attempt_items_event_id_idx
  on public.checkout_attempt_items (event_id);

alter table public.ticket_orders
  add column checkout_attempt_id uuid unique
    references public.checkout_attempts(id) on delete restrict;

alter table public.checkout_attempts enable row level security;
alter table public.checkout_attempt_items enable row level security;
