import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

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

function event(type: string, livemode = false) {
  return JSON.stringify({
    id: "evt_test",
    object: "event",
    type,
    livemode,
    data: { object: { id: "cs_test" } },
  });
}

describe("test Stripe webhook", () => {
  beforeEach(() => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_local");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", signingSecret);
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
    const response = await POST(request(event(type)));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Ticket fulfillment is not enabled" });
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
