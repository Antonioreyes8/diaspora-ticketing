import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { retryFailedTicketEmail } from "@/lib/send-ticket-email";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { verifyTicketCheckout } from "@/lib/verify-ticket-checkout";
import { ticketFulfillmentEnabled } from "@/lib/ticketing-mode";

export async function POST(request: Request, context: { params: Promise<{ orderId: string }> }) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;
  if (!ticketFulfillmentEnabled()) {
    return adminResponse({ error: "Ticket fulfillment is not enabled" }, 503);
  }
  const { orderId } = await context.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return adminResponse({ error: "Invalid email retry request" }, 400);
  }
  if (!uuidPattern.test(orderId) || typeof body !== "object" || body === null
    || !("attemptId" in body) || typeof body.attemptId !== "string" || !uuidPattern.test(body.attemptId)
    || !("actorId" in body) || typeof body.actorId !== "string" || !uuidPattern.test(body.actorId)) {
    return adminResponse({ error: "Invalid email retry request" }, 400);
  }
  try {
    const id = orderId.toLowerCase();
    const { data: order, error } = await getSupabaseAdmin().from("ticket_orders")
      .select("id, checkout_attempt_id, checkout_session_id").eq("id", id).maybeSingle();
    if (error || !order || order.id !== id || typeof order.checkout_attempt_id !== "string"
      || !uuidPattern.test(order.checkout_attempt_id) || typeof order.checkout_session_id !== "string") {
      throw new Error("Could not load eligible checkout.", { cause: error });
    }
    const verified = await verifyTicketCheckout(order.checkout_attempt_id, order.checkout_session_id, id);
    const result = await retryFailedTicketEmail(id, body.attemptId.toLowerCase(), body.actorId.toLowerCase(), verified.refundedTicketIds ?? []);
    if (result !== "accepted" && result !== "already_exists") throw new Error("Unexpected email retry result.");
    return adminResponse({ result });
  } catch (error) {
    console.error("Could not retry ticket email", error);
    return adminResponse({ error: "Email retry could not be confirmed. Refresh the order and review its status before trying again." }, 503);
  }
}
