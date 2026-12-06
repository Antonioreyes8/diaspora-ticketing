import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ from: vi.fn(), retrieve: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: () => ({ from: mocks.from }) }));
vi.mock("@/lib/stripe", () => ({ getStripe: () => ({
  checkout: { sessions: { retrieve: mocks.retrieve, listLineItems: mocks.list } },
}) }));
import { allocateTicketAmounts, loadTicketPaidAmounts } from "@/lib/ticket-paid-amounts";

const orderId = "00000000-0000-4000-8000-000000000001";
const attemptId = "00000000-0000-4000-8000-000000000002";
const sessionId = "cs_test_checkout";
const line = (id: number, quantity: number, price: number, total: number) => ({
  quantity, currency: "usd", amount_subtotal: quantity * price, amount_total: total,
  amount_discount: quantity * price - total, amount_tax: 0,
  price: { currency: "usd", unit_amount: price, type: "one_time", product: { metadata: { ticket_event_id: String(id) } } },
});

describe("verified ticket paid amounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockImplementation((table: string) => ({
      select: () => ({ eq: () => table === "checkout_attempt_items"
        ? { order: () => ({ limit: async () => ({ data: [
          { event_id: 3, quantity: 2, unit_price_usd_cents: 500 },
          { event_id: 8, quantity: 1, unit_price_usd_cents: 300 },
        ], error: null }) }) }
        : { single: async () => ({ data: table === "ticket_orders"
          ? { id: orderId, status: "fulfilled", checkout_attempt_id: attemptId, checkout_session_id: sessionId,
            stripe_payment_intent_id: "pi_1", quantity: 3, amount_total: 1000, currency: "usd" }
          : { id: attemptId, stripe_checkout_session_id: sessionId }, error: null }) } }),
    }));
    mocks.retrieve.mockResolvedValue({
      id: sessionId, livemode: false, mode: "payment", status: "complete", currency: "usd",
      metadata: { ticket_checkout_attempt_id: attemptId }, client_reference_id: attemptId,
      amount_subtotal: 1300, amount_total: 1000, payment_intent: "pi_1", payment_status: "paid",
      total_details: { amount_discount: 300, amount_tax: 0, amount_shipping: 0 },
    });
    mocks.list.mockResolvedValue({ has_more: false, data: [line(8, 1, 300, 201), line(3, 2, 500, 799)] });
  });

  it("allocates discounted multi-event totals and remainder cents by ticket number", async () => {
    const allocation = await loadTicketPaidAmounts(orderId);
    expect([allocation.amountFor(3, 1), allocation.amountFor(3, 2), allocation.amountFor(8, 3)]).toEqual([400, 399, 201]);
    expect(() => allocation.amountFor(8, 1)).toThrow();
  });

  it("preserves zero-value tickets", () => {
    const allocation = allocateTicketAmounts([{ eventId: 3, quantity: 3, total: 1 }]);
    expect([allocation.amountFor(3, 1), allocation.amountFor(3, 2), allocation.amountFor(3, 3)]).toEqual([1, 0, 0]);
  });

  it("rejects line totals that do not add up to the verified order", async () => {
    mocks.list.mockResolvedValue({ has_more: false, data: [line(8, 1, 300, 200), line(3, 2, 500, 799)] });
    await expect(loadTicketPaidAmounts(orderId)).rejects.toThrow("line totals");
  });

  it("rejects duplicates and mismatched discounts", async () => {
    mocks.list.mockResolvedValue({ has_more: false, data: [line(3, 2, 500, 799), line(3, 2, 500, 799)] });
    await expect(loadTicketPaidAmounts(orderId)).rejects.toThrow("line items");
    mocks.list.mockResolvedValue({ has_more: false, data: [
      { ...line(3, 2, 500, 799), amount_discount: 0 }, line(8, 1, 300, 201),
    ] });
    await expect(loadTicketPaidAmounts(orderId)).rejects.toThrow("line items");
  });
});
