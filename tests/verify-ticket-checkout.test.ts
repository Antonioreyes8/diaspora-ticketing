import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn(), getStripe: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock("@/lib/stripe", () => ({ getStripe: mocks.getStripe }));

import { verifyTicketCheckout } from "@/lib/verify-ticket-checkout";

const attemptId = "00000000-0000-4000-8000-000000000001";
const sessionId = "cs_test_checkout";
const items = [
  { event_id: 3, quantity: 2, unit_price_usd_cents: 2500 },
  { event_id: 4, quantity: 1, unit_price_usd_cents: 3000 },
];
const session = {
  id: sessionId, livemode: false, mode: "payment", status: "complete", currency: "usd",
  metadata: { ticket_checkout_attempt_id: attemptId }, client_reference_id: attemptId,
  amount_subtotal: 8000, amount_total: 7000,
  total_details: { amount_discount: 1000, amount_tax: 0, amount_shipping: 0 },
  payment_status: "paid", payment_intent: "pi_test_payment",
  customer_details: { email: " Buyer@Example.invalid " }, customer_email: null,
  custom_fields: [
    { key: "first_name", type: "text", text: { value: " Test " } },
    { key: "last_name", type: "text", text: { value: " Buyer " } },
  ],
};
const lines = [
  {
    quantity: 2, currency: "usd", amount_subtotal: 5000,
    price: { currency: "usd", unit_amount: 2500, type: "one_time", product: { metadata: { ticket_event_id: "3" } } },
  },
  {
    quantity: 1, currency: "usd", amount_subtotal: 3000,
    price: { currency: "usd", unit_amount: 3000, type: "one_time", product: { metadata: { ticket_event_id: "4" } } },
  },
];
const payment = {
  id: "pi_test_payment", livemode: false, status: "succeeded", currency: "usd", amount: 7000, amount_received: 7000,
  latest_charge: "ch_test_payment",
};
const charge = {
  id: "ch_test_payment", payment_intent: "pi_test_payment", livemode: false, status: "succeeded",
  paid: true, currency: "usd", amount: 7000, amount_captured: 7000, amount_refunded: 0,
  refunded: false, disputed: false,
};

