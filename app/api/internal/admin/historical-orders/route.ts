import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { isOrderCursor, parseOrderCursor } from "@/lib/admin-order-cursor";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function publicOrder(value: unknown) {
  if (!isObject(value) || typeof value.source_order_id !== "string" || !uuidPattern.test(value.source_order_id)
    || typeof value.created_at !== "string" || !isOrderCursor({ createdAt: value.created_at, id: value.source_order_id })
    || !isObject(value.order_data) || value.order_data.id !== value.source_order_id
    || typeof value.order_data.user_email !== "string"
    || typeof value.order_data.quantity !== "number" || !Number.isSafeInteger(value.order_data.quantity)
    || value.order_data.quantity < 1
    || typeof value.order_data.amount_total !== "number" || !Number.isSafeInteger(value.order_data.amount_total)
    || value.order_data.amount_total < 0
    || typeof value.order_data.currency !== "string" || !/^[a-z]{3}$/i.test(value.order_data.currency)
    || typeof value.order_data.status !== "string" || !Array.isArray(value.tickets_data)) {
    throw new Error("Invalid archived order.");
  }
  const tickets = value.tickets_data.map((ticket: unknown) => {
    if (!isObject(ticket) || typeof ticket.id !== "string" || !uuidPattern.test(ticket.id)
      || ticket.order_id !== value.source_order_id || typeof ticket.project_id !== "number"
      || !Number.isSafeInteger(ticket.project_id) || typeof ticket.ticket_code !== "string"
      || typeof ticket.status !== "string"
      || (ticket.first_name !== null && typeof ticket.first_name !== "string")
      || (ticket.last_name !== null && typeof ticket.last_name !== "string")) {
      throw new Error("Invalid archived ticket.");
    }
    return {
      id: ticket.id, project_id: ticket.project_id, ticket_code: ticket.ticket_code,
      status: ticket.status, first_name: ticket.first_name, last_name: ticket.last_name,
    };
  });
  return {
    id: value.source_order_id, created_at: value.created_at, user_email: value.order_data.user_email,
    quantity: value.order_data.quantity, amount_total: value.order_data.amount_total,
    currency: value.order_data.currency, status: value.order_data.status, tickets,
  };
}

export async function GET(request: Request) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;
  const rawCursor = new URL(request.url).searchParams.get("cursor");
  const cursor = rawCursor === null ? null : parseOrderCursor(rawCursor);
  if (rawCursor !== null && !cursor) return adminResponse({ error: "Invalid cursor" }, 400);
  let query = getSupabaseAdmin().from("historical_ticket_orders")
    .select("source_order_id, created_at, order_data, tickets_data")
    .order("created_at", { ascending: false }).order("source_order_id", { ascending: false }).limit(26);
  if (cursor) {
    query = query.or(`created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},source_order_id.lt.${cursor.id})`);
  }
  const { data, error } = await query;
  if (error || !Array.isArray(data)) {
    console.error("Could not load historical ticket orders", error);
    return adminResponse({ error: "Could not load historical orders" }, 500);
  }
  try {
    const orders = data.slice(0, 25).map(publicOrder);
    const last = orders.at(-1);
    const nextCursor = data.length > 25 && last
      ? Buffer.from(JSON.stringify({ createdAt: last.created_at, id: last.id })).toString("base64url") : null;
    return adminResponse({ orders, nextCursor });
  } catch (error) {
    console.error("Invalid historical ticket order", error);
    return adminResponse({ error: "Could not load historical orders" }, 500);
  }
}
