import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn(), getStripe: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock("@/lib/stripe", () => ({ getStripe: mocks.getStripe }));

import { reconcileCapacityRefund, startTestCapacityRefund } from "@/lib/capacity-refunds";

const refundId = "00000000-0000-4000-8000-000000000abc";
const stripeRefundId = "re_test_refund";
const record = {
  id: refundId, order_id: "00000000-0000-4000-8000-000000000001", kind: "capacity", payment_intent_id: "pi_test_payment", amount: 7000,
  currency: "usd", version: 0, stripe_refund_id: null, status: "reserved",
};
const payment = {
  id: "pi_test_payment", livemode: false, status: "succeeded", currency: "usd",
  amount: 7000, amount_received: 7000, latest_charge: "ch_test_payment",
};
const charge = {
  id: "ch_test_payment", payment_intent: "pi_test_payment", livemode: false,
  status: "succeeded", paid: true, currency: "usd", amount: 7000,
  amount_captured: 7000, amount_refunded: 0, refunded: false, disputed: false,
};
const stripeRefund = {
  id: stripeRefundId, metadata: { capacity_refund_id: refundId },
  payment_intent: "pi_test_payment", amount: 7000, currency: "usd", status: "succeeded",
};

describe("test-mode capacity refund initiation", () => {
  const retrievePayment = vi.fn();
  const retrieveCharge = vi.fn();
  const listRefunds = vi.fn();
  const createRefund = vi.fn();
  const retrieveRefund = vi.fn();
  const rpc = vi.fn();
  let stored: typeof record;

  beforeEach(() => {
    vi.clearAllMocks();
    stored = { ...record };
    retrievePayment.mockResolvedValue({ ...payment });
    retrieveCharge.mockResolvedValue({ ...charge });
    listRefunds.mockResolvedValue({ data: [], has_more: false });
    createRefund.mockResolvedValue({ ...stripeRefund });
    retrieveRefund.mockResolvedValue({ ...stripeRefund });
    rpc.mockImplementation(async (name: string) => {
      if (name === "claim_capacity_refund") {
        if (stored.status !== "reserved") return { data: "already_started", error: null };
        stored.status = "unknown";
        stored.version++;
        return { data: "claimed", error: null };
      }
      if (name === "record_capacity_refund_outcome") {
        stored.status = "succeeded";
        stored.version++;
        return { data: "updated", error: null };
      }
      throw new Error("Unexpected RPC");
    });
    mocks.getSupabaseAdmin.mockReturnValue({
      from: () => ({ select: () => ({ eq: () => ({
        single: async () => ({ data: { ...stored }, error: null }),
      }) }) }),
      rpc,
    });
    mocks.getStripe.mockReturnValue({
      paymentIntents: { retrieve: retrievePayment },
      charges: { retrieve: retrieveCharge },
      refunds: { list: listRefunds, create: createRefund, retrieve: retrieveRefund },
    });
  });

  afterEach(() => vi.unstubAllEnvs());

  it("verifies and reconciles a live capacity refund in live mode", async () => {
    vi.stubEnv("TICKETING_PAYMENT_MODE", "live");
    retrievePayment.mockResolvedValue({ ...payment, livemode: true });
    retrieveCharge.mockResolvedValue({ ...charge, livemode: true });
    await expect(startTestCapacityRefund(refundId)).resolves.toBe("updated");
    expect(createRefund).toHaveBeenCalledOnce();
  });

  it("claims once before creating and reconciling the full test refund", async () => {
    await expect(startTestCapacityRefund(refundId.toUpperCase())).resolves.toBe("updated");
    expect(createRefund).toHaveBeenCalledWith({
      payment_intent: payment.id, amount: 7000, metadata: { capacity_refund_id: refundId },
    }, { idempotencyKey: `capacity-refund-${refundId}`, maxNetworkRetries: 0 });
    expect(rpc.mock.calls[0]).toEqual(["claim_capacity_refund", { p_refund_id: refundId }]);
    expect(rpc.mock.invocationCallOrder[0]).toBeLessThan(createRefund.mock.invocationCallOrder[0]);
    expect(rpc.mock.calls[1][1].p_expected_version).toBe(1);
    expect(stored.status).toBe("succeeded");
  });

  it("blocks a second creation after Stripe accepts but its response is lost", async () => {
    createRefund.mockRejectedValueOnce(new Error("response lost"));
    await expect(startTestCapacityRefund(refundId)).rejects.toThrow("outcome is unknown");
    expect(stored.status).toBe("unknown");
    await expect(startTestCapacityRefund(refundId)).rejects.toThrow("already started");
    expect(createRefund).toHaveBeenCalledTimes(1);
    await expect(reconcileCapacityRefund(refundId, stripeRefundId)).resolves.toBe("updated");
  });

  it("permits only one of two concurrent callers to create a refund", async () => {
    const results = await Promise.allSettled([
      startTestCapacityRefund(refundId),
      startTestCapacityRefund(refundId),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(createRefund).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["live payment", { livemode: true }],
    ["incomplete payment", { amount_received: 6999 }],
  ])("rejects a %s before claiming", async (_label, change) => {
    retrievePayment.mockResolvedValue({ ...payment, ...change });
    await expect(startTestCapacityRefund(refundId)).rejects.toThrow("payment does not match");
    expect(rpc).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
  });

  it.each([
    ["previous refund", { amount_refunded: 1 }],
    ["dispute", { disputed: true }],
    ["different payment", { payment_intent: "pi_other" }],
  ])("rejects a charge with %s", async (_label, change) => {
    retrieveCharge.mockResolvedValue({ ...charge, ...change });
    await expect(startTestCapacityRefund(refundId)).rejects.toThrow("not eligible");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("blocks external refund history before claiming", async () => {
    listRefunds.mockResolvedValue({ data: [{ id: "re_other" }], has_more: false });
    await expect(startTestCapacityRefund(refundId)).rejects.toThrow("manual reconciliation");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not create if the claim response is lost", async () => {
    rpc.mockImplementationOnce(async () => {
      stored.status = "unknown";
      return { data: null, error: new Error("response lost") };
    });
    await expect(startTestCapacityRefund(refundId)).rejects.toThrow("reconcile before retrying");
    expect(createRefund).not.toHaveBeenCalled();
    await expect(startTestCapacityRefund(refundId)).rejects.toThrow("already started");
  });

  it("surfaces the Stripe ID if outcome reconciliation fails", async () => {
    retrieveRefund.mockRejectedValueOnce(new Error("Stripe unavailable"));
    await expect(startTestCapacityRefund(refundId)).rejects.toThrow(`Stripe refund ${stripeRefundId}`);
    expect(stored.status).toBe("unknown");
    expect(createRefund).toHaveBeenCalledTimes(1);
  });
});
