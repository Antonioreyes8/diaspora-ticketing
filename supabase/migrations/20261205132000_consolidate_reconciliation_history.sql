alter table public.ticket_email_attempts
  add column reconciliation_history jsonb not null default '[]'::jsonb
    check (jsonb_typeof(reconciliation_history) = 'array');
alter table public.capacity_refunds
  add column reconciliation_history jsonb not null default '[]'::jsonb
    check (jsonb_typeof(reconciliation_history) = 'array');
alter table public.ticket_refunds
  add column reconciliation_history jsonb not null default '[]'::jsonb
    check (jsonb_typeof(reconciliation_history) = 'array');

update public.ticket_email_attempts as attempt
set reconciliation_history = (
  select jsonb_agg(to_jsonb(action) order by action.id)
  from public.ticket_email_reconciliation_actions as action
  where action.attempt_id = attempt.id
)
where exists (
  select 1 from public.ticket_email_reconciliation_actions as action
  where action.attempt_id = attempt.id
);

update public.capacity_refunds as refund
set reconciliation_history = (
  select jsonb_agg(to_jsonb(action) order by action.id)
  from public.capacity_refund_reconciliation_actions as action
  where action.refund_id = refund.id
)
where exists (
  select 1 from public.capacity_refund_reconciliation_actions as action
  where action.refund_id = refund.id
);

update public.ticket_refunds as refund
set reconciliation_history = (
  select jsonb_agg(to_jsonb(action) order by action.id)
  from public.ticket_refund_reconciliation_actions as action
  where action.refund_id = refund.id
)
where exists (
  select 1 from public.ticket_refund_reconciliation_actions as action
  where action.refund_id = refund.id
);

create or replace function public.admin_reconcile_ticket_email_acceptance(
  p_order_id uuid, p_attempt_id uuid, p_provider_email_id text, p_recipient text, p_actor_id uuid
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result text;
begin
  if p_order_id is null or p_attempt_id is null or p_actor_id is null then
    raise exception 'Invalid admin email reconciliation';
  end if;
  if not exists (
    select 1 from public.ticket_email_attempts where id = p_attempt_id and order_id = p_order_id
  ) then
    raise exception 'Email attempt does not belong to the order';
  end if;
  v_result := public.reconcile_ticket_email_acceptance(p_attempt_id, p_provider_email_id, p_recipient);
  update public.ticket_email_attempts
  set reconciliation_history = reconciliation_history || jsonb_build_array(jsonb_build_object(
    'attempt_id', p_attempt_id, 'provider_email_id', p_provider_email_id,
    'actor_id', p_actor_id, 'result', v_result, 'created_at', now()
  ))
  where id = p_attempt_id;
  return v_result;
end;
$$;

create or replace function public.admin_reconcile_capacity_refund(
  p_order_id uuid, p_refund_id uuid, p_expected_version bigint, p_stripe_refund_id text,
  p_payment_intent_id text, p_amount bigint, p_currency text, p_stripe_status text, p_actor_id uuid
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
    select 1 from public.capacity_refunds where id = p_refund_id and order_id = p_order_id
  ) then
    raise exception 'Capacity refund does not belong to the order';
  end if;
  v_result := public.record_capacity_refund_outcome(
    p_refund_id, p_expected_version, p_stripe_refund_id,
    p_payment_intent_id, p_amount, p_currency, p_stripe_status
  );
  update public.capacity_refunds
  set reconciliation_history = reconciliation_history || jsonb_build_array(jsonb_build_object(
    'refund_id', p_refund_id, 'stripe_refund_id', p_stripe_refund_id,
    'stripe_status', p_stripe_status, 'actor_id', p_actor_id,
    'result', v_result, 'created_at', now()
  ))
  where id = p_refund_id;
  return v_result;
end;
$$;

create or replace function public.admin_reconcile_ticket_refund(
  p_order_id uuid, p_ticket_id uuid, p_refund_id uuid, p_expected_version bigint,
  p_stripe_refund_id text, p_payment_intent_id text, p_amount bigint, p_currency text,
  p_stripe_status text, p_actor_id uuid
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result text;
begin
  if p_order_id is null or p_ticket_id is null or p_refund_id is null or p_actor_id is null
    or not exists (select 1 from public.ticket_refunds
      where id = p_refund_id and order_id = p_order_id and ticket_id = p_ticket_id) then
    raise exception 'Ticket refund does not belong to this order and ticket';
  end if;
  v_result := public.record_ticket_refund_outcome(
    p_refund_id, p_expected_version, p_stripe_refund_id, p_payment_intent_id,
    p_amount, p_currency, p_stripe_status
  );
  update public.ticket_refunds
  set reconciliation_history = reconciliation_history || jsonb_build_array(jsonb_build_object(
    'refund_id', p_refund_id, 'stripe_refund_id', p_stripe_refund_id,
    'stripe_status', p_stripe_status, 'actor_id', p_actor_id,
    'result', v_result, 'created_at', now()
  ))
  where id = p_refund_id;
  return v_result;
end;
$$;

drop table public.ticket_email_reconciliation_actions;
drop table public.capacity_refund_reconciliation_actions;
drop table public.ticket_refund_reconciliation_actions;
