# Diaspora ticketing

This is a separate ticketing service. Live mode requires an explicit rollout
and is disabled by default. The main site's old checkout is retired; its
existing Stripe webhook remains the entry point for ticketing events.

## Local development

Install dependencies and run `npm run dev`. The service needs these settings in
an ignored local environment file:

- `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, and
  `SUPABASE_SECRET_KEY`: the separate ticketing Supabase project.
- `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`: credentials for the selected
  Stripe mode. Never share them or use live credentials in local test mode.
- `MAIN_SITE_URL` and `TICKETING_SITE_URL`: the main site origin and the public
  ticket store URL (`https://thediasporaproject.org/ticketing` in production).
- `RESEND_API_KEY` and `RESEND_FROM_EMAIL`: ticket and sold-out emails. The
  API key must also be able to retrieve emails for verification.
- `TICKETING_ADMIN_API_TOKEN`: a server-only shared token of at least 32
  characters, set to the same value in the main site.

Never commit or share credentials. Checkout and fulfillment are disabled unless
`TEST_TICKET_CHECKOUT_ENABLED=true` and
`TEST_TICKET_FULFILLMENT_ENABLED=true`; use them only for a controlled test.
The main site's `/api/tickets/webhook` forwards new ticket events to this
service. Both services must use the same Stripe webhook signing secret. A
successful simulated test is not a substitute for testing actual Stripe webhook
delivery and recovery.
For local testing, start the main site in development with
`TICKETING_SERVICE_URL` set to the local ticketing app's origin. Its `/tickets`
redirect opens the local storefront at `/ticketing`.
The storefront's home link uses `MAIN_SITE_URL` in development.
The main site's old ticket pages and checkout are retired. Legacy checkout
events are acknowledged without fulfillment.

## Live rollout

Live sales are not ready just because a live key is configured. Apply the
matching database migration and deploy the app with live checkout disabled.
Configure a live Stripe webhook and its signing secret, and verify ticket email,
payment and refund recovery before enabling purchases. Set
`TICKETING_PAYMENT_MODE=live` and use the separate
`LIVE_TICKET_FULFILLMENT_ENABLED` and `LIVE_TICKET_CHECKOUT_ENABLED` flags;
both must be `true` for checkout. Live and test credentials, sessions and
events must match the selected mode. Never switch modes while sessions or
refunds in the previous mode still need processing.

The database blocks live checkout for an event with test checkout history or
archived legacy tickets, and blocks test checkout for events with live checkout
history. Do not remove historical records to bypass this safeguard. Refresh and
verify the historical archive only after old checkout sessions and webhooks
have settled. Transferring legacy tickets and inventory safely requires further
work. Create separate events for test and live sales.

An event's `capacity` limits its total tickets, rather than a per-order limit;
the existing `max_tickets_per_order` column is retained for historical
compatibility but is no longer used for new checkouts. A null capacity is
unlimited. Availability is checked again after payment.
The storefront displays sold-out events and refreshes remaining availability
periodically. Tickets are not reserved in the cart, so availability can still
change before checkout or payment; the server makes the final capacity checks.

Run `npm test`, `npm run lint`, and `npm run build` to validate changes. The
rollback-only database checks are in [`supabase/tests`](./supabase/tests).

## Database migrations

Migrations in [`supabase/migrations`](./supabase/migrations) belong **only** to
the ticketing Supabase project. Review and back up the target before applying
them. If `event_sales` was created manually, reconcile its schema and migration
history before pushing the initial migration. The optional
[`event_sales.sql`](./supabase/test-data/event_sales.sql) is test data, not a
migration.

Stop checkout, webhook processing, and admin retries; wait for in-flight work to
finish. Apply the migrations, deploy the matching app, and only then restart.
Older app versions depend on tables these migrations remove. The sold-out retry
migration refuses to proceed while a retry is pending: investigate its provider
outcome rather than assuming it was never sent. Refund ID or Stripe ID collisions
also stop consolidation instead of overwriting history.

With the Supabase CLI already linked to the **ticketing** project, preview and
apply pending migrations:

```bash
npx supabase db push --remote --dry-run --skip-vault
npx supabase db push --remote --skip-vault
```

The consolidated schema has eight tables: sales configuration, checkout
attempts and their items, orders, tickets, a refund ledger, email attempts, and
the historical archive. Status and reconciliation histories remain on their
associated records. The refund ledger is read-only to the service role except
through its trusted database functions.

## Operating and recovery

- The order dashboard has filters for email and sold-out refund issues.
  Successful provider acceptance is not proof of email delivery.
- A superadmin can resend an accepted or definitively failed ticket email.
  Refunded tickets are excluded after the service verifies their Stripe refunds;
  pending or unknown email or refund outcomes block resends. Find the email ID in Resend and enter it on
  the order for verification; missing provider records do not prove failure.
  Resend idempotency keys expire after 24 hours, so do not blindly repeat an
  ambiguous request.
- A sold-out order issues no tickets and reserves one refund of the paid total;
  a free order needs no refund. Sold-out notifications are not automatically
  resent. Contact the buyer manually if a notice is confirmed failed; check the
  provider first for pending or unknown outcomes.
- Superadmins can refund an individual ticket for its verified share of the
  actual payment, including discounts. Line-item totals are divided evenly,
  with remainder cents assigned to the lowest ticket numbers first. A ticket
  with a zero paid share cannot be refunded.
  A successful refund invalidates the ticket even when partial. Failed or
  ambiguous requests need review, not a new refund. An unclaimed reservation
  can be continued by its original admin with the same request ID and amount.
  Previously successful refunds can reopen; a reversed success restores the
  ticket's previous valid status even if that makes the event over capacity.
- For a refund needing review, find its ID in Stripe and enter it on the order.
  The service verifies the provider record before updating the ledger. Missing
  refunds do not prove an attempt was never sent. External refunds, disputes,
  concurrent provider changes, and unresolved outcomes require manual
  coordination. There are no automatic monitoring emails.

Checkout requests retain their original Stripe parameters and idempotency key.
Do not blindly replace an ambiguous request. An unbound request with 31 minutes
or less remaining needs manual review. Open Stripe sessions are not
automatically expired when an event changes or is removed; address that before
enabling checkout. Fulfillment checks capacity again after payment.

## Historical orders and cutover

The historical archive is **view-only**: it does not transfer active tickets or
inventory. It contains sensitive source records and is accessible only to the
server. To refresh and verify it, create an ignored `.env.history.local` with
`MAIN_SITE_SUPABASE_URL`, `MAIN_SITE_SUPABASE_SERVICE_ROLE_KEY`,
`TICKETING_SUPABASE_URL`, and `TICKETING_SUPABASE_SECRET_KEY`, then run:

```bash
node --env-file=.env.history.local scripts/archive-historical-orders.mjs
node --env-file=.env.history.local scripts/archive-historical-orders.mjs --apply
node --env-file=.env.history.local scripts/archive-historical-orders.mjs --verify
```

The first command previews; the second writes to the ticketing archive; the
third compares it to the source. Deploy the main site's retired-fulfillment
code and verify the archive again before removing the source tables. The archive
does not transfer active tickets or inventory, and legacy checkouts are no longer
fulfilled. After the source tables are removed, the verification script can no
longer compare them.
