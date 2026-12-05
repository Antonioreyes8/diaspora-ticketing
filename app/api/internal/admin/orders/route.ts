import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

const pageSize = 25;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

type Cursor = { createdAt: string; id: string };
type CapacityRefundStatus = {
  order_id: string;
  status: string;
  stripe_status: string | null;
};

function isCapacityRefundStatus(value: unknown): value is CapacityRefundStatus {
  return typeof value === "object" && value !== null
    && "order_id" in value && typeof value.order_id === "string" && uuidPattern.test(value.order_id)
    && "status" in value && typeof value.status === "string"
    && ["reserved", "unknown", "pending", "succeeded", "failed", "canceled"].includes(value.status)
    && "stripe_status" in value
    && (value.stripe_status === null || (typeof value.stripe_status === "string"
      && ["pending", "requires_action", "succeeded", "failed", "canceled"].includes(value.stripe_status)));
}

function isCursor(value: unknown): value is Cursor {
  return typeof value === "object" && value !== null
    && "createdAt" in value && typeof value.createdAt === "string"
    && timestampPattern.test(value.createdAt) && !Number.isNaN(Date.parse(value.createdAt))
    && "id" in value && typeof value.id === "string" && uuidPattern.test(value.id);
}

function parseCursor(value: string): Cursor | null {
  if (value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) return null;
    const decoded: unknown = JSON.parse(bytes.toString("utf8"));
    return isCursor(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;

  const url = new URL(request.url);
  const attention = url.searchParams.get("attention");
  if (attention !== null && attention !== "capacity") return adminResponse({ error: "Invalid filter" }, 400);
  const cursorValue = url.searchParams.get("cursor");
  const cursor = cursorValue === null ? null : parseCursor(cursorValue);
  if (cursorValue !== null && !cursor) return adminResponse({ error: "Invalid cursor" }, 400);

  const db = getSupabaseAdmin();
  let query = db
    .from("ticket_orders")
    .select("id, created_at, user_email, quantity, amount_total, currency, status, ticket_email_status")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(pageSize + 1);

  if (attention === "capacity") {
    query = query.eq("status", "capacity_exceeded").gt("amount_total", 0);
  }
  if (cursor) {
    query = query.or(`created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`);
  }

  const { data, error } = await query;
  if (error || !data) {
    console.error("Could not load ticketing orders", error);
    return adminResponse({ error: "Could not load orders" }, 500);
  }

  const orders = data.slice(0, pageSize);
  const refunds = new Map<string, { status: string; stripe_status: string | null }>();
  if (orders.length > 0) {
    const orderIds = orders.map((order) => order.id);
    const { data: refundRows, error: refundError } = await db.from("capacity_refunds")
      .select("order_id, status, stripe_status").in("order_id", orderIds);
    if (refundError || !refundRows) {
      console.error("Could not load capacity refund statuses", refundError);
      return adminResponse({ error: "Could not load orders" }, 500);
    }
    for (const refund of refundRows) {
      if (!isCapacityRefundStatus(refund) || !orderIds.includes(refund.order_id)
        || refunds.has(refund.order_id)) {
        console.error("Invalid capacity refund status");
        return adminResponse({ error: "Could not load orders" }, 500);
      }
      refunds.set(refund.order_id, { status: refund.status, stripe_status: refund.stripe_status });
    }
  }
  let nextCursor: string | null = null;
  if (data.length > pageSize) {
    const last = orders[orders.length - 1];
    const next = { createdAt: last.created_at, id: last.id };
    if (!isCursor(next)) {
      console.error("Ticketing order has an invalid pagination key");
      return adminResponse({ error: "Could not load orders" }, 500);
    }
    nextCursor = Buffer.from(JSON.stringify(next)).toString("base64url");
  }
  return adminResponse({
    orders: orders.map((order) => ({ ...order, capacity_refund: refunds.get(order.id) ?? null })),
    nextCursor,
    ...(attention === "capacity" ? { filter: "capacity" } : {}),
  });
}
