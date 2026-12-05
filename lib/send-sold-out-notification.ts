import "server-only";
import { uuidPattern } from "@/lib/admin-api";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

export async function sendSoldOutNotification(orderId: string) {
  return sendNotification(orderId, null);
}

export async function retryFailedSoldOutNotification(orderId: string, attemptId: string, actorId: string) {
  return sendNotification(orderId, { attemptId, actorId });
}

async function sendNotification(orderId: string, retry: { attemptId: string; actorId: string } | null) {
  if (!uuidPattern.test(orderId) || (retry && (!uuidPattern.test(retry.attemptId) || !uuidPattern.test(retry.actorId)))) {
    throw new Error("Invalid sold-out notification identifiers.");
  }
  const db = getSupabaseAdmin();
  const { data: reservation, error } = await db.rpc(
    retry ? "reserve_failed_sold_out_notification_retry" : "reserve_sold_out_notification",
    retry ? { p_order_id: orderId, p_attempt_id: retry.attemptId, p_requested_by: retry.actorId } : { p_order_id: orderId },
  );
  if (error) throw new Error("Could not reserve sold-out notification.", { cause: error });
  if (reservation === "already_exists") {
    if (retry) return "already_exists";
    const { data: existing, error: existingError } = await db.from("sold_out_notifications")
      .select("status").eq("order_id", orderId).single();
    if (existingError || !existing || existing.status !== "accepted") {
      throw new Error("Sold-out notification requires operator review.", { cause: existingError });
    }
    return;
  }
  if (reservation !== "created") throw new Error("Invalid sold-out notification reservation.");

  async function record(status: "accepted" | "failed" | "unknown", providerId: string | null = null) {
    const args = { p_order_id: orderId, p_status: status, p_provider_email_id: providerId };
    const { data, error: resultError } = await db.rpc(
      retry ? "record_sold_out_notification_retry" : "record_sold_out_notification",
      retry ? { ...args, p_attempt_id: retry.attemptId } : args,
    );
    if (resultError || (data !== "updated" && data !== "already_current")) {
      throw new Error("Could not record sold-out notification outcome.", { cause: resultError });
    }
  }

  const { data: order, error: orderError } = await db.from("ticket_orders")
    .select("id, user_email, amount_total, status").eq("id", orderId).single();
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (orderError || !order || order.id !== orderId || typeof order.user_email !== "string"
    || !order.user_email.trim() || typeof order.amount_total !== "number"
    || !Number.isSafeInteger(order.amount_total) || order.amount_total < 0
    || !["capacity_exceeded", "refunded"].includes(order.status) || !apiKey?.trim() || !from?.trim()) {
    await record("failed");
    throw new Error("Could not prepare sold-out notification.", { cause: orderError });
  }
  const text = order.amount_total > 0
    ? "Unfortunately, the event sold out before your order could be fulfilled. No tickets were issued. A full refund is required and may take some time. Please contact The Diaspora Project if you need assistance."
    : "Unfortunately, the event sold out before your order could be fulfilled. No tickets were issued and no payment was collected. Please contact The Diaspora Project if you need assistance.";
  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json",
        "Idempotency-Key": retry ? `sold-out-retry/${retry.attemptId}` : `sold-out/${orderId}`,
      },
      body: JSON.stringify({
        from, to: [order.user_email], subject: "Your ticket order update", text,
        tags: [{ name: "sold_out_order", value: orderId }],
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (cause) {
    await record("unknown");
    throw new Error("Sold-out notification outcome is unknown.", { cause });
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (cause) {
    await record("unknown");
    throw new Error("Sold-out notification response was invalid.", { cause });
  }
  if (response.ok && typeof body === "object" && body !== null
    && "id" in body && typeof body.id === "string" && body.id.trim()) {
    await record("accepted", body.id);
    return "accepted";
  }
  await record("unknown");
  throw new Error("Sold-out notification outcome is unknown.");
}
