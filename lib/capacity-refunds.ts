import "server-only";
import { uuidPattern } from "@/lib/admin-api";
import { getStripe } from "@/lib/stripe";
import { verifyStripeRefund } from "@/lib/stripe-refund-verification";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

type CapacityRefund = {
  id: string;
  payment_intent_id: string;
  amount: number;
  currency: string;
  version: number;
  stripe_refund_id: string | null;
  status: string;
};

function isCapacityRefund(value: unknown): value is CapacityRefund {
  return typeof value === "object" && value !== null
    && "id" in value && typeof value.id === "string"
    && "payment_intent_id" in value && typeof value.payment_intent_id === "string"
    && value.payment_intent_id.trim().length > 0
    && "amount" in value && typeof value.amount === "number"
    && Number.isSafeInteger(value.amount) && value.amount > 0
    && "currency" in value && value.currency === "usd"
    && "version" in value && typeof value.version === "number"
    && Number.isSafeInteger(value.version) && value.version >= 0
    && "status" in value && typeof value.status === "string"
    && ["reserved", "pending", "unknown", "succeeded", "failed", "canceled"].includes(value.status)
    && "stripe_refund_id" in value
    && (value.stripe_refund_id === null || typeof value.stripe_refund_id === "string");
}

async function loadCapacityRefund(db: ReturnType<typeof getSupabaseAdmin>, refundId: string) {
  const { data: refund, error } = await db.from("capacity_refunds")
    .select("id, payment_intent_id, amount, currency, version, stripe_refund_id, status")
    .eq("id", refundId).single();
  if (error) throw new Error("Could not load the capacity refund.", { cause: error });
  if (!isCapacityRefund(refund) || refund.id !== refundId) {
    throw new Error("Invalid capacity refund record.");
  }
  return refund;
}

async function loadCapacityPayment(stripe: ReturnType<typeof getStripe>, refund: CapacityRefund) {
  const payment = await stripe.paymentIntents.retrieve(refund.payment_intent_id);
  if (payment.id !== refund.payment_intent_id || payment.livemode !== false
    || payment.status !== "succeeded" || payment.currency !== refund.currency
    || payment.amount !== refund.amount || payment.amount_received !== refund.amount) {
    throw new Error("Stripe payment does not match the capacity refund.");
  }
  return payment;
}

export async function findCapacityRefundCandidates(refundId: string, cursor: string | null) {
  if (!uuidPattern.test(refundId) || (cursor !== null && !/^re_[A-Za-z0-9_]+$/.test(cursor))) {
    throw new Error("Invalid capacity refund search.");
  }
  refundId = refundId.toLowerCase();
  const refund = await loadCapacityRefund(getSupabaseAdmin(), refundId);
  const stripe = getStripe();
  await loadCapacityPayment(stripe, refund);
  const page = await stripe.refunds.list({
    payment_intent: refund.payment_intent_id,
    limit: 100,
    ...(cursor ? { starting_after: cursor } : {}),
  });
  if (page.data.length > 100) throw new Error("Invalid Stripe refund list.");
  const ids = new Set<string>();
  const candidates: string[] = [];
  for (const candidate of page.data) {
    if (!/^re_[A-Za-z0-9_]+$/.test(candidate.id) || ids.has(candidate.id)) {
      throw new Error("Invalid Stripe refund list.");
    }
    ids.add(candidate.id);
    const paymentId = typeof candidate.payment_intent === "string"
      ? candidate.payment_intent : candidate.payment_intent?.id;
    if (candidate.metadata?.capacity_refund_id === refund.id
      && paymentId === refund.payment_intent_id && candidate.amount === refund.amount
      && candidate.currency === refund.currency) {
      candidates.push(candidate.id);
    }
  }
  const nextCursor = page.has_more ? page.data.at(-1)?.id : null;
  if (page.has_more && (!nextCursor || nextCursor === cursor)) {
    throw new Error("Invalid Stripe refund pagination.");
  }
  return { candidates, nextCursor: nextCursor ?? null };
}

export async function reconcileCapacityRefund(refundId: string, stripeRefundId: string) {
  if (!uuidPattern.test(refundId) || !/^re_[A-Za-z0-9_]+$/.test(stripeRefundId)) {
    throw new Error("Invalid capacity refund identifiers.");
  }
  refundId = refundId.toLowerCase();
  const db = getSupabaseAdmin();
  const refund = await loadCapacityRefund(db, refundId);
  const { stripeRefund, paymentIntentId, status } = await verifyCapacityRefund(refund, stripeRefundId);
  const { data: result, error: outcomeError } = await db.rpc("record_capacity_refund_outcome", {
    p_refund_id: refund.id,
    p_expected_version: refund.version,
    p_stripe_refund_id: stripeRefund.id,
    p_payment_intent_id: paymentIntentId,
    p_amount: stripeRefund.amount,
    p_currency: stripeRefund.currency,
    p_stripe_status: status,
  });
  if (outcomeError) {
    throw new Error("Could not record the capacity refund outcome; reconcile again.", { cause: outcomeError });
  }
  if (result !== "updated" && result !== "already_current") {
    throw new Error("Unexpected capacity refund outcome result.");
  }
  return result;
}

