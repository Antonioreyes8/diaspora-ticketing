import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  getStripe: vi.fn(),
  getSupabaseAdmin: vi.fn(),
}));

vi.mock("@/lib/stripe", () => ({ getStripe: mocks.getStripe }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));

import { reconcileTicketRefund } from "@/lib/ticket-refunds";

const refundRecord = {
  id: "request-id",
  order_id: "order-id",
  kind: "ticket",
  amount: 1000,
  version: 3,
  stripe_refund_id: null,
};
const orderRecord = { stripe_payment_intent_id: "pi_test", currency: "usd" };
const stripeRefund = {
  id: "re_test",
  metadata: { ticket_refund_id: "request-id" },
  payment_intent: "pi_test",
  amount: 1000,
  currency: "usd",
  status: "succeeded",
};

describe("reconcileTicketRefund", () => {
  const retrieve = vi.fn();
  const retrievePayment = vi.fn();
  const rpc = vi.fn();
  const from = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    retrieve.mockResolvedValue({ ...stripeRefund });
    retrievePayment.mockResolvedValue({ id: "pi_test", livemode: false, currency: "usd" });
    rpc.mockResolvedValue({ data: "updated", error: null });
    from.mockImplementation((table: string) => ({
      select: () => ({
        eq: () => ({
          single: async () => ({
            data: table === "ticket_refunds" ? { ...refundRecord } : { ...orderRecord },
            error: null,
          }),
        }),
      }),
    }));
    mocks.getStripe.mockReturnValue({ refunds: { retrieve }, paymentIntents: { retrieve: retrievePayment } });
    mocks.getSupabaseAdmin.mockReturnValue({ from, rpc });
  });

  it("verifies the latest test refund and records it using the previously read version", async () => {
    await expect(reconcileTicketRefund("request-id", "re_test")).resolves.toBe("updated");
    expect(retrieve).toHaveBeenCalledWith("re_test");
    expect(retrievePayment).toHaveBeenCalledWith("pi_test");
    expect(rpc).toHaveBeenCalledWith("record_ticket_refund_outcome", {
      p_refund_id: "request-id",
      p_expected_version: 3,
      p_stripe_refund_id: "re_test",
      p_payment_intent_id: "pi_test",
      p_amount: 1000,
      p_currency: "usd",
      p_stripe_status: "succeeded",
    });
  });

  it.each([
    ["refund ID", { id: "re_other" }],
    ["request metadata", { metadata: { ticket_refund_id: "other" } }],
    ["missing metadata", { metadata: null }],
    ["payment", { payment_intent: "pi_other" }],
    ["amount", { amount: 999 }],
    ["currency", { currency: "eur" }],
    ["missing status", { status: null }],
  ])("rejects a mismatch in %s without changing the database", async (_label, change) => {
    retrieve.mockResolvedValue({ ...stripeRefund, ...change });
    await expect(reconcileTicketRefund("request-id", "re_test"))
      .rejects.toThrow("Stripe refund does not match");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("accepts an expanded payment intent and preserves requires_action", async () => {
    retrieve.mockResolvedValue({
      ...stripeRefund,
      payment_intent: { id: "pi_test" },
      status: "requires_action",
    });
    rpc.mockResolvedValue({ data: "already_current", error: null });
    await expect(reconcileTicketRefund("request-id", "re_test")).resolves.toBe("already_current");
    expect(rpc.mock.calls[0][1].p_stripe_status).toBe("requires_action");
  });

  it("rejects a refund already linked to a different Stripe refund", async () => {
    from.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          single: async () => ({
            data: { ...refundRecord, stripe_refund_id: "re_other" },
            error: null,
          }),
        }),
      }),
    }));
    await expect(reconcileTicketRefund("request-id", "re_test"))
      .rejects.toThrow("Stripe refund ID does not match");
    expect(retrieve).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not treat a capacity refund as an individual-ticket refund", async () => {
    from.mockImplementation(() => ({
      select: () => ({ eq: () => ({
        single: async () => ({ data: { ...refundRecord, kind: "capacity" }, error: null }),
      }) }),
    }));
    await expect(reconcileTicketRefund("request-id", "re_test")).rejects.toThrow("Invalid ticket refund record");
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("rejects a live payment without changing the database", async () => {
    retrievePayment.mockResolvedValue({ id: "pi_test", livemode: true, currency: "usd" });
    await expect(reconcileTicketRefund("request-id", "re_test"))
      .rejects.toThrow("Stripe payment does not match");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("surfaces a version conflict instead of applying an outdated outcome", async () => {
    rpc.mockResolvedValue({ data: null, error: { message: "Refund outcome is stale" } });
    await expect(reconcileTicketRefund("request-id", "re_test"))
      .rejects.toThrow("Could not record the refund outcome; reconcile again");
  });

  it("does not record an outcome when Stripe is unavailable", async () => {
    retrieve.mockRejectedValue(new Error("Stripe unavailable"));
    await expect(reconcileTicketRefund("request-id", "re_test"))
      .rejects.toThrow("Stripe unavailable");
    expect(rpc).not.toHaveBeenCalled();
  });
});
