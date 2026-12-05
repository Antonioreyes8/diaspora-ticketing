create table public.historical_ticket_orders (
  source_order_id uuid primary key,
  created_at timestamptz not null,
  order_data jsonb not null check (jsonb_typeof(order_data) = 'object'),
  tickets_data jsonb not null check (jsonb_typeof(tickets_data) = 'array'),
  imported_at timestamptz not null default now()
);

create index historical_ticket_orders_created_idx
  on public.historical_ticket_orders (created_at desc, source_order_id desc);

alter table public.historical_ticket_orders enable row level security;
revoke all on public.historical_ticket_orders from public, anon, authenticated, service_role;
grant select, insert, update on public.historical_ticket_orders to service_role;
