import "server-only";
import { uuidPattern } from "@/lib/admin-api";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function findTicketEmailCandidates(orderId: string, cursor: string | null) {
  if (!uuidPattern.test(orderId) || (cursor !== null && !uuidPattern.test(cursor))) {
    throw new Error("Invalid email candidate search.");
  }
  const db = getSupabaseAdmin();
  const { data: attempt, error: attemptError } = await db.from("ticket_email_attempts")
    .select("id, order_id, status").eq("order_id", orderId)
    .in("status", ["pending", "unknown"]).maybeSingle();
  if (attemptError) throw new Error("Could not load the unresolved email attempt.", { cause: attemptError });
  if (attempt === null) return { attemptId: null, candidates: [], nextCursor: null };
  if (!attempt || typeof attempt.id !== "string" || !uuidPattern.test(attempt.id)
    || attempt.order_id !== orderId || (attempt.status !== "pending" && attempt.status !== "unknown")) {
    throw new Error("Invalid unresolved email attempt.");
  }
  const { data: order, error: orderError } = await db.from("ticket_orders")
    .select("user_email").eq("id", orderId).single();
  if (orderError) throw new Error("Could not load the ticket order.", { cause: orderError });
  if (!order || typeof order.user_email !== "string" || !order.user_email.trim()) {
    throw new Error("Invalid order recipient.");
  }
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey?.trim()) throw new Error("Resend API key is not configured.");

  const url = new URL("https://api.resend.com/emails");
  url.searchParams.set("limit", "100");
  if (cursor) url.searchParams.set("after", cursor);
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": "diaspora-ticketing/0.1" },
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Could not search Resend emails.");
  const data: unknown = await response.json();
  if (!isObject(data) || data.object !== "list" || typeof data.has_more !== "boolean"
    || !Array.isArray(data.data) || data.data.length > 100) {
    throw new Error("Invalid Resend email list.");
  }
  const candidates: string[] = [];
  const ids = new Set<string>();
  const recipient = order.user_email.trim().toLowerCase();
  for (const email of data.data) {
    if (!isObject(email) || typeof email.id !== "string" || !uuidPattern.test(email.id)
      || ids.has(email.id) || !Array.isArray(email.to)
      || !email.to.every((value: unknown) => typeof value === "string")) {
      throw new Error("Invalid Resend email list.");
    }
    ids.add(email.id);
    if (email.to.length === 1 && email.to[0].trim().toLowerCase() === recipient) candidates.push(email.id);
  }
  const last = data.data.at(-1);
  const nextCursor = data.has_more && isObject(last) && typeof last.id === "string" ? last.id : null;
  if (data.has_more && (!nextCursor || nextCursor === cursor)) {
    throw new Error("Invalid Resend email pagination.");
  }
  return { attemptId: attempt.id, candidates, nextCursor };
}
