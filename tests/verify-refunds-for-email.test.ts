import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ from: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: () => ({ from: mocks.from }) }));
vi.mock("@/lib/stripe", () => ({ getStripe: () => ({ refunds: { list: mocks.list } }) }));
import { verifyRefundsForEmail } from "@/lib/verify-refunds-for-email";

const orderId = "00000000-0000-4000-8000-000000000001";
const attemptId = "00000000-0000-4000-8000-000000000002";
const refundId = "00000000-0000-4000-8000-000000000003";
const ticketId = "00000000-0000-4000-8000-000000000004";
const recorded = { id: refundId, ticket_id: ticketId, amount: 500, status: "succeeded", stripe_refund_id: "re_1", stripe_status: "succeeded" };
const stripeRefund = { id: "re_1", metadata: { ticket_refund_id: refundId }, payment_intent: "pi_1", amount: 500, currency: "usd", status: "succeeded" };

describe("refund verification before ticket resend", () => {
  let rows: object[];
  beforeEach(() => {
    rows = [recorded];
    mocks.from.mockImplementation((table: string) => ({
      select: () => ({ eq: () => table === "ticket_orders"
        ? { single: async () => ({ data: { id: orderId, checkout_attempt_id: attemptId, stripe_payment_intent_id: "pi_1" }, error: null }) }
        : { order: () => ({ range: async () => ({ data: rows, error: null }) }) } }),
    }));
    mocks.list.mockResolvedValue({ data: [stripeRefund], has_more: false });
  });

  it("returns only tickets whose refunds match Stripe and the charge", async () => {
    await expect(verifyRefundsForEmail(orderId, attemptId, "pi_1", 500)).resolves.toEqual([ticketId]);
  });

  it("blocks unresolved refunds and mismatched provider balances", async () => {
    rows = [{ ...recorded, status: "unknown" }];
    await expect(verifyRefundsForEmail(orderId, attemptId, "pi_1", 500)).rejects.toThrow("requires review");
    rows = [recorded];
    await expect(verifyRefundsForEmail(orderId, attemptId, "pi_1", 499)).rejects.toThrow("balance");
    mocks.list.mockResolvedValue({ data: [{ ...stripeRefund, amount: 499 }], has_more: false });
    await expect(verifyRefundsForEmail(orderId, attemptId, "pi_1", 500)).rejects.toThrow("require review");
  });
});
