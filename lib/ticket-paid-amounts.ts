import "server-only";
import { uuidPattern } from "@/lib/admin-api";
import { loadCheckoutItems } from "@/lib/checkout-attempt-items";
import { getStripe } from "@/lib/stripe";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { isTicketCheckoutSessionId, ticketingMode } from "@/lib/ticketing-mode";

type PaidLine = { eventId: number; quantity: number; total: number };

export function allocateTicketAmounts(lines: PaidLine[]) {
  const amounts = new Map<number, { first: number; quantity: number; each: number; remainder: number }>();
  let first = 1;
  for (const line of [...lines].sort((a, b) => a.eventId - b.eventId)) {
    if (!Number.isSafeInteger(line.eventId) || line.eventId <= 0 || amounts.has(line.eventId)
      || !Number.isSafeInteger(line.quantity) || line.quantity <= 0
      || !Number.isSafeInteger(line.total) || line.total < 0
      || !Number.isSafeInteger(first + line.quantity)) {
      throw new Error("Invalid ticket payment allocation.");
    }
    amounts.set(line.eventId, {
      first, quantity: line.quantity, each: Math.floor(line.total / line.quantity),
      remainder: line.total % line.quantity,
    });
    first += line.quantity;
  }
  return {
    quantity: first - 1,
    amountFor(eventId: number, number: number | null) {
      const line = amounts.get(eventId);
      if (!line || number === null || !Number.isSafeInteger(number)
        || number < line.first || number >= line.first + line.quantity) {
        throw new Error("Ticket does not match the checkout allocation.");
      }
      return line.each + (number - line.first < line.remainder ? 1 : 0);
    },
  };
}

export async function loadTicketPaidAmounts(orderId: string) {
  if (!uuidPattern.test(orderId)) throw new Error("Invalid ticket order ID.");
  orderId = orderId.toLowerCase();
  const db = getSupabaseAdmin();
  const { data: order, error } = await db.from("ticket_orders")
    .select("id, status, checkout_attempt_id, checkout_session_id, stripe_payment_intent_id, quantity, amount_total, currency")
    .eq("id", orderId).single();
  if (error || !order || order.id !== orderId || order.status !== "fulfilled"
    || typeof order.checkout_attempt_id !== "string" || !uuidPattern.test(order.checkout_attempt_id)
    || typeof order.checkout_session_id !== "string" || !isTicketCheckoutSessionId(order.checkout_session_id)
    || typeof order.quantity !== "number" || !Number.isSafeInteger(order.quantity) || order.quantity <= 0
    || typeof order.amount_total !== "number" || !Number.isSafeInteger(order.amount_total) || order.amount_total < 0
    || order.currency !== "usd") {
    throw new Error("Invalid ticket payment order.", { cause: error });
  }
  const { data: attempt, error: attemptError } = await db.from("checkout_attempts")
    .select("id, stripe_checkout_session_id").eq("id", order.checkout_attempt_id).single();
  if (attemptError || !attempt || attempt.id !== order.checkout_attempt_id
    || attempt.stripe_checkout_session_id !== order.checkout_session_id) {
    throw new Error("Checkout session is not bound to the order.", { cause: attemptError });
  }
  const { items, subtotal } = await loadCheckoutItems(db, order.checkout_attempt_id);
  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(order.checkout_session_id);
  const paymentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;
  const details = session.total_details;
  if (session.id !== order.checkout_session_id || session.livemode !== (ticketingMode() === "live")
    || session.mode !== "payment" || session.status !== "complete" || session.currency !== "usd"
    || session.metadata?.ticket_checkout_attempt_id !== order.checkout_attempt_id
    || session.client_reference_id !== order.checkout_attempt_id || session.amount_subtotal !== subtotal
    || session.amount_total !== order.amount_total || paymentId !== order.stripe_payment_intent_id
    || !details || !Number.isSafeInteger(details.amount_discount) || details.amount_discount < 0
    || details.amount_tax !== 0 || details.amount_shipping !== 0
    || order.amount_total + details.amount_discount !== subtotal
    || (order.amount_total > 0 && (session.payment_status !== "paid" || !paymentId))
    || (order.amount_total === 0 && (!["paid", "no_payment_required"].includes(session.payment_status) || paymentId !== null))) {
    throw new Error("Stripe checkout does not match the ticket order.");
  }
  const page = await stripe.checkout.sessions.listLineItems(session.id, { limit: 100, expand: ["data.price.product"] });
  if (page.has_more || page.data.length !== items.size) throw new Error("Stripe line items do not match the ticket order.");
  const lines: PaidLine[] = [];
  let total = 0;
  const seen = new Set<number>();
  for (const line of page.data) {
    const product = line.price?.product;
    const eventId = typeof product === "object" && product !== null && "metadata" in product
      ? product.metadata?.ticket_event_id : null;
    const id = typeof eventId === "string" && /^[1-9][0-9]*$/.test(eventId) ? Number(eventId) : NaN;
    const item = items.get(id);
    if (!Number.isSafeInteger(id) || !item || seen.has(id)
      || line.quantity !== item.quantity || line.currency !== "usd" || line.price?.currency !== "usd"
      || line.price?.unit_amount !== item.unit_price_usd_cents || line.price?.type !== "one_time"
      || line.amount_subtotal !== item.quantity * item.unit_price_usd_cents
      || !Number.isSafeInteger(line.amount_total) || line.amount_total < 0
      || !Number.isSafeInteger(line.amount_discount) || line.amount_discount < 0
      || line.amount_tax !== 0 || line.amount_total + line.amount_discount !== line.amount_subtotal
      || !Number.isSafeInteger(total + line.amount_total)) {
      throw new Error("Stripe line items do not match the ticket order.");
    }
    seen.add(id);
    total += line.amount_total;
    lines.push({ eventId: id, quantity: item.quantity, total: line.amount_total });
  }
  const allocation = allocateTicketAmounts(lines);
  if (total !== order.amount_total || allocation.quantity !== order.quantity) {
    throw new Error("Stripe line totals do not match the ticket order.");
  }
  return allocation;
}
