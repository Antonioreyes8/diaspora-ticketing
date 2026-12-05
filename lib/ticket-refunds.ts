import "server-only";
import { getStripe } from "@/lib/stripe";
import { uuidPattern } from "@/lib/admin-api";
import { verifyStripeRefund } from "@/lib/stripe-refund-verification";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

type RefundRecord = {
  id: string;
  order_id: string;
  amount: number;
  version: number;
  stripe_refund_id: string | null;
};

type OrderRecord = {
  stripe_payment_intent_id: string;
  currency: string;
};

function isRefundRecord(value: unknown): value is RefundRecord {
  return typeof value === "object" && value !== null
    && "id" in value && typeof value.id === "string"
    && "order_id" in value && typeof value.order_id === "string"
    && "amount" in value && typeof value.amount === "number"
    && Number.isSafeInteger(value.amount) && value.amount > 0
    && "version" in value && typeof value.version === "number"
    && Number.isSafeInteger(value.version) && value.version >= 0
    && "stripe_refund_id" in value
    && (value.stripe_refund_id === null || typeof value.stripe_refund_id === "string");
}

function isOrderRecord(value: unknown): value is OrderRecord {
  return typeof value === "object" && value !== null
    && "stripe_payment_intent_id" in value && typeof value.stripe_payment_intent_id === "string"
    && "currency" in value && typeof value.currency === "string";
}

