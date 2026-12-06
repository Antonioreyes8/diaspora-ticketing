import "server-only";
import { getStripe } from "@/lib/stripe";
import { ticketingMode } from "@/lib/ticketing-mode";

type RefundExpectation = {
  id: string;
  paymentIntentId: string;
  amount: number;
  currency: string;
  metadataKey: "ticket_refund_id" | "capacity_refund_id";
  description: "ticket refund" | "capacity refund";
  requireFullPayment?: boolean;
};

export async function verifyStripeRefund(
  stripe: ReturnType<typeof getStripe>,
  stripeRefundId: string,
  expected: RefundExpectation,
) {
  const stripeRefund = await stripe.refunds.retrieve(stripeRefundId);
  const paymentIntentId = typeof stripeRefund.payment_intent === "string"
    ? stripeRefund.payment_intent
    : stripeRefund.payment_intent?.id;

  if (stripeRefund.id !== stripeRefundId
    || stripeRefund.metadata?.[expected.metadataKey] !== expected.id
    || paymentIntentId !== expected.paymentIntentId
    || stripeRefund.amount !== expected.amount
    || stripeRefund.currency !== expected.currency
    || !stripeRefund.status
    || !["pending", "requires_action", "succeeded", "failed", "canceled"].includes(stripeRefund.status)) {
    throw new Error(`Stripe refund does not match the ${expected.description}.`);
  }

  const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
  if (paymentIntent.id !== paymentIntentId || paymentIntent.livemode !== (ticketingMode() === "live")
    || paymentIntent.currency !== expected.currency
    || (expected.requireFullPayment && (paymentIntent.status !== "succeeded"
      || paymentIntent.amount !== expected.amount || paymentIntent.amount_received !== expected.amount))) {
    throw new Error(`Stripe payment does not match the ${expected.description}.`);
  }
  return { stripeRefund, paymentIntentId, status: stripeRefund.status };
}
