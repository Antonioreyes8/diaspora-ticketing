import "server-only";
import { getCurrentEvent } from "@/lib/events";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { renderTicketEmail } from "@/lib/ticket-email";

type PreparationErrorCode =
  | "configuration_error"
  | "ticket_data_invalid"
  | "event_unavailable"
  | "render_failed"
  | "internal_error";

class PreparationError extends Error {
  constructor(readonly code: PreparationErrorCode, message: string, cause?: unknown) {
    super(message, { cause });
  }
}

type TicketRow = {
  id: string;
  project_id: number;
  ticket_code: string;
  qr_token: string;
  first_name: string;
  last_name: string;
  order_ticket_number: number;
  status: "issued" | "refunded";
};

function isTicketRow(value: unknown): value is TicketRow {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.id)
    && typeof row.project_id === "number" && Number.isSafeInteger(row.project_id) && row.project_id > 0
    && typeof row.ticket_code === "string" && !!row.ticket_code.trim()
    && typeof row.qr_token === "string" && !!row.qr_token.trim()
    && typeof row.first_name === "string" && !!row.first_name.trim()
    && typeof row.last_name === "string" && !!row.last_name.trim()
    && typeof row.order_ticket_number === "number" && Number.isSafeInteger(row.order_ticket_number)
    && (row.status === "issued" || row.status === "refunded");
}

