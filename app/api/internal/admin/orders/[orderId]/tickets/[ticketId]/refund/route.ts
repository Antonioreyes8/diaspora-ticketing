import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { startTestTicketRefund } from "@/lib/ticket-refunds";
import { loadTicketPaidAmounts } from "@/lib/ticket-paid-amounts";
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
    const { data: existing, error: existingError } = await db.from("ticket_refunds")
      .select("id, order_id, ticket_id, amount, status").eq("id", refundId).maybeSingle();
    if (existingError) throw new Error("Could not load refund reservation.", { cause: existingError });
    let amount: number;
    if (existing) {
      if (existing.order_id !== orderId.toLowerCase() || existing.ticket_id !== ticketId.toLowerCase()
        || existing.status !== "reserved" || !Number.isSafeInteger(existing.amount) || existing.amount <= 0) {
        throw new Error("Refund reservation does not match the ticket.");
      }
      amount = existing.amount;
    } else {
      const { data: ticket, error: ticketError } = await db.from("tickets")
        .select("id, order_id, project_id, order_ticket_number").eq("id", ticketId.toLowerCase()).maybeSingle();
      if (ticketError || !ticket || ticket.id !== ticketId.toLowerCase() || ticket.order_id !== orderId.toLowerCase()) {
        throw new Error("Ticket does not belong to the order.", { cause: ticketError });
      }
      const allocation = await loadTicketPaidAmounts(orderId);
      amount = allocation.amountFor(ticket.project_id, ticket.order_ticket_number);
    }
    if (amount <= 0 || amount !== body.amount) {
      throw new Error("Refund amount changed or no payment is available for this ticket.");
    }
    const { data: reservation, error } = await db.rpc("reserve_new_ticket_refund", {
      p_order_id: orderId.toLowerCase(), p_ticket_id: ticketId.toLowerCase(), p_refund_id: refundId,
      p_requested_by: body.actorId.toLowerCase(), p_amount: amount,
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
