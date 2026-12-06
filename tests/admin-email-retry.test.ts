import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ retry: vi.fn(), verify: vi.fn(), maybeSingle: vi.fn() }));
vi.mock("@/lib/send-ticket-email", () => ({ retryFailedTicketEmail: mocks.retry }));
vi.mock("@/lib/verify-ticket-checkout", () => ({ verifyTicketCheckout: mocks.verify }));
vi.mock("@/lib/supabase-admin", () => ({
  getSupabaseAdmin: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: mocks.maybeSingle }) }) }) }),
}));
import { POST } from "@/app/api/internal/admin/orders/[orderId]/email-retry/route";

const orderId = "00000000-0000-4000-8000-000000000001";
const attemptId = "00000000-0000-4000-8000-000000000002";
const actorId = "00000000-0000-4000-8000-000000000003";
const checkoutId = "00000000-0000-4000-8000-000000000004";
const token = "test-only-token-with-at-least-32-characters";
const context = { params: Promise.resolve({ orderId }) };

function request(authorized = true) {
  return new Request("https://ticketing.example/api/internal/retry", {
    method: "POST", headers: authorized ? { authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ attemptId, actorId }),
  });
}

describe("internal failed email retry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "true");
    mocks.maybeSingle.mockResolvedValue({ data: {
      id: orderId, checkout_attempt_id: checkoutId, checkout_session_id: "cs_test_checkout",
    }, error: null });
    mocks.verify.mockResolvedValue({ refundedTicketIds: [] });
    mocks.retry.mockResolvedValue("accepted");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("requires authentication and the test fulfillment flag", async () => {
    expect((await POST(request(false), context)).status).toBe(401);
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "");
    expect((await POST(request(), context)).status).toBe(503);
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it("verifies the order's payment before reserving and sending the retry", async () => {
    expect(await (await POST(request(), context)).json()).toEqual({ result: "accepted" });
    expect(mocks.verify).toHaveBeenCalledWith(checkoutId, "cs_test_checkout", orderId);
    expect(mocks.retry).toHaveBeenCalledWith(orderId, attemptId, actorId, []);
    expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(mocks.retry.mock.invocationCallOrder[0]);
  });

  it("does not send if payment verification fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.verify.mockRejectedValue(new Error("refunded"));
    expect((await POST(request(), context)).status).toBe(503);
    expect(mocks.retry).not.toHaveBeenCalled();
  });
});