const rejectedNames = new Map<number, string[]>([
  [400, ["invalid_idempotency_key", "validation_error"]],
  [401, ["missing_api_key", "restricted_api_key", "validation_error"]],
  [403, ["invalid_permission", "restricted_api_key", "suspended_api_key", "validation_error"]],
  [422, ["invalid_attachment", "invalid_parameter", "missing_required_field", "missing_required_parameter", "validation_error"]],
  [429, ["daily_quota_exceeded", "monthly_quota_exceeded", "rate_limit_exceeded"]],
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function sendInitialTicketEmail(orderId: string, attemptId: string) {
  return sendTicketEmail(orderId, attemptId, null);
}

export async function retryFailedTicketEmail(orderId: string, attemptId: string, actorId: string, refundedTicketIds: string[] = []) {
  return sendTicketEmail(orderId, attemptId, actorId, refundedTicketIds);
}

async function sendTicketEmail(orderId: string, attemptId: string, actorId: string | null, refundedTicketIds: string[] = []) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuid.test(orderId) || !uuid.test(attemptId) || (actorId !== null && !uuid.test(actorId))) {
    throw new Error("Invalid ticket email identifiers.");
  }

  const db = getSupabaseAdmin();
  const { data: reservation, error: reservationError } = await db.rpc(
    actorId === null ? "reserve_ticket_email_attempt" : "reserve_failed_ticket_email_retry", {
    p_attempt_id: attemptId,
    p_order_id: orderId,
    p_requested_by: actorId,
  });
  if (reservationError) throw new Error("Could not reserve the ticket email attempt.", { cause: reservationError });
  if (reservation === "already_exists") return "already_exists";
  if (reservation !== "created") throw new Error("Unexpected ticket email reservation result.");

  async function record(status: "accepted" | "failed" | "unknown", providerId: string | null, code: string | null) {
    const { data, error } = await db.rpc("record_ticket_email_attempt_result", {
      p_attempt_id: attemptId,
      p_status: status,
      p_provider_email_id: providerId,
      p_error_code: code,
    });
    if (error || (data !== "updated" && data !== "already_current" && data !== "already_accepted")) {
      throw new Error("Could not record the ticket email outcome; the attempt remains unresolved.", { cause: error });
    }
    return data;
  }

  let prepared: { from: string; apiKey: string; recipient: string; message: Awaited<ReturnType<typeof renderTicketEmail>> };
  try {
    const apiKey = process.env.RESEND_API_KEY;
    const from = process.env.RESEND_FROM_EMAIL;
    if (!apiKey?.trim() || !from?.trim()) {
      throw new PreparationError("configuration_error", "Ticket email configuration is missing.");
    }

    const { data: order, error: orderError } = await db.from("ticket_orders")
      .select("id, user_email, quantity, status")
      .eq("id", orderId).single();
    if (orderError) throw new PreparationError("internal_error", "Could not load the ticket order.", orderError);
    if (!order || order.id !== orderId || order.status !== "fulfilled"
      || typeof order.user_email !== "string" || !order.user_email.trim()
      || typeof order.quantity !== "number" || !Number.isSafeInteger(order.quantity) || order.quantity < 1) {
      throw new PreparationError("ticket_data_invalid", "Ticket order details are invalid.");
    }

    const tickets: TicketRow[] = [];
    for (;;) {
      let query = db.from("tickets")
        .select("id, project_id, ticket_code, qr_token, first_name, last_name, order_ticket_number, status")
        .eq("order_id", orderId);
      if (tickets.length > 0) query = query.gt("order_ticket_number", tickets.length);
      const { data: page, error } = await query
        .order("order_ticket_number", { ascending: true, nullsFirst: true }).limit(500);
      if (error) throw new PreparationError("internal_error", "Could not load order tickets.", error);
      if (!Array.isArray(page)) throw new PreparationError("ticket_data_invalid", "Invalid ticket response.");
      if (page.length === 0) break;
      for (const row of page) {
        if (!isTicketRow(row) || row.order_ticket_number !== tickets.length + 1 || tickets.length >= order.quantity
          || (row.status === "refunded") !== (actorId !== null && refundedTicketIds.includes(row.id))) {
          throw new PreparationError("ticket_data_invalid", "Order tickets are incomplete or not eligible for initial email.");
        }
        tickets.push(row);
      }
    }
    if (tickets.length !== order.quantity) {
      throw new PreparationError("ticket_data_invalid", "Order tickets are incomplete.");
    }
    if (tickets.filter((ticket) => ticket.status === "refunded").length !== refundedTicketIds.length) {
      throw new PreparationError("ticket_data_invalid", "Refunded tickets do not match verified refunds.");
    }
    const activeTickets = tickets.filter((ticket) => ticket.status === "issued");
    if (activeTickets.length === 0) {
      throw new PreparationError("ticket_data_invalid", "There are no active tickets to resend.");
    }

    const events = new Map<number, Awaited<ReturnType<typeof getCurrentEvent>>>();
    for (const eventId of new Set(activeTickets.map((ticket) => ticket.project_id))) {
      try {
        events.set(eventId, await getCurrentEvent(eventId));
      } catch (error) {
        throw new PreparationError("event_unavailable", "Could not load current event details.", error);
      }
    }
    let message: Awaited<ReturnType<typeof renderTicketEmail>>;
    try {
      message = await renderTicketEmail(activeTickets.map((ticket) => {
        const event = events.get(ticket.project_id);
        if (!event) throw new Error("Missing current event.");
        return {
          event,
          code: ticket.ticket_code,
          qrToken: ticket.qr_token,
          firstName: ticket.first_name,
          lastName: ticket.last_name,
        };
      }));
    } catch (error) {
      throw new PreparationError("render_failed", "Could not render the ticket email.", error);
    }
    prepared = { from, apiKey, recipient: order.user_email, message };
  } catch (error) {
    const code = error instanceof PreparationError ? error.code : "internal_error";
    if (await record("failed", null, code) === "already_accepted") return "accepted";
    throw new Error("Ticket email preparation failed.", { cause: error });
  }

  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${prepared.apiKey}`,
        "User-Agent": "diaspora-ticketing/0.1",
        "Content-Type": "application/json",
        "Idempotency-Key": `ticket-email/${attemptId}`,
      },
      body: JSON.stringify({
        from: prepared.from,
        to: [prepared.recipient],
        subject: prepared.message.subject,
        html: prepared.message.html,
        text: prepared.message.text,
        attachments: prepared.message.attachments.map((attachment) => ({
          filename: attachment.filename,
          content: attachment.content.toString("base64"),
          content_type: attachment.contentType,
          content_id: attachment.contentId,
        })),
        tags: [{ name: "ticket_email_attempt", value: attemptId }],
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    const code = error instanceof Error && error.name === "TimeoutError" ? "provider_timeout" : "provider_error";
    if (await record("unknown", null, code) === "already_accepted") return "accepted";
    throw new Error("Ticket email outcome is unknown; do not retry without verification.", { cause: error });
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    if (await record("unknown", null, "provider_error") === "already_accepted") return "accepted";
    throw new Error("Ticket email outcome is unknown; provider response was invalid.");
  }
  if (response.ok && isObject(body) && typeof body.id === "string" && body.id.trim()) {
    await record("accepted", body.id, null);
    return "accepted";
  }
  if (!response.ok && isObject(body) && typeof body.name === "string"
    && rejectedNames.get(response.status)?.includes(body.name)) {
    if (await record("failed", null, "provider_rejected") === "already_accepted") return "accepted";
    throw new Error("Ticket email was rejected by the provider.");
  }
  if (await record("unknown", null, "provider_error") === "already_accepted") return "accepted";
  throw new Error("Ticket email outcome is unknown; do not retry without verification.");
}
