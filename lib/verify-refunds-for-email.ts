import "server-only";
import { getStripe } from "@/lib/stripe";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { uuidPattern } from "@/lib/admin-api";

export async function verifyRefundsForEmail(orderId: string, attemptId: string, paymentId: string, refundedAmount: number) {
  const db = getSupabaseAdmin();
  const { data: order, error } = await db.from("ticket_orders")
    .select("id, checkout_attempt_id, stripe_payment_intent_id").eq("id", orderId).single();
  if (error || !order || order.id !== orderId || order.checkout_attempt_id !== attemptId
    || order.stripe_payment_intent_id !== paymentId) {
    throw new Error("Email order does not match the verified payment.", { cause: error });
  }
  const recorded = new Map<string, { id: string; ticketId: string; amount: number; status: string }>();
  const refundedTickets = new Set<string>();
  for (let offset = 0; ; offset += 500) {
    const { data: rows, error: rowsError } = await db.from("ticket_refunds")
      .select("id, ticket_id, amount, status, stripe_refund_id, stripe_status")
      .eq("order_id", orderId).order("id").range(offset, offset + 499);
    if (rowsError || !Array.isArray(rows)) throw new Error("Could not verify ticket refunds.", { cause: rowsError });
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || !uuidPattern.test(row.id)
        || typeof row.ticket_id !== "string" || !uuidPattern.test(row.ticket_id)
        || !Number.isSafeInteger(row.amount) || row.amount <= 0
        || !["succeeded", "failed", "canceled"].includes(row.status)
        || typeof row.stripe_refund_id !== "string" || row.stripe_status !== row.status
        || recorded.has(row.stripe_refund_id)) {
        throw new Error("Ticket refund requires review before resending email.");
      }
      recorded.set(row.stripe_refund_id, { id: row.id, ticketId: row.ticket_id, amount: row.amount, status: row.status });
      if (row.status === "succeeded") {
        if (refundedTickets.has(row.ticket_id)) throw new Error("Duplicate refunded ticket.");
        refundedTickets.add(row.ticket_id);
      }
    }
    if (rows.length < 500) break;
  }
  const seen = new Set<string>();
  let total = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await getStripe().refunds.list({
      payment_intent: paymentId, limit: 100, ...(cursor ? { starting_after: cursor } : {}),
    });
    for (const refund of page.data) {
      const expected = recorded.get(refund.id);
      const actualPayment = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
      if (!expected || seen.has(refund.id) || refund.metadata?.ticket_refund_id !== expected.id
        || actualPayment !== paymentId || refund.amount !== expected.amount || refund.currency !== "usd"
        || refund.status !== expected.status) {
        throw new Error("Stripe refunds require review before resending email.");
      }
      seen.add(refund.id);
      if (refund.status === "succeeded") total += refund.amount;
    }
    if (!page.has_more) break;
    const next = page.data.at(-1)?.id;
    if (!next || next === cursor) throw new Error("Invalid Stripe refund pagination.");
    cursor = next;
  }
  if (seen.size !== recorded.size || total !== refundedAmount) {
    throw new Error("Stripe refund balance requires review before resending email.");
  }
  return [...refundedTickets];
}