export async function startTestTicketRefund(refundId: string) {
  if (!uuidPattern.test(refundId)) throw new Error("Invalid refund ID.");
  refundId = refundId.toLowerCase();
  const db = getSupabaseAdmin();
  const { data: refund, error } = await db.from("ticket_refunds")
    .select("id, order_id, amount, version, stripe_refund_id, status").eq("id", refundId).single();
  if (error || !isRefundRecord(refund) || refund.id !== refundId || refund.stripe_refund_id !== null
    || refund.status !== "reserved") {
    throw new Error("Ticket refund is not available to start; review its status.", { cause: error });
  }
  const { data: order, error: orderError } = await db.from("ticket_orders")
    .select("id, status, checkout_attempt_id, checkout_session_id, stripe_payment_intent_id, amount_total, currency")
    .eq("id", refund.order_id).single();
  if (orderError || !order || order.id !== refund.order_id || order.status !== "fulfilled"
    || typeof order.checkout_attempt_id !== "string" || !uuidPattern.test(order.checkout_attempt_id)
    || typeof order.checkout_session_id !== "string" || !/^cs_test_[A-Za-z0-9_]+$/.test(order.checkout_session_id)
    || typeof order.stripe_payment_intent_id !== "string"
    || typeof order.amount_total !== "number" || !Number.isSafeInteger(order.amount_total)
    || order.amount_total <= 0 || order.currency !== "usd") {
    throw new Error("Invalid ticket refund order.", { cause: orderError });
  }
  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(order.checkout_session_id);
  const sessionPaymentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  if (session.id !== order.checkout_session_id || session.livemode !== false || session.mode !== "payment"
    || session.status !== "complete" || session.payment_status !== "paid"
    || session.metadata?.ticket_checkout_attempt_id !== order.checkout_attempt_id
    || session.client_reference_id !== order.checkout_attempt_id
    || sessionPaymentId !== order.stripe_payment_intent_id || session.amount_total !== order.amount_total
    || session.currency !== order.currency) throw new Error("Stripe checkout does not match the refund order.");
  const payment = await stripe.paymentIntents.retrieve(order.stripe_payment_intent_id);
  const chargeId = typeof payment.latest_charge === "string" ? payment.latest_charge : payment.latest_charge?.id;
  if (payment.id !== order.stripe_payment_intent_id || payment.livemode !== false || payment.status !== "succeeded"
    || payment.currency !== order.currency || payment.amount !== order.amount_total
    || payment.amount_received !== order.amount_total || !chargeId) {
    throw new Error("Stripe payment does not match the refund order.");
  }
  const charge = await stripe.charges.retrieve(chargeId);
  const chargePaymentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
  if (charge.id !== chargeId || chargePaymentId !== payment.id || charge.livemode !== false
    || charge.status !== "succeeded" || !charge.paid || charge.disputed || charge.currency !== order.currency
    || charge.amount !== order.amount_total || charge.amount_captured !== order.amount_total) {
    throw new Error("Stripe charge does not match the refund order.");
  }

  const recorded = new Map<string, { id: string; amount: number; status: string }>();
  for (let offset = 0; ; offset += 500) {
    const { data: rows, error: rowsError } = await db.from("ticket_refunds")
      .select("id, amount, status, stripe_refund_id, stripe_status").eq("order_id", refund.order_id)
      .order("id").range(offset, offset + 499);
    if (rowsError || !Array.isArray(rows)) throw new Error("Could not load recorded refunds.", { cause: rowsError });
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || !uuidPattern.test(row.id)
        || typeof row.amount !== "number" || !Number.isSafeInteger(row.amount) || row.amount <= 0
        || typeof row.status !== "string" || (row.stripe_refund_id !== null && typeof row.stripe_refund_id !== "string")
        || (row.stripe_status !== null && typeof row.stripe_status !== "string")) {
        throw new Error("Invalid recorded refund.");
      }
      if (row.id === refundId || row.status === "reserved") continue;
      if (row.status === "unknown" || row.status === "pending") {
        throw new Error("Another ticket refund requires review.");
      }
      if (row.stripe_refund_id === null || row.stripe_status === null
        || !["succeeded", "failed", "canceled"].includes(row.status)
        || row.stripe_status !== row.status || recorded.has(row.stripe_refund_id)) {
        throw new Error("Recorded ticket refund requires review.");
      }
      recorded.set(row.stripe_refund_id, { id: row.id, amount: row.amount, status: row.stripe_status });
    }
    if (rows.length < 500) break;
  }
  const seen = new Set<string>();
  let succeeded = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await stripe.refunds.list({
      payment_intent: payment.id, limit: 100, ...(cursor ? { starting_after: cursor } : {}),
    });
    for (const candidate of page.data) {
      const expected = recorded.get(candidate.id);
      const candidatePayment = typeof candidate.payment_intent === "string"
        ? candidate.payment_intent : candidate.payment_intent?.id;
      if (!expected || seen.has(candidate.id) || candidate.metadata?.ticket_refund_id !== expected.id
        || candidatePayment !== payment.id || candidate.amount !== expected.amount
        || candidate.currency !== order.currency || candidate.status !== expected.status) {
        throw new Error("Stripe refunds require manual reconciliation.");
      }
      seen.add(candidate.id);
      if (candidate.status === "succeeded") succeeded += candidate.amount;
    }
    if (!page.has_more) break;
    const next = page.data.at(-1)?.id;
    if (!next || next === cursor) throw new Error("Invalid Stripe refund pagination.");
    cursor = next;
  }
  if (seen.size !== recorded.size || charge.amount_refunded !== succeeded
    || refund.amount > order.amount_total - succeeded) {
    throw new Error("Stripe refund balance requires manual reconciliation.");
  }
  const { data: claimed, error: claimError } = await db.rpc("claim_ticket_refund", { p_refund_id: refund.id });
  if (claimError || claimed !== "claimed") {
    throw new Error("Ticket refund was not claimed; review its status.", { cause: claimError });
  }
  let created;
  try {
    created = await stripe.refunds.create({
      payment_intent: payment.id, amount: refund.amount, metadata: { ticket_refund_id: refund.id },
    }, { idempotencyKey: `ticket-refund-${refund.id}`, maxNetworkRetries: 0 });
  } catch (cause) {
    throw new Error("Stripe ticket refund outcome is unknown; review before retrying.", { cause });
  }
  if (!/^re_[A-Za-z0-9_]+$/.test(created.id)) throw new Error("Invalid Stripe refund ID; review before retrying.");
  return reconcileTicketRefund(refund.id, created.id);
}

export async function reconcileTicketRefund(refundId: string, stripeRefundId: string) {
  return reconcileRefund(refundId, stripeRefundId);
}

async function loadAdminRefund(orderId: string, ticketId: string, refundId: string) {
  if (![orderId, ticketId, refundId].every((id) => uuidPattern.test(id))) throw new Error("Invalid refund identifiers.");
  const db = getSupabaseAdmin();
  const { data: refund, error } = await db.from("ticket_refunds")
    .select("id, order_id, ticket_id, amount").eq("id", refundId.toLowerCase()).maybeSingle();
  if (error || !refund || refund.id !== refundId.toLowerCase() || refund.order_id !== orderId.toLowerCase()
    || refund.ticket_id !== ticketId.toLowerCase() || typeof refund.amount !== "number"
    || !Number.isSafeInteger(refund.amount) || refund.amount <= 0) {
    throw new Error("Refund does not belong to this order and ticket.", { cause: error });
  }
  const { data: order, error: orderError } = await db.from("ticket_orders")
    .select("stripe_payment_intent_id, currency").eq("id", orderId.toLowerCase()).single();
  if (orderError || !isOrderRecord(order)) throw new Error("Could not load refund order.", { cause: orderError });
  return { refund, order };
}

