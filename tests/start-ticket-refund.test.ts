import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ db: vi.fn(), stripe: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.db }));
vi.mock("@/lib/stripe", () => ({ getStripe: mocks.stripe }));
import { startTestTicketRefund } from "@/lib/ticket-refunds";

const refundId = "00000000-0000-4000-8000-000000000001";
const orderId = "00000000-0000-4000-8000-000000000002";
const attemptId = "00000000-0000-4000-8000-000000000003";
const refund = { id: refundId, order_id: orderId, kind: "ticket", amount: 2500, version: 0, status: "reserved", stripe_refund_id: null };
const order = {
  id: orderId, status: "fulfilled", checkout_attempt_id: attemptId, checkout_session_id: "cs_test_checkout",
  stripe_payment_intent_id: "pi_test", amount_total: 5000, currency: "usd",
};

describe("test ticket refund", () => {
  const rpc = vi.fn();
  const create = vi.fn();
  const list = vi.fn();
  const retrieveRefund = vi.fn();
  const retrieveSession = vi.fn();
  const retrievePayment = vi.fn();
  let ledger: object[];
  let currentRefund: object;
  let charge: object;
  let currentOrder: typeof order;
  beforeEach(() => {
    vi.clearAllMocks();
    ledger = [{ ...refund, stripe_status: null }];
    currentRefund = { ...refund };
    currentOrder = { ...order };
    charge = {
      id: "ch_test", payment_intent: "pi_test", livemode: false, status: "succeeded", paid: true,
      disputed: false, currency: "usd", amount: 5000, amount_captured: 5000, amount_refunded: 0,
    };
    rpc.mockImplementation(async (name: string) => {
      if (name === "claim_ticket_refund") {
        currentRefund = { ...refund, status: "unknown", version: 1 };
        return { data: "claimed", error: null };
      }
      if (name === "record_ticket_refund_outcome") return { data: "updated", error: null };
      throw new Error("Unexpected RPC");
    });
    mocks.db.mockReturnValue({
      rpc,
      from: (table: string) => ({
        select: () => ({ eq: () => ({
          single: async () => ({ data: table === "ticket_refunds" ? currentRefund : currentOrder, error: null }),
          order: () => ({ range: async () => ({ data: ledger, error: null }) }),
        }) }),
      }),
    });
    const payment = {
      id: "pi_test", livemode: false, status: "succeeded", currency: "usd",
      amount: 5000, amount_received: 5000, latest_charge: "ch_test",
    };
    list.mockResolvedValue({ data: [], has_more: false });
    create.mockResolvedValue({ id: "re_ticket" });
    retrieveRefund.mockResolvedValue({
      id: "re_ticket", metadata: { ticket_refund_id: refundId }, payment_intent: "pi_test",
      amount: 2500, currency: "usd", status: "succeeded",
    });
    retrieveSession.mockResolvedValue({
        id: "cs_test_checkout", livemode: false, mode: "payment", status: "complete", payment_status: "paid",
        metadata: { ticket_checkout_attempt_id: attemptId }, client_reference_id: attemptId,
        payment_intent: "pi_test", amount_total: 5000, currency: "usd",
    });
    retrievePayment.mockResolvedValue(payment);
    mocks.stripe.mockReturnValue({
      checkout: { sessions: { retrieve: retrieveSession } },
      paymentIntents: { retrieve: retrievePayment },
      charges: { retrieve: vi.fn().mockImplementation(async () => charge) },
      refunds: { list, create, retrieve: retrieveRefund },
    });
  });

  afterEach(() => vi.unstubAllEnvs());

  it("verifies and reconciles a live ticket refund in live mode", async () => {
    vi.stubEnv("TICKETING_PAYMENT_MODE", "live");
    currentOrder = { ...order, checkout_session_id: "cs_live_checkout" };
    retrieveSession.mockResolvedValue({
      id: "cs_live_checkout", livemode: true, mode: "payment", status: "complete", payment_status: "paid",
      metadata: { ticket_checkout_attempt_id: attemptId }, client_reference_id: attemptId,
      payment_intent: "pi_test", amount_total: 5000, currency: "usd",
    });
    retrievePayment.mockResolvedValue({
      id: "pi_test", livemode: true, status: "succeeded", currency: "usd",
      amount: 5000, amount_received: 5000, latest_charge: "ch_test",
    });
    charge = { ...charge, livemode: true };
    await expect(startTestTicketRefund(refundId)).resolves.toBe("updated");
    expect(create).toHaveBeenCalledOnce();
  });

  it("claims once before submitting a test refund and verifies the outcome", async () => {
    await expect(startTestTicketRefund(refundId)).resolves.toBe("updated");
    expect(rpc).toHaveBeenCalledWith("claim_ticket_refund", { p_refund_id: refundId });
    expect(create).toHaveBeenCalledWith({
      payment_intent: "pi_test", amount: 2500, metadata: { ticket_refund_id: refundId },
    }, { idempotencyKey: `ticket-refund-${refundId}`, maxNetworkRetries: 0 });
    expect(rpc.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
    expect(rpc).toHaveBeenCalledWith("record_ticket_refund_outcome", expect.objectContaining({ p_expected_version: 1 }));
  });

  it("does not submit when Stripe contains an external refund", async () => {
    list.mockResolvedValue({ data: [{ id: "re_external" }], has_more: false });
    await expect(startTestTicketRefund(refundId)).rejects.toThrow("manual reconciliation");
    expect(create).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("blocks another refund when a previous outcome is unknown", async () => {
    ledger.push({ ...refund, id: "00000000-0000-4000-8000-000000000004", status: "unknown", stripe_status: null });
    await expect(startTestTicketRefund(refundId)).rejects.toThrow("requires review");
    expect(create).not.toHaveBeenCalled();
  });

  it("preserves an unknown outcome after a lost Stripe response", async () => {
    create.mockRejectedValue(new Error("network"));
    await expect(startTestTicketRefund(refundId)).rejects.toThrow("outcome is unknown");
    await expect(startTestTicketRefund(refundId)).rejects.toThrow("not available to start");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("permits a later refund only when prior Stripe and ledger amounts match", async () => {
    const previous = "00000000-0000-4000-8000-000000000004";
    ledger.push({ id: previous, amount: 1000, status: "succeeded", stripe_refund_id: "re_previous", stripe_status: "succeeded" });
    charge = { ...charge, amount_refunded: 1000 };
    list.mockResolvedValue({ data: [{
      id: "re_previous", metadata: { ticket_refund_id: previous }, payment_intent: "pi_test",
      amount: 1000, currency: "usd", status: "succeeded",
    }], has_more: false });
    await expect(startTestTicketRefund(refundId)).resolves.toBe("updated");
  });

  it("does not submit when the Stripe refund balance disagrees with the ledger", async () => {
    charge = { ...charge, amount_refunded: 1000 };
    await expect(startTestTicketRefund(refundId)).rejects.toThrow("manual reconciliation");
    expect(rpc).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("does not submit when another worker has already claimed the refund", async () => {
    rpc.mockResolvedValueOnce({ data: "already_started", error: null });
    await expect(startTestTicketRefund(refundId)).rejects.toThrow("not claimed");
    expect(create).not.toHaveBeenCalled();
  });
});
