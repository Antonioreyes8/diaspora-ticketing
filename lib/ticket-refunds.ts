import "server-only";
import { getStripe } from "@/lib/stripe";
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

export async function reconcileTicketRefund(refundId: string, stripeRefundId: string) {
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
    "record_ticket_refund_outcome",
    {
      p_refund_id: refund.id,
      p_expected_version: refund.version,
      p_stripe_refund_id: stripeRefund.id,
      p_payment_intent_id: paymentIntentId,
      p_amount: stripeRefund.amount,
      p_currency: stripeRefund.currency,
      p_stripe_status: status,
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
