import "server-only";
import Stripe from "stripe";

export function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;

  if (!key || (!key.startsWith("sk_test_") && !key.startsWith("rk_test_"))) {
    throw new Error("A Stripe test secret key is required.");
  }

  return new Stripe(key);
}