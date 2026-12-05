create table public.ticket_refunds (
  id uuid primary key,
  order_id uuid not null references public.ticket_orders(id) on delete restrict,
  ticket_id uuid not null references public.tickets(id) on delete restrict,
  requested_by uuid not null,
  amount bigint not null check (amount > 0),
  ticket_status_at_request text not null
    check (ticket_status_at_request in ('paid', 'issued', 'checked_in', 'refunded')),
  status text not null default 'reserved'
    check (status in ('reserved', 'pending', 'unknown', 'succeeded', 'failed', 'canceled')),
  stripe_refund_id text unique
    check (stripe_refund_id is null or length(trim(stripe_refund_id)) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index ticket_refunds_order_id_idx on public.ticket_refunds (order_id);
create unique index ticket_refunds_one_unresolved_per_ticket
  on public.ticket_refunds (ticket_id)
  where status in ('reserved', 'pending', 'unknown');

create table public.ticket_refund_events (
  id bigint generated always as identity primary key,
  refund_id uuid not null references public.ticket_refunds(id) on delete restrict,
  status text not null
    check (status in ('reserved', 'pending', 'unknown', 'succeeded', 'failed', 'canceled')),
  created_at timestamptz not null default now()
);

create index ticket_refund_events_refund_id_idx on public.ticket_refund_events (refund_id);

alter table public.ticket_refunds enable row level security;
alter table public.ticket_refund_events enable row level security;

revoke all on public.ticket_refunds, public.ticket_refund_events
  from public, anon, authenticated, service_role;
grant select on public.ticket_refunds, public.ticket_refund_events to service_role;

create function public.reserve_ticket_refund(
  p_refund_id uuid,
  p_order_id uuid,
  p_ticket_id uuid,
  p_requested_by uuid,
  p_amount bigint
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.ticket_orders%rowtype;
  v_ticket public.tickets%rowtype;
  v_existing public.ticket_refunds%rowtype;
  v_committed numeric;
begin
  if p_refund_id is null or p_order_id is null or p_ticket_id is null
    or p_requested_by is null or p_amount is null or p_amount <= 0 then
    raise exception 'Invalid refund request';
  end if;

  select * into v_order from public.ticket_orders
  where id = p_order_id
  for update;
  if not found then
    raise exception 'Order not found';
  end if;

  select * into v_existing from public.ticket_refunds where id = p_refund_id;
  if found then
    if v_existing.order_id is distinct from p_order_id
      or v_existing.ticket_id is distinct from p_ticket_id
      or v_existing.requested_by is distinct from p_requested_by
      or v_existing.amount is distinct from p_amount then
      raise exception 'Refund request ID was already used for different details';
    end if;
    return v_existing.id;
  end if;

  if v_order.status <> 'fulfilled' or v_order.checkout_attempt_id is null
    or v_order.stripe_payment_intent_id is null or v_order.amount_total <= 0 then
    raise exception 'Order is not eligible for a ticket refund';
  end if;

  select * into v_ticket from public.tickets
  where id = p_ticket_id and order_id = p_order_id
  for update;
  if not found then
    raise exception 'Ticket does not belong to the order';
  end if;
  if v_ticket.status not in ('paid', 'issued', 'checked_in', 'refunded') then
    raise exception 'Ticket is not eligible for a refund';
  end if;

  if exists (
    select 1 from public.ticket_refunds
    where ticket_id = p_ticket_id and status in ('reserved', 'pending', 'unknown')
  ) then
    raise exception 'Ticket already has an unresolved refund';
  end if;

  select coalesce(sum(amount), 0) into v_committed
  from public.ticket_refunds
  where order_id = p_order_id
    and status in ('reserved', 'pending', 'unknown', 'succeeded');
  if p_amount::numeric > v_order.amount_total::numeric - v_committed then
    raise exception 'Refund exceeds the remaining order balance';
  end if;

  insert into public.ticket_refunds (
    id, order_id, ticket_id, requested_by, amount, ticket_status_at_request
  ) values (
    p_refund_id, p_order_id, p_ticket_id, p_requested_by, p_amount, v_ticket.status
  );
  insert into public.ticket_refund_events (refund_id, status)
  values (p_refund_id, 'reserved');

  return p_refund_id;
end;
$$;

revoke all on function public.reserve_ticket_refund(uuid, uuid, uuid, uuid, bigint)
  from public, anon, authenticated;
grant execute on function public.reserve_ticket_refund(uuid, uuid, uuid, uuid, bigint)
  to service_role;
