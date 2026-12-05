import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ db: vi.fn(), stripe: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.db }));
vi.mock("@/lib/stripe", () => ({ getStripe: mocks.stripe }));
import { adminReconcileTicketRefund, findTicketRefundCandidates } from "@/lib/ticket-refunds";

const orderId = "00000000-0000-4000-8000-000000000001";
const ticketId = "00000000-0000-4000-8000-000000000002";
const refundId = "00000000-0000-4000-8000-000000000003";
const actorId = "00000000-0000-4000-8000-000000000004";
const record = { id: refundId, order_id: orderId, ticket_id: ticketId, amount: 1250, version: 3, stripe_refund_id: null };
const refund = { id: "re_ticket", metadata: { ticket_refund_id: refundId }, payment_intent: "pi_test", amount: 1250, currency: "usd", status: "succeeded" };

describe("admin ticket refund verification", () => {
  const retrieve = vi.fn();
  const list = vi.fn();
  const rpc = vi.fn();
  let association: object;
  beforeEach(() => {
    vi.clearAllMocks();
    association = { ...record };
    retrieve.mockResolvedValue(refund);
    list.mockResolvedValue({ data: [refund], has_more: false });
    rpc.mockResolvedValue({ data: "updated", error: null });
    mocks.db.mockReturnValue({
      rpc, from: (table: string) => ({
        select: () => ({ eq: () => ({
          maybeSingle: async () => ({ data: association, error: null }),
          single: async () => ({
            data: table === "ticket_refunds" ? record : { stripe_payment_intent_id: "pi_test", currency: "usd" },
            error: null,
          }),
        }) }),
      }),
    });
    mocks.stripe.mockReturnValue({
      refunds: { retrieve, list },
      paymentIntents: { retrieve: vi.fn().mockResolvedValue({ id: "pi_test", livemode: false, currency: "usd" }) },
    });
  });

  it("searches only matching refund candidates", async () => {
    expect(await findTicketRefundCandidates(orderId, ticketId, refundId, null))
      .toEqual({ candidates: ["re_ticket"], nextCursor: null });
  });

  it("verifies and audits the order- and ticket-scoped refund", async () => {
    expect(await adminReconcileTicketRefund(orderId, ticketId, refundId, "re_ticket", actorId)).toBe("updated");
    expect(rpc).toHaveBeenCalledWith("admin_reconcile_ticket_refund", {
      p_order_id: orderId, p_ticket_id: ticketId, p_refund_id: refundId, p_expected_version: 3,
      p_stripe_refund_id: "re_ticket", p_payment_intent_id: "pi_test", p_amount: 1250,
      p_currency: "usd", p_stripe_status: "succeeded", p_actor_id: actorId,
    });
  });

  it("rejects mismatched ticket associations before contacting Stripe", async () => {
    association = { ...record, ticket_id: actorId };
    await expect(adminReconcileTicketRefund(orderId, ticketId, refundId, "re_ticket", actorId)).rejects.toThrow("does not belong");
    expect(retrieve).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("never records a mismatched Stripe refund or stale outcome", async () => {
    retrieve.mockResolvedValueOnce({ ...refund, amount: 1200 });
    await expect(adminReconcileTicketRefund(orderId, ticketId, refundId, "re_ticket", actorId)).rejects.toThrow("does not match");
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce({ data: null, error: new Error("stale") });
    await expect(adminReconcileTicketRefund(orderId, ticketId, refundId, "re_ticket", actorId)).rejects.toThrow("reconcile again");
  });
});
