import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

const pageSize = 50;

type Cursor = { number: number | null; id: string };

function isCursor(value: unknown): value is Cursor {
  return typeof value === "object" && value !== null
    && "id" in value && typeof value.id === "string" && uuidPattern.test(value.id)
    && "number" in value
    && (value.number === null || (typeof value.number === "number"
      && Number.isInteger(value.number) && value.number >= -2147483648 && value.number <= 2147483647));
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

export async function GET(request: Request, context: { params: Promise<{ orderId: string }> }) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;

  const { orderId } = await context.params;
  if (!uuidPattern.test(orderId)) return adminResponse({ error: "Invalid order ID" }, 400);

  const cursorValue = new URL(request.url).searchParams.get("cursor");
  const cursor = cursorValue === null ? null : parseCursor(cursorValue);
  if (cursorValue !== null && !cursor) return adminResponse({ error: "Invalid cursor" }, 400);

  let query = getSupabaseAdmin()
    .from("tickets")
    .select("id, order_id, order_ticket_number, project_id, ticket_code, status, first_name, last_name, issued_at")
    .eq("order_id", orderId)
    .order("order_ticket_number", { ascending: true, nullsFirst: false })
    .order("id", { ascending: true })
    .limit(pageSize + 1);

  if (cursor?.number === null) {
    query = query.is("order_ticket_number", null).gt("id", cursor.id);
  } else if (cursor) {
    query = query.or(`order_ticket_number.gt.${cursor.number},order_ticket_number.is.null`);
  }

  const { data, error } = await query;
  if (error || !data) {
    console.error("Could not load order tickets", error);
    return adminResponse({ error: "Could not load tickets" }, 500);
  }
  const tickets = data.slice(0, pageSize);
  let nextCursor: string | null = null;
  if (data.length > pageSize) {
    const last = tickets[tickets.length - 1];
    const next = { number: last.order_ticket_number, id: last.id };
    if (!isCursor(next)) {
      console.error("Ticket has an invalid pagination key");
      return adminResponse({ error: "Could not load tickets" }, 500);
    }
    nextCursor = Buffer.from(JSON.stringify(next)).toString("base64url");
  }
  return adminResponse({ tickets, nextCursor });
}
