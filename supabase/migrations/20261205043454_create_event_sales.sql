create table public.event_sales (
  event_id bigint primary key,
  price_usd_cents integer not null check (price_usd_cents > 0),
  capacity integer check (capacity >= 0),
  max_tickets_per_order integer not null default 5
    check (max_tickets_per_order > 0)
);

alter table public.event_sales enable row level security;
