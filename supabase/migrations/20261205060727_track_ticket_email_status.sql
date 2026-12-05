alter table public.ticket_orders
  add column ticket_email_status text not null default 'pending'
    check (ticket_email_status in ('pending', 'accepted', 'failed', 'unknown')),
  add column ticket_email_attempted_at timestamptz,
  add column ticket_email_error_code text;

update public.ticket_orders
set ticket_email_status = 'accepted'
where ticket_email_sent_at is not null;

comment on column public.ticket_orders.ticket_email_status is
  'Accepted means the email provider accepted the request, not that the recipient received it. Unknown means the attempt outcome could not be determined.';
comment on column public.ticket_orders.ticket_email_error_code is
  'Sanitized failure category; do not store credentials or raw provider responses.';