async function verifyCapacityRefund(refund: CapacityRefund, stripeRefundId: string) {
  if (refund.stripe_refund_id !== null && refund.stripe_refund_id !== stripeRefundId) {
    throw new Error("Stripe refund ID does not match the capacity refund.");
  }
  return verifyStripeRefund(getStripe(), stripeRefundId, {
    id: refund.id,
    paymentIntentId: refund.payment_intent_id,
    amount: refund.amount,
    currency: refund.currency,
    metadataKey: "capacity_refund_id",
    description: "capacity refund",
    requireFullPayment: true,
  });
}

export async function adminReconcileCapacityRefund(orderId: string, refundId: string, stripeRefundId: string, actorId: string) {
  if (![orderId, refundId, actorId].every((id) => uuidPattern.test(id))
    || !/^re_[A-Za-z0-9_]+$/.test(stripeRefundId)) {
    throw new Error("Invalid capacity refund reconciliation identifiers.");
  }
  orderId = orderId.toLowerCase();
  refundId = refundId.toLowerCase();
  const db = getSupabaseAdmin();
  const { data: association, error } = await db.from("capacity_refunds")
    .select("id, order_id").eq("id", refundId).maybeSingle();
  if (error || !association || association.id !== refundId || association.order_id !== orderId) {
    throw new Error("Capacity refund does not belong to the order.", { cause: error });
  }
  const refund = await loadCapacityRefund(db, refundId);
  const { stripeRefund, paymentIntentId, status } = await verifyCapacityRefund(refund, stripeRefundId);
  const { data: result, error: outcomeError } = await db.rpc("admin_reconcile_capacity_refund", {
    p_order_id: orderId,
    p_refund_id: refund.id,
    p_expected_version: refund.version,
    p_stripe_refund_id: stripeRefund.id,
    p_payment_intent_id: paymentIntentId,
    p_amount: stripeRefund.amount,
    p_currency: stripeRefund.currency,
    p_stripe_status: status,
    p_actor_id: actorId.toLowerCase(),
  });
  if (outcomeError) {
    throw new Error("Could not record the capacity refund outcome; reconcile again.", { cause: outcomeError });
  }
  if (result !== "updated" && result !== "already_current") {
    throw new Error("Unexpected capacity refund outcome result.");
  }
  return result;
}

export async function startTestCapacityRefund(refundId: string) {
  if (!uuidPattern.test(refundId)) throw new Error("Invalid capacity refund ID.");
  refundId = refundId.toLowerCase();
  const stripe = getStripe();
  const db = getSupabaseAdmin();
  const refund = await loadCapacityRefund(db, refundId);
  if (refund.status !== "reserved" || refund.stripe_refund_id !== null) {
    throw new Error("Capacity refund already started; reconcile it instead.");
  }
  const payment = await loadCapacityPayment(stripe, refund);
  const chargeId = typeof payment.latest_charge === "string" ? payment.latest_charge : payment.latest_charge?.id;
  if (!chargeId) throw new Error("Stripe payment has no charge.");
  const charge = await stripe.charges.retrieve(chargeId);
  const chargePaymentId = typeof charge.payment_intent === "string"
    ? charge.payment_intent : charge.payment_intent?.id;
  if (charge.id !== chargeId || charge.livemode !== false || chargePaymentId !== payment.id
    || charge.status !== "succeeded" || !charge.paid || charge.currency !== refund.currency
    || charge.amount !== refund.amount || charge.amount_captured !== refund.amount
    || charge.amount_refunded !== 0 || charge.refunded || charge.disputed) {
    throw new Error("Stripe charge is not eligible for the full capacity refund.");
  }
  const existing = await stripe.refunds.list({ payment_intent: payment.id, limit: 1 });
  if (existing.data.length > 0 || existing.has_more) {
    throw new Error("Stripe payment has existing refunds; manual reconciliation is required.");
  }

  const { data: claimed, error } = await db.rpc("claim_capacity_refund", { p_refund_id: refund.id });
  if (error) throw new Error("Could not claim the capacity refund; reconcile before retrying.", { cause: error });
  if (claimed !== "claimed") {
    if (claimed === "already_started") throw new Error("Capacity refund already started; reconcile it instead.");
    throw new Error("Unexpected capacity refund claim result.");
  }
  let created;
  try {
    created = await stripe.refunds.create({
      payment_intent: refund.payment_intent_id,
      amount: refund.amount,
      metadata: { capacity_refund_id: refund.id },
    }, {
      idempotencyKey: `capacity-refund-${refund.id}`,
      maxNetworkRetries: 0,
    });
  } catch (cause) {
    throw new Error("Stripe refund creation outcome is unknown; reconcile before retrying.", { cause });
  }
  if (!/^re_[A-Za-z0-9_]+$/.test(created.id)) {
    throw new Error("Stripe returned an invalid refund ID; manual reconciliation is required.");
  }
  try {
    return await reconcileCapacityRefund(refund.id, created.id);
  } catch (cause) {
    throw new Error(`Could not reconcile Stripe refund ${created.id}; reconcile it again.`, { cause });
  }
}
