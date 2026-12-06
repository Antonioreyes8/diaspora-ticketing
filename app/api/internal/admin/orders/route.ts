import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { isOrderCursor, parseOrderCursor } from "@/lib/admin-order-cursor";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { ticketingMode } from "@/lib/ticketing-mode";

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
    .select("id, created_at, user_email, quantity, amount_total, currency, status, ticket_email_status, sold_out_notification_status, project_id, checkout_attempts(payment_mode, checkout_attempt_items(event_id))")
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
  const mode = ticketingMode();
  const refunds = new Map<string, { status: string; stripe_status: string | null }>();
  for (const order of orders) {
    const attempt: unknown = order.checkout_attempts;
    if (typeof order.project_id !== "number" || !Number.isSafeInteger(order.project_id) || order.project_id < 1
      || (attempt !== null && (typeof attempt !== "object" || Array.isArray(attempt)
        || !("payment_mode" in attempt) || !["test", "live"].includes(String(attempt.payment_mode))
        || !("checkout_attempt_items" in attempt) || !Array.isArray(attempt.checkout_attempt_items)
        || !attempt.checkout_attempt_items.every((item: unknown) =>
          typeof item === "object" && item !== null && "event_id" in item
          && typeof item.event_id === "number" && Number.isSafeInteger(item.event_id) && item.event_id > 0)))) {
      console.error("Invalid ticketing order event or payment mode");
      return adminResponse({ error: "Could not load orders" }, 500);
    }
    if (order.sold_out_notification_status !== null
      && !["pending", "accepted", "failed", "unknown"].includes(order.sold_out_notification_status)) {
      console.error("Invalid sold-out notification status");
      return adminResponse({ error: "Could not load orders" }, 500);
    }
  }
  if (orders.length > 0) {
    const orderIds = orders.map((order) => order.id);
    const { data: refundRows, error: refundError } = await db.from("ticket_refunds")
      .select("order_id, status, stripe_status").eq("kind", "capacity").in("order_id", orderIds);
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
    if (!isOrderCursor(next)) {
      console.error("Ticketing order has an invalid pagination key");
      return adminResponse({ error: "Could not load orders" }, 500);
    }
    nextCursor = Buffer.from(JSON.stringify(next)).toString("base64url");
  }
  return adminResponse({
    orders: orders.map((order) => {
      const attempt: unknown = order.checkout_attempts;
      const paymentMode = attempt && typeof attempt === "object" && "payment_mode" in attempt
        && (attempt.payment_mode === "test" || attempt.payment_mode === "live") ? attempt.payment_mode : null;
      const eventIds = attempt && typeof attempt === "object" && "checkout_attempt_items" in attempt
        && Array.isArray(attempt.checkout_attempt_items)
        ? attempt.checkout_attempt_items.map((item: { event_id: number }) => item.event_id)
        : [order.project_id];
      return {
        id: order.id, created_at: order.created_at, user_email: order.user_email,
        quantity: order.quantity, amount_total: order.amount_total, currency: order.currency,
        status: order.status, ticket_email_status: order.ticket_email_status,
        sold_out_notification_status: order.sold_out_notification_status,
        event_ids: eventIds, payment_mode: paymentMode,
        refund_available: paymentMode !== null && paymentMode === mode,
        capacity_refund: refunds.get(order.id) ?? null,
      };
    }),
    nextCursor,
    ...(attention ? { filter: attention } : {}),
  });
}
