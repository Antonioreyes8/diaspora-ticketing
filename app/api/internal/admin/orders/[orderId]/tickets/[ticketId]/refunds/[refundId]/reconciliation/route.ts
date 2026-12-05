import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { adminReconcileTicketRefund } from "@/lib/ticket-refunds";

export async function POST(request: Request, context: { params: Promise<{ orderId: string; ticketId: string; refundId: string }> }) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;
  const { orderId, ticketId, refundId } = await context.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return adminResponse({ error: "Invalid refund reconciliation" }, 400);
  }
  if (![orderId, ticketId, refundId].every((id) => uuidPattern.test(id))
    || typeof body !== "object" || body === null || !("actorId" in body)
    || typeof body.actorId !== "string" || !uuidPattern.test(body.actorId)
    || !("stripeRefundId" in body) || typeof body.stripeRefundId !== "string"
    || !/^re_[A-Za-z0-9_]+$/.test(body.stripeRefundId)) {
    return adminResponse({ error: "Invalid refund reconciliation" }, 400);
  }
  try {
    const result = await adminReconcileTicketRefund(orderId, ticketId, refundId, body.stripeRefundId, body.actorId);
    return adminResponse({ result });
  } catch (error) {
    console.error("Could not reconcile ticket refund", error);
    return adminResponse({ error: "Refund outcome could not be verified. Refresh and review before trying again." }, 503);
  }
}
