import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  getSupabaseAdmin: vi.fn(),
  getStripe: vi.fn(),
  getCurrentEvent: vi.fn(),
  isEventUpcoming: vi.fn(),
}));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock("@/lib/stripe", () => ({ getStripe: mocks.getStripe }));
vi.mock("@/lib/events", () => ({
  getCurrentEvent: mocks.getCurrentEvent,
  isEventUpcoming: mocks.isEventUpcoming,
}));

import { createTestTicketCheckout } from "@/lib/create-test-ticket-checkout";
import { POST as startCheckout } from "@/app/api/checkout/route";
import { processTestTicketPayment } from "@/lib/process-test-ticket-payment";
import { verifyTicketCheckout } from "@/lib/verify-ticket-checkout";
import {
  reconcileCapacityRefund,
  startTestCapacityRefund,
} from "@/lib/capacity-refunds";

const attemptId = "00000000-0000-4000-8000-000000000abc";
let sessionId = "cs_test_checkout";
const paymentId = "pi_test_checkout";
const chargeId = "ch_test_checkout";
const items = [
  { event_id: 3, quantity: 2, unit_price_usd_cents: 2500 },
  { event_id: 4, quantity: 1, unit_price_usd_cents: 3000 },
];

describe("simulated checkout creation and verification", () => {
  let bound: string | null;
  let storedRequest: unknown;
  let createParams: Stripe.Checkout.SessionCreateParams | null;
  let createKey: string | null;
  let loseStripeResponse: boolean;
  let loseBindingResponse: boolean;
  let completed: boolean;
  let refundedAmount: number;
  let eventTitle: string;
  let stripeObjectsCreated: number;
  let liveMode: boolean;

  const create = vi.fn();
  const retrieve = vi.fn();
  const listLineItems = vi.fn();
  const retrievePayment = vi.fn();
  const retrieveCharge = vi.fn();
  const rpc = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    rpc.mockReset();
    sessionId = "cs_test_checkout";
    liveMode = false;
    vi.spyOn(Date, "now").mockReturnValue(1800000000000);
    vi.stubEnv("TICKETING_SITE_URL", "https://ticketing.example.invalid");
    bound = null;
    storedRequest = null;
    createParams = null;
    createKey = null;
    loseStripeResponse = false;
    loseBindingResponse = false;
    completed = false;
    refundedAmount = 0;
    eventTitle = "Original";
    stripeObjectsCreated = 0;

    mocks.getCurrentEvent.mockImplementation(async (id: number) => ({
      id, title: `${eventTitle} ${id}`, slug: `event-${id}`, img: null,
      event_date: "2028-01-01T00:00:00Z", location: null,
    }));
    mocks.isEventUpcoming.mockReturnValue(true);
    mocks.getSupabaseAdmin.mockReturnValue({
      from: (table: string) => ({
        select: () => ({ eq: () => ({
          maybeSingle: async () => ({
            data: table === "checkout_attempts"
              ? { id: attemptId, stripe_checkout_session_id: bound, stripe_request: storedRequest }
              : storedRequest === null ? null : { request: storedRequest },
            error: null,
          }),
          single: async () => ({
            data: { id: attemptId, stripe_checkout_session_id: bound },
            error: null,
          }),
          order: () => ({ limit: async () => ({ data: items, error: null }) }),
        }) }),
        update: (value: { stripe_checkout_session_id: string }) => ({
          eq: () => ({ is: () => ({ select: () => ({
            maybeSingle: async () => {
              if (bound !== null) return { data: null, error: null };
              bound = value.stripe_checkout_session_id;
              if (loseBindingResponse) {
                loseBindingResponse = false;
                return { data: null, error: new Error("binding response lost") };
              }
              return { data: { id: attemptId }, error: null };
            },
          }) }) }),
        }),
      }),
      rpc: async (name: string, args: { p_request: unknown }) => {
        if (name !== "reserve_checkout_request") return rpc(name, args);
        if (storedRequest === null) storedRequest = structuredClone(args.p_request);
        return { data: storedRequest, error: null };
      },
    });

    create.mockImplementation(async (
      params: Stripe.Checkout.SessionCreateParams,
      options: { idempotencyKey: string },
    ) => {
      if (createParams === null) {
        createParams = structuredClone(params);
        createKey = options.idempotencyKey;
        stripeObjectsCreated++;
      } else if (JSON.stringify(params) !== JSON.stringify(createParams) || options.idempotencyKey !== createKey) {
        throw new Error("Stripe idempotency parameters changed");
      }
      if (loseStripeResponse) {
        loseStripeResponse = false;
        throw new Error("Stripe response lost");
      }
      return { id: sessionId, livemode: liveMode };
    });
    retrieve.mockImplementation(async (id: string) => {
      if (id !== sessionId || !createParams) throw new Error("Session not found");
      return {
        id: sessionId, livemode: liveMode, mode: "payment",
        metadata: createParams.metadata, client_reference_id: createParams.client_reference_id,
        status: completed ? "complete" : "open",
        url: completed ? null : "https://checkout.stripe.com/test",
        currency: "usd", amount_subtotal: 8000, amount_total: 7000,
        total_details: { amount_discount: 1000, amount_tax: 0, amount_shipping: 0 },
        payment_status: completed ? "paid" : "unpaid",
        payment_intent: completed ? paymentId : null,
        customer_details: { email: "buyer@example.invalid" },
        custom_fields: [
          { key: "first_name", type: "text", text: { value: "Test" } },
          { key: "last_name", type: "text", text: { value: "Buyer" } },
        ],
      };
    });
    listLineItems.mockImplementation(async () => {
      if (!createParams?.line_items) throw new Error("Missing session line items");
      return {
        has_more: false,
        data: createParams.line_items.map((line) => {
          if (!line.price_data?.product_data || !line.quantity || !line.price_data.unit_amount) {
            throw new Error("Invalid simulated line item");
          }
          return {
            quantity: line.quantity,
            currency: line.price_data.currency,
            amount_subtotal: line.quantity * line.price_data.unit_amount,
            price: {
              currency: line.price_data.currency, unit_amount: line.price_data.unit_amount,
              type: "one_time", product: { metadata: line.price_data.product_data.metadata },
            },
          };
        }),
      };
    });
    retrievePayment.mockImplementation(async () => ({
      id: paymentId, livemode: liveMode, status: "succeeded", currency: "usd",
      amount: 7000, amount_received: 7000, latest_charge: chargeId,
    }));
    retrieveCharge.mockImplementation(async () => ({
      id: chargeId, payment_intent: paymentId, livemode: liveMode, status: "succeeded",
      paid: true, currency: "usd", amount: 7000, amount_captured: 7000,
      amount_refunded: refundedAmount, refunded: false, disputed: false,
    }));
    mocks.getStripe.mockReturnValue({
      checkout: { sessions: { create, retrieve, listLineItems } },
      paymentIntents: { retrieve: retrievePayment },
      charges: { retrieve: retrieveCharge },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(["test", "live"] as const)("starts and retries %s checkout, then fulfills and emails only once", async (mode) => {
    liveMode = mode === "live";
    sessionId = `cs_${mode}_checkout`;
    vi.stubEnv("TICKETING_PAYMENT_MODE", mode);
    vi.stubEnv(`${mode.toUpperCase()}_TICKET_CHECKOUT_ENABLED`, "true");
    vi.stubEnv(`${mode.toUpperCase()}_TICKET_FULFILLMENT_ENABLED`, "true");
    vi.stubEnv("RESEND_API_KEY", "test-key");
    vi.stubEnv("RESEND_FROM_EMAIL", "Tickets <tickets@example.invalid>");
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ id: "email-id" }));
    vi.stubGlobal("fetch", fetchMock);
    rpc.mockResolvedValue({ data: attemptId, error: null });
    const body = { requestId: "00000000-0000-4000-8000-000000000001", items: [
      { event_id: 3, quantity: 2 }, { event_id: 4, quantity: 1 },
    ] };
    const request = () => new Request("https://tickets.example.invalid/api/checkout", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await startCheckout(request())).status).toBe(200);
    expect((await startCheckout(request())).status).toBe(200);
    expect(stripeObjectsCreated).toBe(1);
    completed = true;

    const orderId = "00000000-0000-4000-8000-000000000002";
    let order: { id: string; checkout_session_id: string; status: string; user_email: string; quantity: number; ticket_email_status: string } | null = null;
    let emailReserved = false;
    const ticketRows = [3, 3, 4].map((project_id, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      project_id, ticket_code: `TKT-${index}`, qr_token: `token-${index}`,
      first_name: "Test", last_name: "Buyer", order_ticket_number: index + 1, status: "issued",
    }));
    rpc.mockImplementation(async (name: string) => {
      if (name === "fulfill_checkout_attempt") {
        order = { id: orderId, checkout_session_id: sessionId, status: "fulfilled",
          user_email: "buyer@example.invalid", quantity: 3, ticket_email_status: "pending" };
        return { data: "fulfilled", error: null };
      }
      if (name === "reserve_ticket_email_attempt") {
        if (emailReserved) return { data: "already_exists", error: null };
        emailReserved = true;
        return { data: "created", error: null };
      }
      if (name === "record_ticket_email_attempt_result") {
        if (order) order.ticket_email_status = "accepted";
        return { data: "updated", error: null };
      }
      throw new Error(`Unexpected RPC: ${name}`);
    });
    mocks.getSupabaseAdmin.mockReturnValue({
      rpc,
      from: (table: string) => {
        if (table === "checkout_attempts") return {
          select: () => ({ eq: () => ({
            single: async () => ({ data: { id: attemptId, stripe_checkout_session_id: bound }, error: null }),
            maybeSingle: async () => ({ data: { id: attemptId, stripe_checkout_session_id: bound }, error: null }),
          }) }),
          update: () => ({ eq: () => ({ is: () => ({ select: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }) }) }) }),
        };
        if (table === "checkout_attempt_items") return {
          select: () => ({ eq: () => ({ order: () => ({ limit: async () => ({ data: items, error: null }) }) }) }),
        };
        if (table === "ticket_orders") return {
          select: () => ({ eq: () => ({
            maybeSingle: async () => ({ data: order, error: null }),
            single: async () => ({ data: order, error: null }),
          }) }),
        };
        if (table === "ticket_email_attempts") return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({
            data: emailReserved ? { id: orderId, status: "accepted" } : null, error: null,
          }) }) }),
        };
        if (table === "tickets") {
          let after = 0;
          const query = {
            gt: (_column: string, value: number) => { after = value; return query; },
            order: () => ({ limit: async () => ({ data: ticketRows.filter((ticket) => ticket.order_ticket_number > after), error: null }) }),
          };
          return { select: () => ({ eq: () => query }) };
        }
        throw new Error(`Unexpected table: ${table}`);
      },
    });
    await processTestTicketPayment(attemptId, sessionId, "evt_test_first");
    await processTestTicketPayment(attemptId, sessionId, "evt_test_duplicate");
    expect(rpc.mock.calls.filter(([name]) => name === "fulfill_checkout_attempt")).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.to).toEqual(["buyer@example.invalid"]);
    expect(sent.attachments).toHaveLength(3);
  });

  it("recovers lost Stripe and binding responses before verifying a discounted payment", async () => {
    loseStripeResponse = true;
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("Stripe response lost");
    expect(bound).toBeNull();
    eventTitle = "Changed";
    loseBindingResponse = true;
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("Could not bind checkout session");
    expect(bound).toBe(sessionId);
    await expect(createTestTicketCheckout(attemptId)).resolves.toEqual({
      sessionId, checkoutUrl: "https://checkout.stripe.com/test",
    });
    expect(stripeObjectsCreated).toBe(1);
    expect(create).toHaveBeenCalledTimes(2);
    completed = true;
    await expect(verifyTicketCheckout(attemptId, sessionId)).resolves.toMatchObject({
      attemptId, sessionId, paymentIntentId: paymentId, amountTotal: 7000,
      email: "buyer@example.invalid", firstName: "Test", lastName: "Buyer",
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not verify an open checkout or a subsequently refunded payment", async () => {
    await createTestTicketCheckout(attemptId);
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("does not match");
    completed = true;
    refundedAmount = 100;
    await expect(verifyTicketCheckout(attemptId, sessionId)).rejects.toThrow("payment is not verified");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("binds concurrent requests to the same simulated Stripe session", async () => {
    const results = await Promise.all([
      createTestTicketCheckout(attemptId),
      createTestTicketCheckout(attemptId.toUpperCase()),
    ]);
    expect(results).toEqual([
      { sessionId, checkoutUrl: "https://checkout.stripe.com/test" },
      { sessionId, checkoutUrl: "https://checkout.stripe.com/test" },
    ]);
    expect(stripeObjectsCreated).toBe(1);
    expect(bound).toBe(sessionId);
  });

  it("recovers a full sold-out order refund after the Stripe response is lost", async () => {
    await createTestTicketCheckout(attemptId);
    completed = true;
    const verified = await verifyTicketCheckout(attemptId, sessionId);

    const orderId = "00000000-0000-4000-8000-000000000001";
    const refundId = "00000000-0000-4000-8000-000000000002";
    const stripeRefundId = "re_test_capacity";
    const order = { status: "new", amount: 0, ticketCount: 0 };
    const reservation = {
      id: refundId, order_id: orderId, kind: "capacity", payment_intent_id: paymentId, amount: 0, currency: "usd",
      version: 0, stripe_refund_id: null, status: "reserved",
    };
    let providerRefund: {
      id: string;
      metadata: { capacity_refund_id: string };
      payment_intent: string;
      amount: number;
      currency: string;
      status: string;
    } | null = null;
    const createRefund = vi.fn(async (params: {
      payment_intent: string;
      amount: number;
      metadata: { capacity_refund_id: string };
    }, options: { idempotencyKey: string; maxNetworkRetries: number }) => {
      expect(reservation.status).toBe("unknown");
      expect(options).toEqual({ idempotencyKey: `capacity-refund-${refundId}`, maxNetworkRetries: 0 });
      providerRefund = { id: stripeRefundId, ...params, currency: "usd", status: "succeeded" };
      throw new Error("Stripe response lost");
    });
    rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "fulfill_checkout_attempt") {
        expect(args.p_attempt_id).toBe(attemptId);
        expect(args.p_checkout_session_id).toBe(sessionId);
        expect(args.p_payment_intent_id).toBe(paymentId);
        expect(args.p_amount_total).toBe(7000);
        expect(args.p_currency).toBe("usd");
        expect(args.p_user_email).toBe("buyer@example.invalid");
        order.status = "capacity_exceeded";
        order.amount = verified.amountTotal;
        return { data: "capacity_exceeded", error: null };
      }
      if (name === "reserve_capacity_refund") {
        expect(args.p_order_id).toBe(orderId);
        expect(order.status).toBe("capacity_exceeded");
        reservation.amount = order.amount;
        return { data: [{ outcome: "reserved", refund_id: refundId }], error: null };
      }
      if (name === "claim_capacity_refund") {
        if (reservation.status !== "reserved") return { data: "already_started", error: null };
        reservation.status = "unknown";
        reservation.version++;
        return { data: "claimed", error: null };
      }
      if (name === "record_capacity_refund_outcome") {
        expect(args.p_expected_version).toBe(reservation.version);
        expect(args.p_amount).toBe(order.amount);
        expect(args.p_stripe_status).toBe("succeeded");
        reservation.status = "succeeded";
        reservation.version++;
        order.status = "refunded";
        return { data: "updated", error: null };
      }
      throw new Error("Unexpected RPC");
    });
    mocks.getSupabaseAdmin.mockReturnValue({
      from: (table: string) => {
        if (table !== "ticket_refunds") throw new Error("Unexpected table");
        return { select: () => ({ eq: () => ({
          single: async () => ({ data: { ...reservation }, error: null }),
        }) }) };
      },
      rpc,
    });
    mocks.getStripe.mockReturnValue({
      paymentIntents: { retrieve: retrievePayment },
      charges: { retrieve: retrieveCharge },
      refunds: {
        create: createRefund,
        list: async () => ({ data: providerRefund ? [providerRefund] : [], has_more: false }),
        retrieve: async () => {
          if (!providerRefund) throw new Error("Refund not found");
          return providerRefund;
        },
      },
    });

    const fulfillment = await rpc("fulfill_checkout_attempt", {
      p_attempt_id: verified.attemptId, p_checkout_session_id: verified.sessionId,
      p_stripe_event_id: "evt_test_checkout",
      p_payment_intent_id: verified.paymentIntentId, p_amount_total: verified.amountTotal,
      p_user_email: verified.email, p_first_name: verified.firstName, p_last_name: verified.lastName,
      p_currency: verified.currency,
    });
    expect(fulfillment.data).toBe("capacity_exceeded");
    expect(order.ticketCount).toBe(0);
    const reserved = await rpc("reserve_capacity_refund", { p_order_id: orderId });
    expect(reserved.data[0].refund_id).toBe(refundId);
    await expect(startTestCapacityRefund(refundId)).rejects.toThrow("outcome is unknown");
    expect(reservation.status).toBe("unknown");
    await expect(startTestCapacityRefund(refundId)).rejects.toThrow("already started");
    await expect(reconcileCapacityRefund(refundId, stripeRefundId)).resolves.toBe("updated");
    expect(createRefund).toHaveBeenCalledTimes(1);
    expect(createRefund.mock.calls[0][0].amount).toBe(7000);
    expect(order.status).toBe("refunded");
    expect(order.ticketCount).toBe(0);
  });
});
