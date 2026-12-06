import "server-only";
import Stripe from "stripe";
import { ticketingMode } from "@/lib/ticketing-mode";

export function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;

  const mode = ticketingMode();
  if (!key || (!key.startsWith(`sk_${mode}_`) && !key.startsWith(`rk_${mode}_`))) {
    throw new Error(`A Stripe ${mode} secret key is required.`);
  }

  return new Stripe(key);
}