describe("test-mode ticket checkout verification", () => {
  const retrieveSession = vi.fn();
  const listLineItems = vi.fn();
  const retrievePayment = vi.fn();
  const retrieveCharge = vi.fn();
  const rpc = vi.fn();
  let boundSession: string | null;
  let checkoutItems: unknown[];

  beforeEach(() => {
    vi.clearAllMocks();
    boundSession = sessionId;
    checkoutItems = structuredClone(items);
    mocks.getSupabaseAdmin.mockReturnValue({
      from: (table: string) => ({
        select: () => ({ eq: () => table === "checkout_attempts"
          ? { single: async () => ({ data: { id: attemptId, stripe_checkout_session_id: boundSession }, error: null }) }
          : { order: () => ({ limit: async () => ({ data: checkoutItems, error: null }) }) } }),
      }),
      rpc,
    });
    mocks.getStripe.mockReturnValue({
      checkout: { sessions: { retrieve: retrieveSession, listLineItems } },
      paymentIntents: { retrieve: retrievePayment },
      charges: { retrieve: retrieveCharge },
    });
    retrieveSession.mockResolvedValue(structuredClone(session));
    listLineItems.mockResolvedValue({ has_more: false, data: structuredClone(lines) });
    retrievePayment.mockResolvedValue(structuredClone(payment));
    retrieveCharge.mockResolvedValue(structuredClone(charge));
  });

  afterEach(() => vi.unstubAllEnvs());

  it("verifies live checkout and rejects a test-mode payment or charge", async () => {
    vi.stubEnv("TICKETING_PAYMENT_MODE", "live");
    const liveId = "cs_live_checkout";
    boundSession = liveId;
    retrieveSession.mockResolvedValue({ ...session, id: liveId, livemode: true });
    retrievePayment.mockResolvedValue({ ...payment, livemode: true });
    retrieveCharge.mockResolvedValue({ ...charge, livemode: true });
    await expect(verifyTicketCheckout(attemptId, liveId)).resolves.toMatchObject({ sessionId: liveId });
    retrievePayment.mockResolvedValue({ ...payment, livemode: false });
    await expect(verifyTicketCheckout(attemptId, liveId)).rejects.toThrow("payment is not verified");
    retrievePayment.mockResolvedValue({ ...payment, livemode: true });
    retrieveCharge.mockResolvedValue({ ...charge, livemode: false });
    await expect(verifyTicketCheckout(attemptId, liveId)).rejects.toThrow("payment is not verified");
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("Invalid checkout");
  });

  it("verifies a discounted payment against the bound session and original ticket items", async () => {
    await expect(verifyTicketCheckout(attemptId, sessionId)).resolves.toEqual({
      attemptId, sessionId, paymentIntentId: "pi_test_payment", email: "buyer@example.invalid",
      firstName: "Test", lastName: "Buyer", amountTotal: 7000, currency: "usd",
    });
    expect(listLineItems).toHaveBeenCalledWith(sessionId, {
      limit: 100, expand: ["data.price.product"],
    });
    expect(retrievePayment).toHaveBeenCalledWith("pi_test_payment");
    expect(retrieveCharge).toHaveBeenCalledWith("ch_test_payment");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("rejects an unbound session before contacting Stripe", async () => {
    boundSession = null;
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("not bound");
    expect(retrieveSession).not.toHaveBeenCalled();
  });

  it.each([
    ["live session", { livemode: true }],
    ["different attempt", { metadata: { ticket_checkout_attempt_id: "other" } }],
    ["different client reference", { client_reference_id: "other" }],
    ["uncompleted session", { status: "open" }],
    ["subtotal", { amount_subtotal: 7999 }],
    ["unexplained discount", { amount_total: 1 }],
    ["unexpected tax", { total_details: { amount_discount: 1000, amount_tax: 1, amount_shipping: 0 } }],
  ])("rejects an invalid %s", async (_label, change) => {
    retrieveSession.mockResolvedValue({ ...session, ...change });
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("does not match");
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    ["different event", [{ ...lines[0], price: { ...lines[0].price, product: { metadata: { ticket_event_id: "9" } } } }, lines[1]]],
    ["different quantity", [{ ...lines[0], quantity: 1 }, lines[1]]],
    ["different unit price", [{ ...lines[0], price: { ...lines[0].price, unit_amount: 1 } }, lines[1]]],
    ["duplicate event", [lines[0], lines[0]]],
  ])("rejects %s in Stripe line items", async (_label, data) => {
    listLineItems.mockResolvedValue({ has_more: false, data });
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("line items do not match");
    expect(retrievePayment).not.toHaveBeenCalled();
  });

  it("rejects missing buyer information and incomplete pagination", async () => {
    retrieveSession.mockResolvedValue({ ...session, custom_fields: [] });
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("missing buyer details");
    retrieveSession.mockResolvedValue(session);
    listLineItems.mockResolvedValue({ has_more: true, data: lines });
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("line items do not match");
  });

  it("rejects a payment that is unpaid, live, or not fully captured", async () => {
    retrieveSession.mockResolvedValue({ ...session, payment_status: "unpaid" });
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("payment is not verified");
    retrieveSession.mockResolvedValue(session);
    retrievePayment.mockResolvedValue({ ...payment, livemode: true });
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("payment is not verified");
    retrievePayment.mockResolvedValue({ ...payment, amount_received: 6999 });
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("payment is not verified");
  });

  it("supports a fully discounted order without a payment intent", async () => {
    retrieveSession.mockResolvedValue({
      ...session, amount_total: 0, payment_intent: null, payment_status: "no_payment_required",
      total_details: { amount_discount: 8000, amount_tax: 0, amount_shipping: 0 },
    });
    await expect(verifyTicketCheckout(attemptId, sessionId)).resolves.toMatchObject({
      amountTotal: 0, paymentIntentId: null,
    });
    expect(retrievePayment).not.toHaveBeenCalled();
  });

  it("supports a completed zero-cost order marked paid by Stripe", async () => {
    retrieveSession.mockResolvedValue({
      ...session, amount_total: 0, payment_intent: null, payment_status: "paid",
      total_details: { amount_discount: 8000, amount_tax: 0, amount_shipping: 0 },
    });
    await expect(verifyTicketCheckout(attemptId, sessionId)).resolves.toMatchObject({ amountTotal: 0 });
  });

  it.each([
    ["refunded", { amount_refunded: 100 }],
    ["disputed", { disputed: true }],
    ["other payment", { payment_intent: "pi_other" }],
  ])("rejects a charge that is %s", async (_label, change) => {
    retrieveCharge.mockResolvedValue({ ...charge, ...change });
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("payment is not verified");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("rejects duplicate or invalid stored checkout items", async () => {
    checkoutItems = [items[0], items[0]];
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("Invalid checkout items");
    expect(retrieveSession).not.toHaveBeenCalled();
  });
});
