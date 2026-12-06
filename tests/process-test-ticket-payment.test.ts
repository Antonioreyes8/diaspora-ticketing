import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  db: vi.fn(), bind: vi.fn(), verify: vi.fn(), send: vi.fn(), startRefund: vi.fn(), notify: vi.fn(),
}));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.db }));
vi.mock("@/lib/bind-ticket-checkout-session", () => ({ bindTicketCheckoutSession: mocks.bind }));
vi.mock("@/lib/verify-ticket-checkout", () => ({ verifyTicketCheckout: mocks.verify }));
vi.mock("@/lib/send-ticket-email", () => ({ sendInitialTicketEmail: mocks.send }));
vi.mock("@/lib/capacity-refunds", () => ({ startTestCapacityRefund: mocks.startRefund }));
vi.mock("@/lib/send-sold-out-notification", () => ({ sendSoldOutNotification: mocks.notify }));

import { processTestTicketPayment } from "@/lib/process-test-ticket-payment";

const attemptId = "00000000-0000-4000-8000-000000000001";
const orderId = "00000000-0000-4000-8000-000000000002";
const refundId = "00000000-0000-4000-8000-000000000003";
const sessionId = "cs_test_checkout";

describe("test payment processing", () => {
  let order: { id: string; checkout_session_id: string; status: string; ticket_email_status?: string } | null;
  let refundStatus: string;
  let emailAttempt: { id: string; status: string } | null;
  let fulfillmentStatus: string;
  const rpc = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    order = null;
    refundStatus = "reserved";
    emailAttempt = null;
    fulfillmentStatus = "fulfilled";
    mocks.bind.mockResolvedValue(undefined);
    mocks.verify.mockResolvedValue({
      paymentIntentId: "pi_test", email: "test@example.invalid", firstName: "Test", lastName: "Buyer",
      amountTotal: 2500, currency: "usd",
    });
    mocks.send.mockResolvedValue("accepted");
    mocks.startRefund.mockResolvedValue("updated");
    mocks.notify.mockResolvedValue(undefined);
    rpc.mockImplementation(async (name: string) => {
      if (name === "fulfill_checkout_attempt") {
        order = { id: orderId, checkout_session_id: sessionId, status: fulfillmentStatus };
        return { data: fulfillmentStatus, error: null };
      }
      return { data: [{ outcome: "reserved", refund_id: refundId }], error: null };
    });
    mocks.db.mockReturnValue({
      rpc,
      from: (table: string) => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({
          data: table === "ticket_orders" ? order
            : table === "ticket_email_attempts" ? emailAttempt
            : { id: refundId, order_id: orderId, status: refundStatus, kind: "capacity" },
          error: null,
        }) }) }),
      }),
    });
  });

  it("verifies before fulfillment and sends one initial email", async () => {
    await processTestTicketPayment(attemptId, sessionId, "evt_test");
    expect(mocks.bind).toHaveBeenCalledWith(attemptId, sessionId);
    expect(mocks.verify).toHaveBeenCalledWith(attemptId, sessionId);
    expect(rpc).toHaveBeenCalledWith("fulfill_checkout_attempt", expect.objectContaining({
      p_attempt_id: attemptId, p_checkout_session_id: sessionId, p_amount_total: 2500,
    }));
    expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(rpc.mock.invocationCallOrder[0]);
    expect(mocks.send).toHaveBeenCalledWith(orderId, orderId);
  });

  it("does not fulfill or send when payment verification fails", async () => {
    mocks.verify.mockRejectedValue(new Error("not paid"));
    await expect(processTestTicketPayment(attemptId, sessionId, "evt_test")).rejects.toThrow("not paid");
    expect(rpc).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("reserves the entire sold-out refund and never sends tickets", async () => {
    fulfillmentStatus = "capacity_exceeded";
    await processTestTicketPayment(attemptId, sessionId, "evt_test");
    expect(rpc).toHaveBeenCalledWith("reserve_capacity_refund", { p_order_id: orderId });
    expect(mocks.startRefund).toHaveBeenCalledWith(refundId);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(orderId);
  });

  it("notifies free sold-out buyers without starting a refund", async () => {
    fulfillmentStatus = "capacity_exceeded";
    rpc.mockImplementation(async (name: string) => {
      if (name === "fulfill_checkout_attempt") {
        order = { id: orderId, checkout_session_id: sessionId, status: fulfillmentStatus };
        return { data: fulfillmentStatus, error: null };
      }
      return { data: [{ outcome: "no_payment_required", refund_id: null }], error: null };
    });
    await processTestTicketPayment(attemptId, sessionId, "evt_test");
    expect(mocks.startRefund).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(orderId);
  });

  it("still notifies the buyer if refund initiation is ambiguous", async () => {
    fulfillmentStatus = "capacity_exceeded";
    mocks.startRefund.mockRejectedValue(new Error("refund unknown"));
    await expect(processTestTicketPayment(attemptId, sessionId, "evt_test")).rejects.toThrow("Could not process sold-out refund");
    expect(mocks.notify).toHaveBeenCalledWith(orderId);
  });

  it("does not retry an ambiguous refund on duplicate webhook delivery", async () => {
    order = { id: orderId, checkout_session_id: sessionId, status: "capacity_exceeded" };
    refundStatus = "unknown";
    await processTestTicketPayment(attemptId, sessionId, "evt_duplicate");
    expect(mocks.startRefund).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(orderId);
  });

  it("recovers a missed notification after a refund completes", async () => {
    order = { id: orderId, checkout_session_id: sessionId, status: "refunded" };
    await processTestTicketPayment(attemptId, sessionId, "evt_duplicate");
    expect(mocks.notify).toHaveBeenCalledWith(orderId);
    expect(mocks.startRefund).not.toHaveBeenCalled();
  });

  it("does not resend an existing initial email on duplicate delivery", async () => {
    order = { id: orderId, checkout_session_id: sessionId, status: "fulfilled", ticket_email_status: "accepted" };
    emailAttempt = { id: orderId, status: "accepted" };
    mocks.send.mockResolvedValue("already_exists");
    await processTestTicketPayment(attemptId, sessionId, "evt_duplicate");
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledWith(orderId, orderId);
  });

  it("reports an unresolved existing email without sending it again", async () => {
    order = { id: orderId, checkout_session_id: sessionId, status: "fulfilled", ticket_email_status: "unknown" };
    emailAttempt = { id: orderId, status: "unknown" };
    mocks.send.mockResolvedValue("already_exists");
    await expect(processTestTicketPayment(attemptId, sessionId, "evt_duplicate")).rejects.toThrow("operator review");
    expect(mocks.verify).not.toHaveBeenCalled();
  });
});
