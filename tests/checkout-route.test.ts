import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  rpc: vi.fn(), create: vi.fn(), CheckoutExpiredError: class CheckoutExpiredError extends Error {},
}));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: () => ({ rpc: mocks.rpc }) }));
vi.mock("@/lib/create-test-ticket-checkout", () => ({
  createTestTicketCheckout: mocks.create, CheckoutExpiredError: mocks.CheckoutExpiredError,
}));

import { POST } from "@/app/api/checkout/route";

const requestId = "00000000-0000-4000-8000-000000000001";
const attemptId = "00000000-0000-4000-8000-000000000002";
function request(body: unknown) {
  return new Request("https://tickets.example.invalid/api/checkout", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

describe("test checkout entry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TEST_TICKET_CHECKOUT_ENABLED", "true");
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "true");
    mocks.rpc.mockResolvedValue({ data: attemptId, error: null });
    mocks.create.mockResolvedValue({ sessionId: "cs_test_example", checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_example" });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("is disabled by default", async () => {
    vi.stubEnv("TEST_TICKET_CHECKOUT_ENABLED", "");
    expect((await POST(request({ requestId, items: [{ event_id: 3, quantity: 1 }] }))).status).toBe(503);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("uses the request ID and trusted database checkout attempt", async () => {
    const body = { requestId, items: [{ event_id: 3, quantity: 2, price: 1 }] };
    const response = await POST(request(body));
    expect(await response.json()).toEqual({ sessionId: "cs_test_example", checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_example" });
    expect(mocks.rpc).toHaveBeenCalledWith("create_ticket_checkout_start", {
      p_request_id: requestId, p_items: [{ event_id: 3, quantity: 2 }], p_mode: "test",
    });

    expect(mocks.create).toHaveBeenCalledWith(attemptId);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("uses live mode only when both live flags are enabled", async () => {
    vi.stubEnv("TICKETING_PAYMENT_MODE", "live");
    const body = { requestId, items: [{ event_id: 3, quantity: 2 }] };
    expect((await POST(request(body))).status).toBe(503);
    vi.stubEnv("LIVE_TICKET_FULFILLMENT_ENABLED", "true");
    vi.stubEnv("LIVE_TICKET_CHECKOUT_ENABLED", "true");
    mocks.create.mockResolvedValue({ sessionId: "cs_live_example", checkoutUrl: "https://checkout.stripe.com/c/pay/cs_live_example" });
    expect((await POST(request(body))).status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith("create_ticket_checkout_start", {
      p_request_id: requestId, p_items: body.items, p_mode: "live",
    });
  });

  it.each([
    { requestId: "bad", items: [{ event_id: 3, quantity: 1 }] },
    { requestId, items: [{ event_id: 3, quantity: 1 }, { event_id: 3, quantity: 1 }] },
    { requestId, items: [{ event_id: 3, quantity: 0 }] },
    { requestId, items: [] },
  ])("rejects malformed or duplicate items", async (body) => {
    expect((await POST(request(body))).status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("does not redirect to an unexpected checkout host", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.create.mockResolvedValue({ checkoutUrl: "https://wrong.example.invalid/" });
    expect((await POST(request({ requestId, items: [{ event_id: 3, quantity: 1 }] }))).status).toBe(503);
  });

  it("reports an explicitly expired checkout separately from ambiguous failures", async () => {
    mocks.create.mockRejectedValue(new mocks.CheckoutExpiredError());
    const response = await POST(request({ requestId, items: [{ event_id: 3, quantity: 1 }] }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "checkout_expired" });
  });

  it("reports insufficient availability without creating a Stripe checkout", async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: "P0001", message: "Not enough tickets are available" } });
    const response = await POST(request({ requestId, items: [{ event_id: 3, quantity: 1 }] }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "availability_changed" });
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
