create table public.ticket_orders (
  id uuid primary key default gen_random_uuid(),
  checkout_session_id text not null unique,
  stripe_event_id text not null,
  stripe_payment_intent_id text unique,
  stripe_refund_id text,
  project_id bigint not null references public.event_sales(event_id) on delete restrict,
  user_id uuid,
  user_email text not null,
  quantity integer not null check (quantity >= 1),
  amount_total bigint not null check (amount_total >= 0),
  currency text not null,
  status text not null default 'pending'
    check (status in ('pending', 'fulfilled', 'capacity_exceeded', 'refunded')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  amount_total_usd numeric,
  ticket_order_items jsonb not null default '[]'::jsonb,
  ticket_email_sent_at timestamptz,
  ticket_email_id text
);

create table public.tickets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  project_id bigint not null references public.event_sales(event_id) on delete restrict,
  ticket_code text not null unique,
  qr_token text not null unique,
  user_email text,
  status text not null default 'pending_payment'
    check (status in ('pending_payment', 'paid', 'issued', 'checked_in', 'refunded', 'cancelled')),
  issued_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  order_id uuid references public.ticket_orders(id) on delete restrict,
  order_ticket_number integer,
  first_name text,
  last_name text
);

create index tickets_project_status_idx on public.tickets (project_id, status);
create index tickets_user_id_idx on public.tickets (user_id);
create unique index tickets_order_number_unique
  on public.tickets (order_id, order_ticket_number) where order_id is not null;

create function public.set_ticket_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger tickets_set_updated_at
before update on public.tickets
for each row execute function public.set_ticket_updated_at();

alter table public.ticket_orders enable row level security;
alter table public.tickets enable row level security;
