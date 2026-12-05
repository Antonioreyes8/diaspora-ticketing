import "server-only";
import { uuidPattern } from "@/lib/admin-api";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export class EmailVerificationMismatch extends Error {}

export async function reconcileTicketEmailAcceptance(orderId: string, attemptId: string, providerEmailId: string, actorId: string) {
  if (![orderId, attemptId, providerEmailId, actorId].every((id) => uuidPattern.test(id))) {
    throw new Error("Invalid email reconciliation identifiers.");
  }
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey?.trim()) throw new Error("Resend API key is not configured.");

  const db = getSupabaseAdmin();
  const { data: attempt, error: attemptError } = await db.from("ticket_email_attempts")
    .select("id, order_id").eq("id", attemptId).single();
  if (attemptError) throw new Error("Could not load the email attempt.", { cause: attemptError });
  if (!attempt || attempt.id !== attemptId || attempt.order_id !== orderId) {
    throw new Error("Invalid email attempt.");
  }
  const { data: order, error: orderError } = await db.from("ticket_orders")
    .select("user_email").eq("id", attempt.order_id).single();
  if (orderError) throw new Error("Could not load the email order.", { cause: orderError });
  if (!order || typeof order.user_email !== "string" || !order.user_email.trim()) {
    throw new Error("Invalid email order recipient.");
  }

  const response = await fetch(`https://api.resend.com/emails/${providerEmailId}`, {
    headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": "diaspora-ticketing/0.1" },
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Could not verify the email with Resend.");
  const email: unknown = await response.json();
  const confirmedEvents = ["sent", "delivered", "delivery_delayed", "bounced", "complained", "opened", "clicked"];
  if (!isObject(email) || email.object !== "email" || email.id !== providerEmailId
    || !Array.isArray(email.to) || email.to.length !== 1 || typeof email.to[0] !== "string"
    || email.to[0].trim().toLowerCase() !== order.user_email.trim().toLowerCase()
    || typeof email.last_event !== "string" || !confirmedEvents.includes(email.last_event)
    || !Array.isArray(email.tags)) {
    throw new EmailVerificationMismatch("Resend email does not confirm this attempt.");
  }
  const attemptTags = email.tags.filter((tag: unknown) => isObject(tag) && tag.name === "ticket_email_attempt");
  if (attemptTags.length !== 1 || !isObject(attemptTags[0]) || attemptTags[0].value !== attemptId) {
    throw new EmailVerificationMismatch("Resend email does not confirm this attempt.");
  }

  const { data: result, error: reconcileError } = await db.rpc("admin_reconcile_ticket_email_acceptance", {
    p_order_id: orderId,
    p_attempt_id: attemptId,
    p_provider_email_id: providerEmailId,
    p_recipient: email.to[0],
    p_actor_id: actorId,
  });
  if (reconcileError) throw new Error("Could not record the verified email acceptance.", { cause: reconcileError });
  if (result !== "updated" && result !== "already_current") {
    throw new Error("Unexpected email reconciliation result.");
  }
  return result;
}
