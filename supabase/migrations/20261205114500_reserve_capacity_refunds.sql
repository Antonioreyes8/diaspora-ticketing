create table public.capacity_refunds (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.ticket_orders(id) on delete restrict,
  payment_intent_id text not null check (length(btrim(payment_intent_id)) > 0),
  amount bigint not null check (amount > 0),
  currency text not null check (currency = 'usd'),
  status text not null default 'reserved'
    check (status in ('reserved', 'pending', 'unknown', 'succeeded', 'failed', 'canceled')),
  stripe_refund_id text unique
    check (stripe_refund_id is null or length(btrim(stripe_refund_id)) > 0),
  stripe_status text
    check (stripe_status is null or stripe_status in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled')),
  version bigint not null default 0 check (version >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.capacity_refund_events (
  id bigint generated always as identity primary key,
  refund_id uuid not null references public.capacity_refunds(id) on delete restrict,
  status text not null
    check (status in ('reserved', 'pending', 'unknown', 'succeeded', 'failed', 'canceled')),
  stripe_status text
    check (stripe_status is null or stripe_status in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled')),
  created_at timestamptz not null default now()
);

create index capacity_refund_events_refund_id_idx on public.capacity_refund_events (refund_id);

alter table public.capacity_refunds enable row level security;
alter table public.capacity_refund_events enable row level security;
revoke all on public.capacity_refunds, public.capacity_refund_events
  from public, anon, authenticated, service_role;
grant select on public.capacity_refunds, public.capacity_refund_events to service_role;

create function public.reserve_capacity_refund(p_order_id uuid)
returns table (outcome text, refund_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.ticket_orders%rowtype;
  v_refund public.capacity_refunds%rowtype;
begin
  if p_order_id is null then
    raise exception 'Order ID is required';
  end if;

  select * into v_order from public.ticket_orders
  where id = p_order_id
  for update;
  if not found then
    raise exception 'Order not found';
  end if;

  select * into v_refund from public.capacity_refunds
  where order_id = p_order_id;
  if found then
    if v_order.stripe_payment_intent_id is distinct from v_refund.payment_intent_id
      or v_order.amount_total is distinct from v_refund.amount
      or v_order.currency is distinct from v_refund.currency then
      raise exception 'Order no longer matches the refund reservation';
    end if;
    return query select 'already_reserved'::text, v_refund.id;
    return;
  end if;

  if v_order.status <> 'capacity_exceeded' or v_order.checkout_attempt_id is null
    or v_order.currency <> 'usd' then
    raise exception 'Order is not eligible for a capacity refund';
  end if;

  if v_order.amount_total = 0 then
    if v_order.stripe_payment_intent_id is not null then
      raise exception 'Zero-total order has a payment intent';
    end if;
    return query select 'no_payment_required'::text, null::uuid;
    return;
  end if;

  if nullif(btrim(v_order.stripe_payment_intent_id), '') is null then
    raise exception 'Paid order has no payment intent';
  end if;

  insert into public.capacity_refunds (order_id, payment_intent_id, amount, currency)
  values (v_order.id, v_order.stripe_payment_intent_id, v_order.amount_total, v_order.currency)
  returning * into v_refund;

  insert into public.capacity_refund_events (refund_id, status)
  values (v_refund.id, 'reserved');

  return query select 'reserved'::text, v_refund.id;
end;
$$;

revoke all on function public.reserve_capacity_refund(uuid) from public, anon, authenticated;
grant execute on function public.reserve_capacity_refund(uuid) to service_role;
