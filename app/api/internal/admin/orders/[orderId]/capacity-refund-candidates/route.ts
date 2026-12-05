import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { findCapacityRefundCandidates } from "@/lib/capacity-refunds";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

export async function GET(request: Request, context: { params: Promise<{ orderId: string }> }) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;
  const { orderId } = await context.params;
  const cursor = new URL(request.url).searchParams.get("cursor");
  if (!uuidPattern.test(orderId) || (cursor !== null && (cursor.length > 256 || !/^re_[A-Za-z0-9_]+$/.test(cursor)))) {
    return adminResponse({ error: "Invalid refund candidate search" }, 400);
  }
  try {
    const { data: refund, error } = await getSupabaseAdmin().from("capacity_refunds")
      .select("id, order_id").eq("order_id", orderId).maybeSingle();
    if (error) throw new Error("Could not load capacity refund.", { cause: error });
    if (refund === null) return adminResponse({ refundId: null, candidates: [], nextCursor: null });
    if (!refund || typeof refund.id !== "string" || !uuidPattern.test(refund.id)
      || typeof refund.order_id !== "string" || refund.order_id.toLowerCase() !== orderId.toLowerCase()) {
      throw new Error("Invalid capacity refund record.");
    }
    return adminResponse({ refundId: refund.id, ...await findCapacityRefundCandidates(refund.id, cursor) });
  } catch (error) {
    console.error("Could not search capacity refund candidates", error);
    return adminResponse({ error: "Could not search refund candidates" }, 503);
  }
}