export async function findTicketRefundCandidates(orderId: string, ticketId: string, refundId: string, cursor: string | null) {
  if (cursor !== null && !/^re_[A-Za-z0-9_]+$/.test(cursor)) throw new Error("Invalid refund cursor.");
  const { refund, order } = await loadAdminRefund(orderId, ticketId, refundId);
  const stripe = getStripe();
  const payment = await stripe.paymentIntents.retrieve(order.stripe_payment_intent_id);
  if (payment.id !== order.stripe_payment_intent_id || payment.livemode !== false || payment.currency !== order.currency) {
    throw new Error("Stripe payment does not match the refund order.");
  }
  const page = await stripe.refunds.list({
    payment_intent: payment.id, limit: 100, ...(cursor ? { starting_after: cursor } : {}),
  });
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const candidate of page.data) {
    if (!/^re_[A-Za-z0-9_]+$/.test(candidate.id) || seen.has(candidate.id)) throw new Error("Invalid Stripe refund list.");
    seen.add(candidate.id);
    const paymentId = typeof candidate.payment_intent === "string" ? candidate.payment_intent : candidate.payment_intent?.id;
    if (candidate.metadata?.ticket_refund_id === refund.id && paymentId === payment.id
      && candidate.amount === refund.amount && candidate.currency === order.currency) candidates.push(candidate.id);
  }
  const nextCursor = page.has_more ? page.data.at(-1)?.id : null;
  if (page.has_more && (!nextCursor || nextCursor === cursor)) throw new Error("Invalid Stripe refund pagination.");
  return { candidates, nextCursor: nextCursor ?? null };
}

export async function adminReconcileTicketRefund(
  orderId: string, ticketId: string, refundId: string, stripeRefundId: string, actorId: string,
) {
  if (!uuidPattern.test(actorId) || !/^re_[A-Za-z0-9_]+$/.test(stripeRefundId)) throw new Error("Invalid reconciliation identifiers.");
  await loadAdminRefund(orderId, ticketId, refundId);
  return reconcileRefund(refundId.toLowerCase(), stripeRefundId, {
    orderId: orderId.toLowerCase(), ticketId: ticketId.toLowerCase(), actorId: actorId.toLowerCase(),
  });
}

async function reconcileRefund(
  refundId: string, stripeRefundId: string,
  admin?: { orderId: string; ticketId: string; actorId: string },
) {
  if (!refundId.trim() || !stripeRefundId.trim()) {
    throw new Error("Refund identifiers are required.");
  }

  const supabase = getSupabaseAdmin();
  const { data: refund, error: refundError } = await supabase
    .from("ticket_refunds")
    .select("id, order_id, amount, version, stripe_refund_id")
    .eq("id", refundId)
    .single();

  if (refundError) {
    throw new Error("Could not load the ticket refund.", { cause: refundError });
  }
  if (!isRefundRecord(refund) || refund.id !== refundId) {
    throw new Error("Invalid ticket refund record.");
  }
  if (refund.stripe_refund_id !== null && refund.stripe_refund_id !== stripeRefundId) {
    throw new Error("Stripe refund ID does not match the ticket refund.");
  }

  const { data: order, error: orderError } = await supabase
    .from("ticket_orders")
    .select("stripe_payment_intent_id, currency")
    .eq("id", refund.order_id)
    .single();

  if (orderError) {
    throw new Error("Could not load the refund order.", { cause: orderError });
  }
  if (!isOrderRecord(order)) {
    throw new Error("Invalid refund order record.");
  }

  const stripe = getStripe();
  const { stripeRefund, paymentIntentId, status } = await verifyStripeRefund(stripe, stripeRefundId, {
    id: refund.id,
    paymentIntentId: order.stripe_payment_intent_id,
    amount: refund.amount,
    currency: order.currency,
    metadataKey: "ticket_refund_id",
    description: "ticket refund",
  });

  const { data: result, error: outcomeError } = await supabase.rpc(
    admin ? "admin_reconcile_ticket_refund" : "record_ticket_refund_outcome",
    {
      p_refund_id: refund.id,
      p_expected_version: refund.version,
      p_stripe_refund_id: stripeRefund.id,
      p_payment_intent_id: paymentIntentId,
      p_amount: stripeRefund.amount,
      p_currency: stripeRefund.currency,
      p_stripe_status: status,
      ...(admin ? { p_order_id: admin.orderId, p_ticket_id: admin.ticketId, p_actor_id: admin.actorId } : {}),
    },
  );
  if (outcomeError) {
    throw new Error("Could not record the refund outcome; reconcile again.", { cause: outcomeError });
  }
  if (result !== "updated" && result !== "already_current") {
    throw new Error("Unexpected refund outcome result.");
  }
  return result;
}
