create table public.capacity_refund_reconciliation_actions (
  id bigint generated always as identity primary key,
  refund_id uuid not null references public.capacity_refunds(id) on delete restrict,
  stripe_refund_id text not null check (length(btrim(stripe_refund_id)) > 0),
  stripe_status text not null
    check (stripe_status in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled')),
  actor_id uuid not null,
  result text not null check (result in ('updated', 'already_current')),
  created_at timestamptz not null default now()
);

create index capacity_refund_reconciliation_actions_refund_id_idx
  on public.capacity_refund_reconciliation_actions (refund_id);

alter table public.capacity_refund_reconciliation_actions enable row level security;
revoke all on public.capacity_refund_reconciliation_actions from public, anon, authenticated, service_role;
grant select on public.capacity_refund_reconciliation_actions to service_role;

create function public.admin_reconcile_capacity_refund(
  p_order_id uuid,
  p_refund_id uuid,
  p_expected_version bigint,
  p_stripe_refund_id text,
  p_payment_intent_id text,
  p_amount bigint,
  p_currency text,
  p_stripe_status text,
  p_actor_id uuid
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result text;
begin
  if p_order_id is null or p_refund_id is null or p_actor_id is null then
    raise exception 'Invalid admin capacity refund reconciliation';
  end if;
  if not exists (
    select 1 from public.capacity_refunds
    where id = p_refund_id and order_id = p_order_id
  ) then
    raise exception 'Capacity refund does not belong to the order';
  end if;
  v_result := public.record_capacity_refund_outcome(
    p_refund_id, p_expected_version, p_stripe_refund_id,
    p_payment_intent_id, p_amount, p_currency, p_stripe_status
  );
  insert into public.capacity_refund_reconciliation_actions
    (refund_id, stripe_refund_id, stripe_status, actor_id, result)
  values (p_refund_id, p_stripe_refund_id, p_stripe_status, p_actor_id, v_result);
  return v_result;
end;
$$;

revoke all on function public.admin_reconcile_capacity_refund(uuid, uuid, bigint, text, text, bigint, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.admin_reconcile_capacity_refund(uuid, uuid, bigint, text, text, bigint, text, text, uuid)
  to service_role;
