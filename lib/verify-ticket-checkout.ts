import "server-only";
import { uuidPattern } from "@/lib/admin-api";
import { loadCheckoutItems } from "@/lib/checkout-attempt-items";
import { getStripe } from "@/lib/stripe";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { isTicketCheckoutSessionId, ticketingMode } from "@/lib/ticketing-mode";
import { verifyRefundsForEmail } from "@/lib/verify-refunds-for-email";

export async function verifyTicketCheckout(attemptId: string, sessionId: string, resendOrderId?: string) {
  if (!uuidPattern.test(attemptId) || !isTicketCheckoutSessionId(sessionId)) {
    throw new Error("Invalid checkout identifiers.");
  }
  attemptId = attemptId.toLowerCase();
  const db = getSupabaseAdmin();
  const { data: attempt, error: attemptError } = await db.from("checkout_attempts")
    .select("id, stripe_checkout_session_id").eq("id", attemptId).single();
  if (attemptError) throw new Error("Could not load checkout attempt.", { cause: attemptError });
  if (!attempt || attempt.id !== attemptId || attempt.stripe_checkout_session_id !== sessionId) {
    throw new Error("Checkout session is not bound to the attempt.");
  }
  const { items, subtotal } = await loadCheckoutItems(db, attemptId);

  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  const details = session.total_details;
  if (session.id !== sessionId || session.livemode !== (ticketingMode() === "live") || session.mode !== "payment"
    || session.status !== "complete" || session.currency !== "usd"
    || session.metadata?.ticket_checkout_attempt_id !== attemptId
    || session.client_reference_id !== attemptId || session.amount_subtotal !== subtotal
    || typeof session.amount_total !== "number" || !Number.isSafeInteger(session.amount_total)
    || session.amount_total < 0 || !details
    || !Number.isSafeInteger(details.amount_discount) || details.amount_discount < 0
    || details.amount_tax !== 0 || details.amount_shipping !== 0
    || session.amount_total + details.amount_discount !== subtotal) {
    throw new Error("Stripe checkout does not match the ticket attempt.");
  }

  const lineItems = await stripe.checkout.sessions.listLineItems(sessionId, {
    limit: 100,
    expand: ["data.price.product"],
  });
  if (lineItems.has_more || lineItems.data.length !== items.size) {
    throw new Error("Stripe line items do not match the ticket attempt.");
  }
  const seen = new Set<number>();
  for (const line of lineItems.data) {
    const product = line.price?.product;
    const eventId = typeof product === "object" && product !== null
      && "metadata" in product ? product.metadata?.ticket_event_id : null;
    const id = typeof eventId === "string" && /^[1-9][0-9]*$/.test(eventId) ? Number(eventId) : NaN;
    const item = items.get(id);
    if (!Number.isSafeInteger(id) || !item || seen.has(id)
      || line.quantity !== item.quantity || line.currency !== "usd"
      || line.price?.currency !== "usd" || line.price?.unit_amount !== item.unit_price_usd_cents
      || line.price?.type !== "one_time"
      || line.amount_subtotal !== item.quantity * item.unit_price_usd_cents) {
      throw new Error("Stripe line items do not match the ticket attempt.");
    }
    seen.add(id);
  }

  const email = (session.customer_details?.email ?? session.customer_email)?.trim().toLowerCase();
  const firstNames = session.custom_fields.filter((field) => field.key === "first_name");
  const lastNames = session.custom_fields.filter((field) => field.key === "last_name");
  const firstName = firstNames.length === 1 && firstNames[0].type === "text"
    ? firstNames[0].text?.value?.trim() : null;
  const lastName = lastNames.length === 1 && lastNames[0].type === "text"
    ? lastNames[0].text?.value?.trim() : null;
  if (!email || !firstName || !lastName) throw new Error("Stripe checkout is missing buyer details.");

  const paymentId = typeof session.payment_intent === "string"
    ? session.payment_intent : session.payment_intent?.id ?? null;
  let refundedTicketIds: string[] = [];
  if (session.amount_total === 0) {
    if (!["paid", "no_payment_required"].includes(session.payment_status) || paymentId !== null) {
      throw new Error("Stripe checkout payment is not verified.");
    }
  } else {
    if (session.payment_status !== "paid" || !paymentId) {
      throw new Error("Stripe checkout payment is not verified.");
    }
    const payment = await stripe.paymentIntents.retrieve(paymentId);
    if (payment.id !== paymentId || payment.livemode !== (ticketingMode() === "live") || payment.status !== "succeeded"
      || payment.currency !== "usd" || payment.amount !== session.amount_total
      || payment.amount_received !== session.amount_total) {
      throw new Error("Stripe checkout payment is not verified.");
    }
    const chargeId = typeof payment.latest_charge === "string"
      ? payment.latest_charge : payment.latest_charge?.id;
    if (!chargeId) throw new Error("Stripe checkout payment is not verified.");
    const charge = await stripe.charges.retrieve(chargeId);
    const chargePaymentId = typeof charge.payment_intent === "string"
      ? charge.payment_intent : charge.payment_intent?.id;
    if (charge.id !== chargeId || chargePaymentId !== paymentId || charge.livemode !== (ticketingMode() === "live")
      || charge.status !== "succeeded" || !charge.paid || charge.currency !== "usd"
      || charge.amount !== session.amount_total || charge.amount_captured !== session.amount_total
      || charge.disputed || (!resendOrderId && (charge.amount_refunded !== 0 || charge.refunded))) {
      throw new Error("Stripe checkout payment is not verified.");
    }
    if (resendOrderId) {
      refundedTicketIds = await verifyRefundsForEmail(resendOrderId, attemptId, paymentId, charge.amount_refunded);
    }
  }
  return {
    attemptId, sessionId, paymentIntentId: paymentId, email, firstName, lastName,
    amountTotal: session.amount_total, currency: "usd" as const,
    ...(resendOrderId ? { refundedTicketIds } : {}),
  };
}
