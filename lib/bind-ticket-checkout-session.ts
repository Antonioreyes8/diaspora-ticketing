import "server-only";
import { uuidPattern } from "@/lib/admin-api";
import { getStripe } from "@/lib/stripe";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { isTicketCheckoutSessionId, ticketingMode } from "@/lib/ticketing-mode";

export async function bindTicketCheckoutSession(attemptId: string, sessionId: string) {
  if (!uuidPattern.test(attemptId) || !isTicketCheckoutSessionId(sessionId)) {
    throw new Error("Invalid checkout identifiers.");
  }
  attemptId = attemptId.toLowerCase();

  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.id !== sessionId || session.livemode !== (ticketingMode() === "live") || session.mode !== "payment"
    || session.metadata?.ticket_checkout_attempt_id !== attemptId
    || session.client_reference_id !== attemptId) {
    throw new Error("Stripe checkout does not identify the ticket attempt.");
  }

  const db = getSupabaseAdmin();
  const { data: updated, error: updateError } = await db.from("checkout_attempts")
    .update({ stripe_checkout_session_id: sessionId })
    .eq("id", attemptId)
    .is("stripe_checkout_session_id", null)
    .select("id")
    .maybeSingle();
  if (updateError) throw new Error("Could not bind checkout session.", { cause: updateError });
  if (updated) return;

  const { data: attempt, error: attemptError } = await db.from("checkout_attempts")
    .select("id, stripe_checkout_session_id").eq("id", attemptId).maybeSingle();
  if (attemptError) throw new Error("Could not load checkout attempt.", { cause: attemptError });
  if (!attempt || attempt.stripe_checkout_session_id !== sessionId) {
    throw new Error("Checkout attempt is missing or bound to another session.");
  }
}
