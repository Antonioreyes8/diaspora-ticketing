import "server-only";
import { uuidPattern } from "@/lib/admin-api";
import { bindTicketCheckoutSession } from "@/lib/bind-ticket-checkout-session";
import { startTestCapacityRefund } from "@/lib/capacity-refunds";
import { sendInitialTicketEmail } from "@/lib/send-ticket-email";
import { sendSoldOutNotification } from "@/lib/send-sold-out-notification";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { verifyTicketCheckout } from "@/lib/verify-ticket-checkout";
import { isTicketCheckoutSessionId } from "@/lib/ticketing-mode";

type Order = {
  id: string;
  checkout_session_id: string;
  status: "fulfilled" | "capacity_exceeded" | "refunded";
};

function isOrder(value: unknown): value is Order {
  return typeof value === "object" && value !== null
    && "id" in value && typeof value.id === "string" && uuidPattern.test(value.id)
    && "checkout_session_id" in value && typeof value.checkout_session_id === "string"
    && "status" in value && (value.status === "fulfilled" || value.status === "capacity_exceeded" || value.status === "refunded");
}

export async function processTestTicketPayment(attemptId: string, sessionId: string, eventId: string) {
  if (!uuidPattern.test(attemptId) || !isTicketCheckoutSessionId(sessionId)
    || !/^evt_[A-Za-z0-9_]+$/.test(eventId)) {
    throw new Error("Invalid payment event.");
  }
  attemptId = attemptId.toLowerCase();
  await bindTicketCheckoutSession(attemptId, sessionId);
  const db = getSupabaseAdmin();

  async function loadOrder(): Promise<Order | null> {
    const { data, error } = await db.from("ticket_orders")
      .select("id, checkout_session_id, status").eq("checkout_attempt_id", attemptId).maybeSingle();
    if (error) throw new Error("Could not load ticket order.", { cause: error });
    if (data === null) return null;
    if (!isOrder(data) || data.checkout_session_id !== sessionId) throw new Error("Invalid ticket order.");
    return data;
  }

  let order = await loadOrder();
  if (!order) {
    const verified = await verifyTicketCheckout(attemptId, sessionId);
    const { data: result, error } = await db.rpc("fulfill_checkout_attempt", {
      p_attempt_id: attemptId,
      p_checkout_session_id: sessionId,
      p_stripe_event_id: eventId,
      p_payment_intent_id: verified.paymentIntentId,
      p_user_email: verified.email,
      p_first_name: verified.firstName,
      p_last_name: verified.lastName,
      p_amount_total: verified.amountTotal,
      p_currency: verified.currency,
    });
    if (error || !["fulfilled", "already_fulfilled", "capacity_exceeded", "refunded"].includes(result)) {
      throw new Error("Could not fulfill checkout.", { cause: error });
    }
    order = await loadOrder();
    if (!order) throw new Error("Fulfilled checkout has no order.");
  }

  if (order.status === "refunded") {
    await sendSoldOutNotification(order.id);
    return;
  }
  if (order.status === "fulfilled") {
    const { data: attempt, error } = await db.from("ticket_email_attempts")
      .select("id").eq("id", order.id).maybeSingle();
    if (error) throw new Error("Could not load initial email attempt.", { cause: error });
    if (!attempt) await verifyTicketCheckout(attemptId, sessionId);
    const result = await sendInitialTicketEmail(order.id, order.id);
    if (result === "already_exists") {
      const { data: existing, error: existingError } = await db.from("ticket_orders")
        .select("ticket_email_status").eq("id", order.id).maybeSingle();
      if (existingError || !existing || existing.ticket_email_status !== "accepted") {
        throw new Error("Ticket email requires operator review.", { cause: existingError });
      }
    }
    return;
  }

  let refundFailure: Error | null = null;
  try {
    const { data: reservations, error } = await db.rpc("reserve_capacity_refund", { p_order_id: order.id });
    if (error || !Array.isArray(reservations) || reservations.length !== 1) {
      throw new Error("Could not reserve sold-out refund.", { cause: error });
    }
    const reservation = reservations[0];
    if (reservation.outcome !== "no_payment_required" || reservation.refund_id !== null) {
      if ((reservation.outcome !== "reserved" && reservation.outcome !== "already_reserved")
        || typeof reservation.refund_id !== "string" || !uuidPattern.test(reservation.refund_id)) {
        throw new Error("Invalid sold-out refund reservation.");
      }
      const { data: refund, error: refundError } = await db.from("ticket_refunds")
        .select("id, order_id, status, kind").eq("id", reservation.refund_id).maybeSingle();
      if (refundError || !refund || refund.id !== reservation.refund_id || refund.order_id !== order.id
        || refund.kind !== "capacity"
        || !["reserved", "unknown", "pending", "succeeded", "failed", "canceled"].includes(refund.status)) {
        throw new Error("Could not load sold-out refund.", { cause: refundError });
      }
      if (refund.status === "reserved") await startTestCapacityRefund(refund.id);
    }
  } catch (error) {
    refundFailure = new Error("Could not process sold-out refund.", { cause: error });
  }
  try {
    await sendSoldOutNotification(order.id);
  } catch (error) {
    if (refundFailure) console.error("Could not process sold-out refund", refundFailure);
    throw error;
  }
  if (refundFailure) throw refundFailure;
}
