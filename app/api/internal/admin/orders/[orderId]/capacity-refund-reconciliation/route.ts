import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { adminReconcileCapacityRefund } from "@/lib/capacity-refunds";

export async function POST(request: Request, context: { params: Promise<{ orderId: string }> }) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;
  const { orderId } = await context.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return adminResponse({ error: "Invalid reconciliation request" }, 400);
  }
  if (!uuidPattern.test(orderId) || typeof body !== "object" || body === null
    || !("refundId" in body) || typeof body.refundId !== "string" || !uuidPattern.test(body.refundId)
    || !("stripeRefundId" in body) || typeof body.stripeRefundId !== "string" || !/^re_[A-Za-z0-9_]+$/.test(body.stripeRefundId)
    || !("actorId" in body) || typeof body.actorId !== "string" || !uuidPattern.test(body.actorId)) {
    return adminResponse({ error: "Invalid reconciliation request" }, 400);
  }
  try {
    const result = await adminReconcileCapacityRefund(orderId, body.refundId, body.stripeRefundId, body.actorId);
    return adminResponse({ result });
  } catch (error) {
    console.error("Could not verify or record capacity refund", error);
    return adminResponse({ error: "Could not verify or record the refund. Refresh and check before trying again." }, 503);
  }
}
