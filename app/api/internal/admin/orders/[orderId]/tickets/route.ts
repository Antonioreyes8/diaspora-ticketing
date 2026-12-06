import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { loadTicketPaidAmounts } from "@/lib/ticket-paid-amounts";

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

  const db = getSupabaseAdmin();
  let query = db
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
  const refunds = new Map<string, { id: string; amount: number; status: string }[]>();
  const ticketIds = tickets.map((ticket) => ticket.id);
  if (ticketIds.length) {
    for (let offset = 0; ; offset += 500) {
      const { data: rows, error: refundError } = await db.from("ticket_refunds")
        .select("id, ticket_id, amount, status").eq("order_id", orderId.toLowerCase())
        .in("ticket_id", ticketIds).order("id").range(offset, offset + 499);
      if (refundError || !Array.isArray(rows)) {
        console.error("Could not load ticket refund statuses", refundError);
        return adminResponse({ error: "Could not load tickets" }, 500);
      }
      for (const row of rows) {
        if (!row || typeof row.id !== "string" || !uuidPattern.test(row.id)
          || typeof row.ticket_id !== "string" || !ticketIds.includes(row.ticket_id)
          || typeof row.amount !== "number" || !Number.isSafeInteger(row.amount) || row.amount <= 0
          || typeof row.status !== "string"
          || !["reserved", "unknown", "pending", "succeeded", "failed", "canceled"].includes(row.status)) {
          console.error("Invalid ticket refund status");
          return adminResponse({ error: "Could not load tickets" }, 500);
        }
        const existing = refunds.get(row.ticket_id) ?? [];
        existing.push({ id: row.id, amount: row.amount, status: row.status });
        refunds.set(row.ticket_id, existing);
      }
      if (rows.length < 500) break;
    }
  }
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
  let allocation: Awaited<ReturnType<typeof loadTicketPaidAmounts>> | null = null;
  if (tickets.length) {
    try {
      allocation = await loadTicketPaidAmounts(orderId);
    } catch (error) {
      console.error("Could not verify ticket paid amounts", error);
    }
  }
  return adminResponse({ tickets: tickets.map((ticket) => {
    let paidAmount: number | null = null;
    if (allocation) {
      try {
        paidAmount = allocation.amountFor(ticket.project_id, ticket.order_ticket_number);
      } catch (error) {
        console.error("Could not allocate ticket paid amount", error);
      }
    }
    return { ...ticket, refunds: refunds.get(ticket.id) ?? [], paid_amount: paidAmount };
  }), nextCursor });
}
