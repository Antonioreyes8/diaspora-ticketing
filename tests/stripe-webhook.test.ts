import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ process: vi.fn(), capacity: vi.fn(), ticket: vi.fn(), retrieve: vi.fn(), order: vi.fn() }));
vi.mock("@/lib/process-test-ticket-payment", () => ({ processTestTicketPayment: mocks.process }));
vi.mock("@/lib/capacity-refunds", () => ({ reconcileCapacityRefund: mocks.capacity }));
vi.mock("@/lib/ticket-refunds", () => ({ reconcileTicketRefund: mocks.ticket }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: () => ({
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: mocks.order }) }) }),
}) }));
vi.mock("@/lib/stripe", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/stripe")>();
  return { getStripe: () => ({ ...original.getStripe(), refunds: { retrieve: mocks.retrieve } }) };
});

import { POST } from "@/app/api/webhooks/stripe/route";

const signingSecret = "whsec_local_test";
const stripe = new Stripe("sk_test_local");

function request(payload: string, secret = signingSecret) {
  const signature = stripe.webhooks.generateTestHeaderString({
    payload,
    secret,
  });
  return new Request("http://localhost/api/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": signature },
    body: payload,
  });
}

function event(type: string, livemode = false, object: unknown = { id: "cs_test" }) {
  return JSON.stringify({
    id: "evt_test",
    object: "event",
    type,
    livemode,
    data: { object },
  });
}

describe("test Stripe webhook", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_local");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", signingSecret);
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "");
    mocks.process.mockResolvedValue(undefined);
    mocks.capacity.mockResolvedValue("updated");
    mocks.ticket.mockResolvedValue("updated");
    mocks.order.mockResolvedValue({ data: null, error: null });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("rejects a request without a signature", async () => {
    const response = await POST(new Request("http://localhost/api/webhooks/stripe", {
      method: "POST",
      body: "{}",
    }));
    expect(response.status).toBe(400);
  });

  it("rejects a signature made with the wrong secret", async () => {
    const response = await POST(request(event("checkout.session.completed"), "whsec_wrong"));
    expect(response.status).toBe(400);
  });

  it("rejects malformed signed payloads", async () => {
    const response = await POST(request("{"));
    expect(response.status).toBe(400);
  });

  it("rejects signed live-mode events", async () => {
    const response = await POST(request(event("checkout.session.completed", true)));
    expect(response.status).toBe(400);
  });

  it.each([
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
  ])("does not acknowledge unimplemented payment event %s", async (type) => {
    const response = await POST(request(event(type, false, {
      id: "cs_test_checkout", mode: "payment",
      metadata: { ticket_checkout_attempt_id: "00000000-0000-4000-8000-000000000001" },
    })));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Ticket fulfillment is not enabled" });
  });

  it("processes a signed test checkout only when explicitly enabled", async () => {
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "true");
    const attemptId = "00000000-0000-4000-8000-000000000001";
    const payload = event("checkout.session.completed", false, {
      id: "cs_test_checkout", mode: "payment", metadata: { ticket_checkout_attempt_id: attemptId },
    });

    expect((await POST(request(payload))).status).toBe(200);
    expect(mocks.process).toHaveBeenCalledWith(attemptId, "cs_test_checkout", "evt_test");
    mocks.process.mockRejectedValueOnce(new Error("unavailable"));
    expect((await POST(request(payload))).status).toBe(503);
  });

  it("accepts live events only with the live fulfillment flag and rejects test events", async () => {
    vi.stubEnv("TICKETING_PAYMENT_MODE", "live");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_local");
    const attemptId = "00000000-0000-4000-8000-000000000001";
    const payload = event("checkout.session.completed", true, {
      id: "cs_live_checkout", mode: "payment", metadata: { ticket_checkout_attempt_id: attemptId },
    });
    expect((await POST(request(payload))).status).toBe(503);
    vi.stubEnv("LIVE_TICKET_FULFILLMENT_ENABLED", "true");
    expect((await POST(request(payload))).status).toBe(200);
    expect(mocks.process).toHaveBeenCalledWith(attemptId, "cs_live_checkout", "evt_test");
    expect((await POST(request(event("customer.created", false)))).status).toBe(400);
  });

  it.each([
    "refund.created",
    "refund.updated",
    "refund.failed",
    "charge.refunded",
    "charge.refund.updated",
  ])("does not acknowledge unimplemented refund event %s", async (type) => {
    const response = await POST(request(event(type)));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Refund processing is not enabled" });
  });

  it("reconciles the current Stripe refund rather than the possibly stale webhook payload", async () => {
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "true");
    const reservation = "00000000-0000-4000-8000-000000000001";
    mocks.retrieve.mockResolvedValue({ id: "re_current", metadata: { capacity_refund_id: reservation } });
    const payload = event("refund.updated", false, { id: "re_current", metadata: { ticket_refund_id: reservation } });
    expect((await POST(request(payload))).status).toBe(200);
    expect(mocks.capacity).toHaveBeenCalledWith(reservation, "re_current");
    expect(mocks.ticket).not.toHaveBeenCalled();
    mocks.capacity.mockRejectedValueOnce(new Error("stale"));
    expect((await POST(request(payload))).status).toBe(503);
  });

  it("fails closed for unlinked or ambiguously linked refunds", async () => {
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "true");
    const id = "00000000-0000-4000-8000-000000000001";
    const payload = event("refund.created", false, { id: "re_current" });
    mocks.retrieve.mockResolvedValueOnce({ id: "re_current", metadata: {} })
      .mockResolvedValueOnce({ id: "re_current", metadata: { capacity_refund_id: id, ticket_refund_id: id } });
    expect((await POST(request(payload))).status).toBe(503);
    expect((await POST(request(payload))).status).toBe(503);
    expect(mocks.capacity).not.toHaveBeenCalled();
    expect(mocks.ticket).not.toHaveBeenCalled();
  });

  it("reconciles a linked ticket refund", async () => {
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "true");
    const reservation = "00000000-0000-4000-8000-000000000001";
    mocks.retrieve.mockResolvedValue({ id: "re_ticket", metadata: { ticket_refund_id: reservation } });
    expect((await POST(request(event("refund.failed", false, { id: "re_ticket" })))).status).toBe(200);
    expect(mocks.ticket).toHaveBeenCalledWith(reservation, "re_ticket");
  });

  it("acknowledges unrelated checkouts and refunds but flags external ticket refunds", async () => {
    expect((await POST(request(event("checkout.session.completed", false, {
      id: "cs_test_other", mode: "payment", metadata: {},
    })))).status).toBe(200);
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "true");
    mocks.retrieve.mockResolvedValue({ id: "re_other", metadata: {}, payment_intent: "pi_other" });
    const payload = event("refund.created", false, { id: "re_other" });
    expect((await POST(request(payload))).status).toBe(200);
    mocks.order.mockResolvedValue({ data: { id: "existing-order" }, error: null });
    expect((await POST(request(payload))).status).toBe(503);
  });

  it("acknowledges an unrelated signed test event", async () => {
    const response = await POST(request(event("customer.created")));
    expect(response.status).toBe(200);
  });

  it("reports missing webhook configuration", async () => {
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    const response = await POST(request(event("customer.created")));
    expect(response.status).toBe(503);
  });
});
