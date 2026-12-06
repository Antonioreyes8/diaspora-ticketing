import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn(), getStripe: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock("@/lib/stripe", () => ({ getStripe: mocks.getStripe }));

import { adminReconcileCapacityRefund, reconcileCapacityRefund } from "@/lib/capacity-refunds";

const refundId = "00000000-0000-4000-8000-000000000abc";
const stripeRefundId = "re_test_refund";
const orderId = "00000000-0000-4000-8000-000000000001";
const actorId = "00000000-0000-4000-8000-000000000002";
const record = {
  id: refundId, order_id: orderId, kind: "capacity", payment_intent_id: "pi_test_payment", amount: 7000,
  currency: "usd", version: 3, stripe_refund_id: null, status: "unknown",
};
const stripeRefund = {
  id: stripeRefundId, metadata: { capacity_refund_id: refundId },
  payment_intent: "pi_test_payment", amount: 7000, currency: "usd", status: "succeeded",
};
const payment = {
  id: "pi_test_payment", livemode: false, status: "succeeded",
  currency: "usd", amount: 7000, amount_received: 7000,
};

describe("reconcileCapacityRefund", () => {
  const retrieveRefund = vi.fn();
  const retrievePayment = vi.fn();
  const rpc = vi.fn();
  let stored: unknown;
  let databaseError: Error | null;

  beforeEach(() => {
    vi.clearAllMocks();
    stored = { ...record };
    databaseError = null;
    retrieveRefund.mockResolvedValue({ ...stripeRefund });
    retrievePayment.mockResolvedValue({ ...payment });
    rpc.mockResolvedValue({ data: "updated", error: null });
    mocks.getStripe.mockReturnValue({
      refunds: { retrieve: retrieveRefund },
      paymentIntents: { retrieve: retrievePayment },
    });
    mocks.getSupabaseAdmin.mockReturnValue({
      from: () => ({ select: () => ({ eq: () => ({
        single: async () => ({ data: stored, error: databaseError }),
      }) }) }),
      rpc,
    });
  });

  it("verifies the latest test refund and records it using the version read before Stripe", async () => {
    await expect(reconcileCapacityRefund(refundId.toUpperCase(), stripeRefundId)).resolves.toBe("updated");
    expect(retrieveRefund).toHaveBeenCalledWith(stripeRefundId);
    expect(retrievePayment).toHaveBeenCalledWith("pi_test_payment");
    expect(rpc).toHaveBeenCalledWith("record_capacity_refund_outcome", {
      p_refund_id: refundId, p_expected_version: 3, p_stripe_refund_id: stripeRefundId,
      p_payment_intent_id: "pi_test_payment", p_amount: 7000, p_currency: "usd",
      p_stripe_status: "succeeded",
    });
  });

  it.each([
    ["refund ID", { id: "re_other" }],
    ["metadata", { metadata: { capacity_refund_id: "other" } }],
    ["payment", { payment_intent: "pi_other" }],
    ["amount", { amount: 6999 }],
    ["currency", { currency: "eur" }],
    ["status", { status: null }],
  ])("rejects a mismatch in %s", async (_label, change) => {
    retrieveRefund.mockResolvedValue({ ...stripeRefund, ...change });
    await expect(reconcileCapacityRefund(refundId, stripeRefundId)).rejects.toThrow("Stripe refund does not match");
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    ["live mode", { livemode: true }],
    ["payment amount", { amount: 6999 }],
    ["amount received", { amount_received: 6999 }],
    ["payment status", { status: "processing" }],
  ])("rejects a payment with an invalid %s", async (_label, change) => {
    retrievePayment.mockResolvedValue({ ...payment, ...change });
    await expect(reconcileCapacityRefund(refundId, stripeRefundId)).rejects.toThrow("Stripe payment does not match");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("preserves requires_action and accepts an expanded payment reference", async () => {
    retrieveRefund.mockResolvedValue({
      ...stripeRefund, payment_intent: { id: "pi_test_payment" }, status: "requires_action",
    });
    rpc.mockResolvedValue({ data: "already_current", error: null });
    await expect(reconcileCapacityRefund(refundId, stripeRefundId)).resolves.toBe("already_current");
    expect(rpc.mock.calls[0][1].p_stripe_status).toBe("requires_action");
  });

  it("rejects a different already-linked Stripe refund before contacting Stripe", async () => {
    stored = { ...record, stripe_refund_id: "re_other" };
    await expect(reconcileCapacityRefund(refundId, stripeRefundId)).rejects.toThrow("does not match");
    expect(retrieveRefund).not.toHaveBeenCalled();
  });

  it("does not treat an individual-ticket refund as a capacity refund", async () => {
    stored = { ...record, kind: "ticket" };
    await expect(reconcileCapacityRefund(refundId, stripeRefundId)).rejects.toThrow("Invalid capacity refund record");
    expect(retrieveRefund).not.toHaveBeenCalled();
  });

  it("surfaces database errors and stale outcome conflicts", async () => {
    databaseError = new Error("database unavailable");
    await expect(reconcileCapacityRefund(refundId, stripeRefundId)).rejects.toThrow("Could not load");
    databaseError = null;
    rpc.mockResolvedValue({ data: null, error: new Error("stale") });
    await expect(reconcileCapacityRefund(refundId, stripeRefundId)).rejects.toThrow("reconcile again");
  });

  it("does not record an outcome if Stripe is unavailable", async () => {
    retrieveRefund.mockRejectedValue(new Error("Stripe unavailable"));
    await expect(reconcileCapacityRefund(refundId, stripeRefundId)).rejects.toThrow("Stripe unavailable");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("verifies and audits the order-scoped refund with the authenticated actor", async () => {
    await expect(adminReconcileCapacityRefund(orderId, refundId, stripeRefundId, actorId)).resolves.toBe("updated");
    expect(rpc).toHaveBeenCalledWith("admin_reconcile_capacity_refund", {
      p_order_id: orderId, p_refund_id: refundId, p_expected_version: 3,
      p_stripe_refund_id: stripeRefundId, p_payment_intent_id: "pi_test_payment",
      p_amount: 7000, p_currency: "usd", p_stripe_status: "succeeded", p_actor_id: actorId,
    });
  });

  it("rejects a refund belonging to another order before contacting Stripe", async () => {
    stored = { ...record, order_id: actorId };
    await expect(adminReconcileCapacityRefund(orderId, refundId, stripeRefundId, actorId)).rejects.toThrow("does not belong");
    expect(retrieveRefund).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not audit a mismatched Stripe refund and reports stale writes", async () => {
    retrieveRefund.mockResolvedValueOnce({ ...stripeRefund, amount: 1 });
    await expect(adminReconcileCapacityRefund(orderId, refundId, stripeRefundId, actorId)).rejects.toThrow("does not match");
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce({ data: null, error: new Error("stale") });
    await expect(adminReconcileCapacityRefund(orderId, refundId, stripeRefundId, actorId)).rejects.toThrow("reconcile again");
  });
});
