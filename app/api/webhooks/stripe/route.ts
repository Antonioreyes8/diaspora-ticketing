import Stripe from "stripe";
import { uuidPattern } from "@/lib/admin-api";
import { reconcileCapacityRefund } from "@/lib/capacity-refunds";
import { processTestTicketPayment } from "@/lib/process-test-ticket-payment";
import { getStripe } from "@/lib/stripe";
import { reconcileTicketRefund } from "@/lib/ticket-refunds";

export async function POST(request: Request) {
  const signature = request.headers.get("stripe-signature");
  if (!signature) {
    return Response.json({ error: "Missing Stripe signature" }, { status: 400 });
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error("Stripe webhook signing secret is not configured");
    return Response.json({ error: "Webhook is not configured" }, { status: 503 });
  }

  let stripe: Stripe;
  try {
    stripe = getStripe();
  } catch (error) {
    console.error("Stripe test client is not configured", error);
    return Response.json({ error: "Webhook is not configured" }, { status: 503 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      await request.text(),
      signature,
      webhookSecret,
    );
  } catch (error) {
    if (error instanceof Stripe.errors.StripeSignatureVerificationError || error instanceof SyntaxError) {
      return Response.json({ error: "Invalid Stripe event" }, { status: 400 });
    }
    console.error("Could not verify Stripe event", error);
    return Response.json({ error: "Webhook verification failed" }, { status: 503 });
  }

  if (event.livemode !== false) {
    console.error("Rejected non-test Stripe event");
    return Response.json({ error: "Only test events are supported" }, { status: 400 });
  }

  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    if (process.env.TEST_TICKET_FULFILLMENT_ENABLED !== "true") {
      console.error("Stripe ticket fulfillment is not enabled");
      return Response.json({ error: "Ticket fulfillment is not enabled" }, { status: 503 });
    }
    const session = event.data.object;
    const attemptId = session.metadata?.ticket_checkout_attempt_id;
    if (session.mode !== "payment" || !attemptId) {
      console.error("Invalid test checkout event");
      return Response.json({ error: "Invalid checkout event" }, { status: 400 });
    }
    try {
      await processTestTicketPayment(attemptId, session.id, event.id);
      return Response.json({ received: true });
    } catch (error) {
      console.error("Could not process test ticket payment", error);
      return Response.json({ error: "Ticket processing is temporarily unavailable" }, { status: 503 });
    }
  }

  if (
    event.type === "refund.created" ||
    event.type === "refund.updated" ||
    event.type === "refund.failed"
  ) {
    if (process.env.TEST_TICKET_FULFILLMENT_ENABLED !== "true") {
      return Response.json({ error: "Refund processing is not enabled" }, { status: 503 });
    }
    try {
      const refundId = event.data.object.id;
      if (!/^re_[A-Za-z0-9_]+$/.test(refundId)) throw new Error("Invalid refund ID.");
      const current = await stripe.refunds.retrieve(refundId);
      if (current.id !== refundId) throw new Error("Invalid Stripe refund.");
      const capacityId = current.metadata?.capacity_refund_id;
      const ticketId = current.metadata?.ticket_refund_id;
      if (capacityId && !ticketId && uuidPattern.test(capacityId)) {
        await reconcileCapacityRefund(capacityId, refundId);
      } else if (ticketId && !capacityId && uuidPattern.test(ticketId)) {
        await reconcileTicketRefund(ticketId, refundId);
      } else {
        throw new Error("Refund is not linked to exactly one ticketing reservation.");
      }
      return Response.json({ received: true });
    } catch (error) {
      console.error("Could not reconcile Stripe refund event", error);
      return Response.json({ error: "Refund reconciliation is temporarily unavailable" }, { status: 503 });
    }
  }

  if (event.type === "charge.refunded" || event.type === "charge.refund.updated") {
    console.error("Stripe charge refund processing is not enabled");
    return Response.json({ error: "Refund processing is not enabled" }, { status: 503 });
  }

  return Response.json({ received: true });
}
