import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { findTicketRefundCandidates } from "@/lib/ticket-refunds";

export async function GET(request: Request, context: { params: Promise<{ orderId: string; ticketId: string; refundId: string }> }) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;
  const { orderId, ticketId, refundId } = await context.params;
  const cursor = new URL(request.url).searchParams.get("cursor");
  if (![orderId, ticketId, refundId].every((id) => uuidPattern.test(id))
    || (cursor !== null && !/^re_[A-Za-z0-9_]+$/.test(cursor))) {
    return adminResponse({ error: "Invalid refund search" }, 400);
  }
  try {
    const result = await findTicketRefundCandidates(orderId, ticketId, refundId, cursor);
    return adminResponse({ refundId: refundId.toLowerCase(), ...result });
  } catch (error) {
    console.error("Could not search ticket refund candidates", error);
    return adminResponse({ error: "Could not search ticket refund candidates" }, 503);
  }
}
