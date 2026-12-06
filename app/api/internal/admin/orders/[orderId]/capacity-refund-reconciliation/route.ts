import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { adminReconcileCapacityRefund } from "@/lib/capacity-refunds";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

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
    || ("refundId" in body && (typeof body.refundId !== "string" || !uuidPattern.test(body.refundId)))
    || !("stripeRefundId" in body) || typeof body.stripeRefundId !== "string" || !/^re_[A-Za-z0-9_]+$/.test(body.stripeRefundId)
    || !("actorId" in body) || typeof body.actorId !== "string" || !uuidPattern.test(body.actorId)) {
    return adminResponse({ error: "Invalid reconciliation request" }, 400);
  }
  try {
    let refundId = "refundId" in body && typeof body.refundId === "string" ? body.refundId : undefined;
    if (refundId === undefined) {
      const { data: refund, error } = await getSupabaseAdmin().from("ticket_refunds")
        .select("id, order_id").eq("order_id", orderId).eq("kind", "capacity").maybeSingle();
      if (error) throw new Error("Could not load the capacity refund.", { cause: error });
      if (!refund) return adminResponse({ error: "No capacity refund reservation found." }, 409);
      if (refund.order_id !== orderId || typeof refund.id !== "string" || !uuidPattern.test(refund.id)) {
        throw new Error("Invalid capacity refund reservation.");
      }
      refundId = refund.id;
    }
    const result = await adminReconcileCapacityRefund(orderId, refundId, body.stripeRefundId, body.actorId);
    return adminResponse({ result });
  } catch (error) {
    console.error("Could not verify or record capacity refund", error);
    return adminResponse({ error: "Could not verify or record the refund. Refresh and check before trying again." }, 503);
  }
}
