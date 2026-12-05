import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn(), getStripe: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock("@/lib/stripe", () => ({ getStripe: mocks.getStripe }));

import { findCapacityRefundCandidates } from "@/lib/capacity-refunds";

const refundId = "00000000-0000-4000-8000-000000000abc";
const record = {
  id: refundId, payment_intent_id: "pi_test_payment", amount: 7000,
  currency: "usd", version: 1, stripe_refund_id: null, status: "unknown",
};
const payment = {
  id: "pi_test_payment", livemode: false, status: "succeeded", currency: "usd",
  amount: 7000, amount_received: 7000,
};
const match = {
  id: "re_match", payment_intent: "pi_test_payment", amount: 7000, currency: "usd",
  metadata: { capacity_refund_id: refundId },
};

describe("capacity refund candidate search", () => {
  const retrievePayment = vi.fn();
  const listRefunds = vi.fn();
  const rpc = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    retrievePayment.mockResolvedValue(payment);
    listRefunds.mockResolvedValue({ data: [], has_more: false });
    mocks.getStripe.mockReturnValue({
      paymentIntents: { retrieve: retrievePayment },
      refunds: { list: listRefunds },
    });
    mocks.getSupabaseAdmin.mockReturnValue({
      from: () => ({ select: () => ({ eq: () => ({
        single: async () => ({ data: record, error: null }),
      }) }) }),
      rpc,
    });
  });

  it("finds matching candidates and paginates using the last scanned refund", async () => {
    listRefunds.mockResolvedValue({
      data: [
        match,
        { ...match, id: "re_wrong_metadata", metadata: { capacity_refund_id: "other" } },
        { ...match, id: "re_wrong_amount", amount: 1 },
      ],
      has_more: true,
    });
    await expect(findCapacityRefundCandidates(refundId.toUpperCase(), null)).resolves.toEqual({
      candidates: ["re_match"], nextCursor: "re_wrong_amount",
    });
    expect(listRefunds).toHaveBeenCalledWith({ payment_intent: "pi_test_payment", limit: 100 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("searches the next page and accepts expanded payment references", async () => {
    listRefunds.mockResolvedValue({
      data: [{ ...match, payment_intent: { id: "pi_test_payment" } }],
      has_more: false,
    });
    await expect(findCapacityRefundCandidates(refundId, "re_previous")).resolves.toEqual({
      candidates: ["re_match"], nextCursor: null,
    });
    expect(listRefunds).toHaveBeenCalledWith({
      payment_intent: "pi_test_payment", limit: 100, starting_after: "re_previous",
    });
  });

  it("returns no match without changing or restarting the refund", async () => {
    await expect(findCapacityRefundCandidates(refundId, null)).resolves.toEqual({
      candidates: [], nextCursor: null,
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("rejects live payments and invalid pagination", async () => {
    retrievePayment.mockResolvedValue({ ...payment, livemode: true });
    await expect(findCapacityRefundCandidates(refundId, null)).rejects.toThrow("Stripe payment");
    expect(listRefunds).not.toHaveBeenCalled();
    retrievePayment.mockResolvedValue(payment);
    listRefunds.mockResolvedValue({ data: [], has_more: true });
    await expect(findCapacityRefundCandidates(refundId, null)).rejects.toThrow("pagination");
    listRefunds.mockResolvedValue({ data: [{ ...match, id: "re_previous" }], has_more: true });
    await expect(findCapacityRefundCandidates(refundId, "re_previous")).rejects.toThrow("pagination");
  });

  it("surfaces provider errors and rejects invalid cursors", async () => {
    await expect(findCapacityRefundCandidates(refundId, "invalid")).rejects.toThrow("Invalid capacity");
    listRefunds.mockRejectedValue(new Error("Stripe unavailable"));
    await expect(findCapacityRefundCandidates(refundId, null)).rejects.toThrow("Stripe unavailable");
    expect(rpc).not.toHaveBeenCalled();
  });
});
