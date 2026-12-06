import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { startTestTicketRefund } from "@/lib/ticket-refunds";
import { isTicketCheckoutSessionId, ticketFulfillmentEnabled } from "@/lib/ticketing-mode";

export async function POST(request: Request, context: { params: Promise<{ orderId: string; ticketId: string }> }) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;
  if (!ticketFulfillmentEnabled()) {
    return adminResponse({ error: "Ticket fulfillment is not enabled" }, 503);
  }
  const { orderId, ticketId } = await context.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return adminResponse({ error: "Invalid refund request" }, 400);
  }
  if (!uuidPattern.test(orderId) || !uuidPattern.test(ticketId)
    || typeof body !== "object" || body === null
    || !("refundId" in body) || typeof body.refundId !== "string" || !uuidPattern.test(body.refundId)
    || !("actorId" in body) || typeof body.actorId !== "string" || !uuidPattern.test(body.actorId)
    || !("amount" in body) || typeof body.amount !== "number" || !Number.isSafeInteger(body.amount) || body.amount <= 0) {
    return adminResponse({ error: "Invalid refund request" }, 400);
  }
  try {
    const refundId = body.refundId.toLowerCase();
    const db = getSupabaseAdmin();
    const { data: order, error: orderError } = await db.from("ticket_orders")
      .select("checkout_session_id").eq("id", orderId.toLowerCase()).maybeSingle();
    if (orderError || !order || typeof order.checkout_session_id !== "string"
      || !isTicketCheckoutSessionId(order.checkout_session_id)) {
      throw new Error("Order does not belong to the configured payment mode.", { cause: orderError });
    }
    const { data: reservation, error } = await db.rpc("reserve_new_ticket_refund", {
      p_order_id: orderId.toLowerCase(), p_ticket_id: ticketId.toLowerCase(), p_refund_id: refundId,
      p_requested_by: body.actorId.toLowerCase(), p_amount: body.amount,
    });
    if (error || reservation !== refundId) throw new Error("Could not reserve ticket refund.", { cause: error });
    const result = await startTestTicketRefund(refundId);
    if (result !== "updated" && result !== "already_current") throw new Error("Invalid ticket refund result.");
    return adminResponse({ result });
  } catch (error) {
    console.error("Could not start ticket refund", error);
    return adminResponse({ error: "Refund outcome could not be confirmed. Refresh and review before trying again." }, 503);
  }
}
