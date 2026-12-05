This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

## Ticketing database migrations

Schema changes are tracked in [`supabase/migrations`](./supabase/migrations).
Apply them to the separate ticketing Supabase project, not the main site's project.
The Supabase CLI is required; see the [CLI setup instructions](https://supabase.com/docs/guides/local-development/cli/getting-started).

From this directory, install the CLI, initialize its configuration once, sign in,
and link the ticketing project:

```bash
npm install --save-dev supabase
npx supabase init
npx supabase login
npx supabase link --project-ref <ticketing-project-ref>
```

Preview pending migrations with `npx supabase db push --remote --dry-run --skip-vault`,
then apply them with `npx supabase db push --remote --skip-vault`. These commands
target the linked remote database; `--skip-vault` leaves Vault secrets unchanged.
If `event_sales` was already created manually, do not push the initial
migration until the table and migration history have been reconciled.
Keep credentials out of migration files.

The orders and tickets migration creates empty tables with RLS enabled and no
client access policies. It does not move existing sales or enable checkout.
Sales configurations referenced by orders or tickets cannot be deleted.

Ticket email status fields record the latest attempt, not a delivery history.
`accepted` means the email provider accepted the request, not that delivery was
confirmed. `unknown` means the outcome needs review. Delivery tracking is not
connected yet.
The email-attempt ledger records each initial or admin-requested attempt and
its status history. It allows only one unresolved attempt per order and blocks
new attempts while an outcome is unknown. A duplicate reservation returns
`already_exists`; this is not permission to send again. Only the trusted
server can use these functions, and it must authenticate admins itself.
Error codes are restricted to predefined categories rather than raw provider
messages. The sender must record `failed` only when it knows the request was not
accepted; timeouts and other ambiguous outcomes must be `unknown`. No automatic
retry is enabled. Unknown outcomes cannot be changed by the ordinary result
function; verified acceptance reconciliation is required before they can be resolved.
Resend keeps idempotency keys for only 24 hours, so an old ambiguous request must
not simply be repeated. The order's email ID and sent timestamp retain its last
accepted email, even if a later attempt fails.
The server-only ticket email renderer produces one message with a QR attachment
for every supplied ticket, grouped by event. Its caller must load all eligible
tickets and current event details; the renderer does not fetch or send them.
Per-event purchase limits remain unchanged, and there is no large-order review
flag. Provider size limits and send errors still need to be handled by the
sender without dropping tickets or treating an unsuccessful send as accepted.
The server-only `sendInitialTicketEmail` helper reserves an initial attempt,
loads all issued tickets and current event details, and sends one message with
an attempt-specific Resend idempotency key. It uses `RESEND_API_KEY` and
`RESEND_FROM_EMAIL` on the ticketing server. Documented provider rejections
are recorded as failed; ambiguous responses or network errors are recorded as
unknown and block retries. A crash or failure to record a result can leave an
attempt pending, which also blocks retries.
The server-only `reconcileTicketEmailAcceptance` helper requires a known Resend
email ID and verifies its recipient, attempt tag, and a confirming email event
with Resend before recording acceptance. The configured Resend API key needs
permission to retrieve emails, not just send them. A missing record or an inconclusive
event never proves failure, so those attempts remain blocked. The database
function trusts the server to verify the provider and is not an admin API.
This confirms provider acceptance, not delivery, and records the reconciliation
time as the order's email sent timestamp. Admins
can search paginated Resend records from the ticket
dashboard for recipient-matching candidate IDs, but these may belong to other
emails; admins can verify a candidate against Resend before the attempt is
updated. Successful admin verifications record the authenticated actor in the
ticketing database. Search and verification use a read-capable Resend key and
do not send emails. No match is not proof of failure. A superadmin may retry a
confirmed failed attempt for a fulfilled order with no previous accepted email.
The server re-verifies the test checkout before sending; pending or unknown
attempts block a retry. The retry stores the authenticated actor, and a lost
response must be reviewed before another attempt. Delivery tracking remains
unimplemented.
The order list also displays sold-out refund statuses, including unresolved
and failed refunds. A separate read-only, paginated queue lists paid sold-out
orders until their full refund succeeds. The queue is loaded when an admin opens
it. A second queue lists fulfilled orders
with pending, failed, or unknown ticket email outcomes. An expanded order with a refund
reservation can search paginated Stripe test-mode refunds for possible matching
IDs. Candidates are not verified outcomes, and no match does not prove a refund
was not sent or cannot arrive later. Search is read-only and requires Stripe
read access. An admin can verify a candidate; the service checks Stripe and
records the result and authenticated actor atomically. Verification does not
create or retry a refund. Failed verifications are not recorded by the audit
function. Do not retry an ambiguous refund merely because a search found no
candidates.

There are no automatic monitoring emails. Review the ticket orders dashboard
for email and sold-out refund queues, and inspect individual orders for
sold-out notice and ticket refund statuses. Customer ticket and sold-out
notification emails still require `RESEND_API_KEY` and `RESEND_FROM_EMAIL`.
After applying its migration, run the rollback-only test:

```bash
npx supabase db query --remote --file supabase/tests/capacity_refund_reconciliation_audit.sql
```

The `tests/email-recovery-flow.test.ts` test uses a simulated database and
provider to exercise lost responses, candidate verification, and pending or
unknown outcomes without sending email. Database functions are tested separately
by the rollback-only SQL tests below.
Do not enable sending until recovery and a safe test setup are complete.
After applying the reconciliation migration, run the rollback-only test:

```bash
npx supabase db query --remote --file supabase/tests/ticket_email_reconciliation.sql
npx supabase db query --remote --file supabase/tests/ticket_email_reconciliation_audit.sql
```
After applying the migration, run its rollback-only test:

```bash
npx supabase db query --remote --file supabase/tests/ticket_email_attempts.sql
npx supabase db query --remote --file supabase/tests/failed_ticket_email_retry.sql
```

The test-mode Stripe webhook at `/api/webhooks/stripe` verifies signatures.
Payment fulfillment is disabled unless `TEST_TICKET_FULFILLMENT_ENABLED=true`.
When enabled, refund events reconcile the current Stripe refund only if it
matches exactly one ticketing reservation; unlinked refunds and charge refund
events return 503 for manual investigation. Stripe retries are time-limited, so
this is not a substitute for monitoring and reconciliation. Do not enable
checkout or point a production webhook at this endpoint until recovery and
test-mode end-to-end validation are complete.

Checkout attempt tables store sales details such as event IDs, quantities,
prices, and per-event limits; they do not store event titles or dates. The
server must create these records from trusted ticketing data before contacting
Stripe. RLS is enabled with no client access policies. Automatic cleanup of
abandoned attempts is not implemented.
The server-only event lookup fetches current visible event details from the main
site without caching. Past events can still be fetched for emails; checkout
must separately reject events that are no longer upcoming. If the main site
cannot provide an event, the lookup fails rather than using a stored copy.
The server-only `create_checkout_attempt` database function records current
prices and per-event limits, but does not reserve capacity. Checkout must verify
event visibility and dates on the main site, and fulfillment must check capacity
again before issuing tickets.
After applying the function migration, run its rollback-only test against the
linked ticketing project with:

```bash
npx supabase db query --remote --file supabase/tests/create_checkout_attempt.sql
```

`fulfill_checkout_attempt` issues tickets transactionally after a server has
verified a Stripe payment. It checks capacity again, recognizes duplicate
fulfillment, and reports sold-out orders for refund handling. It does not verify
Stripe events, perform refunds, or send emails. All code that changes counted
ticket statuses must lock the corresponding `event_sales` rows in event-ID order
to preserve the capacity check.

The server-only `verifyTicketCheckout` helper checks a completed test-mode
Stripe session against its bound attempt, recorded item quantities and prices,
discounted total, buyer details and (when applicable) a fully received,
undisputed and unrefunded payment.
It requires the session's metadata `ticket_checkout_attempt_id` and client
reference to equal the attempt ID, and each line item's Stripe product metadata
`ticket_event_id` to contain the event ID. The test checkout creation helper
establishes this contract and binds the session before redirecting.
This helper only verifies; it does not itself issue tickets, refund, send emails,
or handle webhooks. Checkout is disabled by default.
Verification is a point-in-time check; the eventual fulfillment and refund
integration must coordinate concurrent or external Stripe refunds and disputes.

When fulfillment finds an event sold out, it issues no tickets for the order.
The `reserve_capacity_refund` function records one order-level
reservation for the entire paid total, including discounts; repeated calls
return the same reservation. A zero-total order needs no refund. Sold-out
buyers receive a separate notification, whether or not payment was collected;
the notification does not claim that a refund has succeeded. Its outcome is
visible on the order and is never automatically resent after an ambiguous
response. A superadmin can retry a confirmed failed notice; the attempt and
actor are recorded. Pending and unknown notices require operator review and
cannot be retried through this action.
External refunds and ambiguous Stripe
responses must be reconciled before any retry or replacement.
After applying the refund migrations and `20261205127000_retry_sold_out_notification.sql`,
run the rollback-only tests:

```bash
npx supabase db query --remote --file supabase/tests/capacity_refund_reservation.sql
npx supabase db query --remote --file supabase/tests/capacity_refund_outcomes.sql
npx supabase db query --remote --file supabase/tests/capacity_refund_claim.sql
npx supabase db query --remote --file supabase/tests/sold_out_notifications.sql
```

`record_capacity_refund_outcome` records a trusted server's verified Stripe
result with version checking. A successful refund marks the order refunded;
if that refund later becomes unresolved or fails, the order returns to
`capacity_exceeded`. This function does not verify Stripe itself. Its caller
must retrieve the current refund from Stripe, verify its metadata,
payment, amount, currency and test/live mode, and handle version conflicts.
The `reconcileCapacityRefund` helper performs these checks in
test mode using the refund's `capacity_refund_id` metadata and records the
result with the version read before contacting Stripe. Stripe status may
change after verification; refund events reconcile again,
handle version conflicts, and monitor unresolved or failed refunds.
`startTestCapacityRefund` is a test-mode helper. It checks the
full payment, charge and absence of existing Stripe refunds, then atomically
claims the reservation before sending one full-refund request. Claiming marks
the outcome `unknown` before Stripe is contacted; a crash or lost response
therefore blocks another attempt even if no request was actually sent. The
helper does not automatically retry, including after a failure or cancellation.
The `findCapacityRefundCandidates` helper searches paginated
test-mode Stripe refunds for matching reservation metadata, payment and amount.
Candidates must be independently verified by `reconcileCapacityRefund`; search
does not update the database. A missing match does not prove that no refund
exists or that a delayed request cannot arrive. Safely resolving an abandoned
claim still requires an operator workflow.
Test-mode payment processing invokes this helper when a sold-out order has a
new reservation. Recovery monitoring remains incomplete.

The `bindTicketCheckoutSession` helper checks that a Stripe
test-mode payment session identifies the attempt, then binds it only if the
attempt is unbound. Retrying the same binding is safe; a different session
cannot replace it. The database's unique constraint prevents the same session
from being bound to two attempts. This checks the association, not the payment
or line items; fulfillment still requires full verification.

The `createTestTicketCheckout` helper stores a versioned request
before contacting Stripe, uses an attempt-specific idempotency key, and binds
the resulting test session before returning its URL. Retries reuse the stored
event names, prices, URLs and expiry even if event details change. Keep the
version 1 Stripe parameters unchanged for existing requests. New sessions expire
at the earlier of 23 hours after request preparation or the earliest event start;
events starting within 31 minutes cannot start checkout. An unbound request with 31 minutes or less
remaining is not retried and requires manual reconciliation. A bound session
that Stripe confirms has expired can be replaced by starting a new checkout.
Stripe may also
cache an error for an idempotency key; do not replace the request or blindly
create a new session. Event availability is checked when the helper runs, but
an open session is not automatically expired if an event is rescheduled or
removed after checkout begins. Resolve that limitation before enabling checkout. The checkout
endpoint requires both `TEST_TICKET_CHECKOUT_ENABLED=true` and
`TEST_TICKET_FULFILLMENT_ENABLED=true`, plus `TICKETING_SITE_URL` for return
URLs. Keep these flags disabled until recovery and real test-mode validation
are complete.
`tests/checkout-flow.test.ts` exercises checkout start, retry, binding,
verification, fulfillment, email and duplicate delivery against simulated
Stripe, database and email responses. It also covers lost responses, concurrent
requests, and recovery of a sold-out order's full refund.
The SQL tests separately exercise actual database functions. These do not replace
a real Stripe test-mode checkout before launch.

After applying the test checkout request migration, run its rollback-only test:

```bash
npx supabase db query --remote --file supabase/tests/test_checkout_requests.sql
npx supabase db query --remote --file supabase/tests/ticket_checkout_start.sql
```

After applying its migration, test it with:

```bash
npx supabase db query --remote --file supabase/tests/fulfill_checkout_attempt.sql
```

The refund ledger records an admin's requested amount, ticket and actor, plus
status events. `reserve_ticket_refund` serializes reservations by order,
counts successful and unresolved refunds against the order total, and prevents
starting a new refund for a ticket with an unresolved refund. Previously
successful refunds can later reopen, leaving multiple unresolved refunds for
the same ticket. Its ID is an idempotency
key: retry with exactly the same request details. Tickets remain valid during
reservation; an already checked-in or refunded ticket may be selected.
Only the trusted server may invoke the function, and it must authenticate the
admin before doing so. Historical orders are intended to be view-only.

Superadmins can submit a test-mode individual ticket refund with an explicit
amount. The server verifies the test payment and reconciles existing Stripe
refunds against the ledger before atomically claiming and sending the request.
The checkout must be test mode, and `TEST_TICKET_FULFILLMENT_ENABLED=true`.
A successful refund invalidates the ticket, even for a partial amount. Only
one refund request is allowed per ticket; failed and ambiguous outcomes require
review, not a new request. An unclaimed `reserved` request can be continued by
its original admin using the same request ID and amount. Other refunds on the
order must be resolved first. Admins can search Stripe for candidates and
verify an existing ticket refund; successful verification records the actor
and outcome. A missing candidate does not prove that a refund was never sent.
External refunds, disputes, concurrent external changes and monitoring still
require operator coordination; do not use this flow for live payments.
`record_ticket_refund_outcome` records refund details supplied by a trusted
server, checks their payment, amount, currency and expected version, and updates
the ticket and history transactionally. It does not verify Stripe itself. A
previously successful refund returning to an
unresolved or failed state restores the ticket even when the event is full or
another refund for that ticket has succeeded. A checked-in ticket returns to
its checked-in state. The over-capacity event will not accept new sales.
`requires_action` is recorded as pending with its Stripe status preserved.
The caller must verify the Stripe account, test/live mode, and the
refund's request-ID metadata before linking it to a reservation. It must fetch
the current refund from Stripe, serialize reconciliation for each refund, and
retry after a version conflict; webhook events alone can arrive out of order.
External Stripe refunds also require reconciliation; unlinked external refunds
are not shown in these queues.

For read-only admin order access, the ticketing service exposes
`/api/internal/admin/orders`. It requires `TICKETING_ADMIN_API_TOKEN`, a
server-only shared token of at least 32 characters. Generate a random 32-byte
token and set the same value in both services; never expose or commit it. The
main site authenticates the admin before calling these endpoints. Responses are
uncached and cursor-paginated. Ticket details omit QR tokens.

Historical orders can be copied into an isolated, view-only archive after
applying `20261205128000_archive_historical_orders.sql`. The archive retains
the original order and ticket records, including sensitive ticket tokens;
only the server role can access it, and the admin API does not expose tokens or
payment IDs. It does not create active tickets or change inventory, payments,
or the original database. The import is repeatable by source order ID. Run it
again after the old checkout stops accepting orders to capture final changes.

For the import, create a local ignored `.env.history.local` containing
`MAIN_SITE_SUPABASE_URL`, `MAIN_SITE_SUPABASE_SERVICE_ROLE_KEY`,
`TICKETING_SUPABASE_URL`, and `TICKETING_SUPABASE_SECRET_KEY` for the two
different projects. Never commit or share this file. Preview the counts first,
then run the import:

```bash
node --env-file=.env.history.local scripts/archive-historical-orders.mjs
node --env-file=.env.history.local scripts/archive-historical-orders.mjs --apply
node --env-file=.env.history.local scripts/archive-historical-orders.mjs --verify
```

The script stops if tickets have no associated order or a database request
fails, and checks the total ticket count. A failed import may have written
some orders; rerun it after resolving the error. It reports counts, not customer
data. Verification compares every archived order and ticket with its source and
requires the order counts to match. It does not write or delete records.
Importing or verifying while old orders are still changing is a snapshot, not an
ongoing synchronization. Stop the old checkout, settle outstanding webhook
events, then repeat the import and verification before considering removal of
the original data. The archive is view-only and does not replace active ticket
validation or inventory. Run the
rollback-only database test after applying the archive migration:

```bash
npx supabase db query --remote --file supabase/tests/historical_ticket_orders.sql
```

The server-only `reconcileTicketRefund` helper fetches a refund from the
configured test Stripe account and checks its `ticket_refund_id` metadata,
payment, amount, currency and test mode before recording it with the version
read before the Stripe request. Errors and version conflicts are surfaced to
the caller. The test webhook invokes it for linked refund events; external
refunds, monitoring, and recovery still require operator handling.
After applying `20261205125000_claim_ticket_refund.sql` and
`20261205126000_audit_ticket_refund_reconciliation.sql`, run the rollback-only tests:

```bash
npx supabase db query --remote --file supabase/tests/ticket_refund_ledger.sql
npx supabase db query --remote --file supabase/tests/ticket_refund_outcomes.sql
npx supabase db query --remote --file supabase/tests/ticket_refund_claim.sql
```

The optional [`event_sales.sql`](./supabase/test-data/event_sales.sql) test-data
script inserts a configuration for main-site event ID 3. It is not a migration
and should only be run against the intended ticketing project. Running it again
will fail if the event already has a configuration.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
