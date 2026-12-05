import Stripe from "stripe";
import { getStripe } from "@/lib/stripe";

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
    console.error("Stripe ticket fulfillment is not enabled");
    return Response.json(
      { error: "Ticket fulfillment is not enabled" },
      { status: 503 },
    );
  }

  if (
    event.type === "refund.created" ||
    event.type === "refund.updated" ||
    event.type === "refund.failed" ||
    event.type === "charge.refunded" ||
    event.type === "charge.refund.updated"
  ) {
    console.error("Stripe refund processing is not enabled");
    return Response.json(
      { error: "Refund processing is not enabled" },
      { status: 503 },
    );
  }

  return Response.json({ received: true });
}
