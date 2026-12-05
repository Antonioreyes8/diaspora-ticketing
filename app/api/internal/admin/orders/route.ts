import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { isOrderCursor, parseOrderCursor } from "@/lib/admin-order-cursor";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

const pageSize = 25;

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

export async function GET(request: Request) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;

  const url = new URL(request.url);
  const attention = url.searchParams.get("attention");
  if (attention !== null && attention !== "capacity" && attention !== "email") return adminResponse({ error: "Invalid filter" }, 400);
  const cursorValue = url.searchParams.get("cursor");
  const cursor = cursorValue === null ? null : parseOrderCursor(cursorValue);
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
  } else if (attention === "email") {
    query = query.eq("status", "fulfilled").in("ticket_email_status", ["pending", "failed", "unknown"]);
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
  const notifications = new Map<string, string>();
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
    const { data: notificationRows, error: notificationError } = await db.from("sold_out_notifications")
      .select("order_id, status").in("order_id", orderIds);
    if (notificationError || !notificationRows) {
      console.error("Could not load sold-out notification statuses", notificationError);
      return adminResponse({ error: "Could not load orders" }, 500);
    }
    for (const notification of notificationRows) {
      if (typeof notification.order_id !== "string" || !orderIds.includes(notification.order_id)
        || typeof notification.status !== "string"
        || !["pending", "accepted", "failed", "unknown"].includes(notification.status)
        || notifications.has(notification.order_id)) {
        console.error("Invalid sold-out notification status");
        return adminResponse({ error: "Could not load orders" }, 500);
      }
      notifications.set(notification.order_id, notification.status);
    }
  }
  let nextCursor: string | null = null;
  if (data.length > pageSize) {
    const last = orders[orders.length - 1];
    const next = { createdAt: last.created_at, id: last.id };
    if (!isOrderCursor(next)) {
      console.error("Ticketing order has an invalid pagination key");
      return adminResponse({ error: "Could not load orders" }, 500);
    }
    nextCursor = Buffer.from(JSON.stringify(next)).toString("base64url");
  }
  return adminResponse({
    orders: orders.map((order) => ({
      ...order, capacity_refund: refunds.get(order.id) ?? null,
      sold_out_notification_status: notifications.get(order.id) ?? null,
    })),
    nextCursor,
    ...(attention ? { filter: attention } : {}),
  });
}
