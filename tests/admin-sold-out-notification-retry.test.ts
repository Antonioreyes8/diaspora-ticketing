import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ retry: vi.fn() }));
vi.mock("@/lib/send-sold-out-notification", () => ({ retryFailedSoldOutNotification: mocks.retry }));
import { POST } from "@/app/api/internal/admin/orders/[orderId]/sold-out-notification-retry/route";

const orderId = "00000000-0000-4000-8000-000000000001";
const attemptId = "00000000-0000-4000-8000-000000000002";
const actorId = "00000000-0000-4000-8000-000000000003";
const token = "test-only-token-with-at-least-32-characters";
const context = { params: Promise.resolve({ orderId }) };

function request(authorization: string) {
  return new Request("https://ticketing.example/api/retry", {
    method: "POST", headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ attemptId, actorId }),
  });
}

describe("sold-out notification retry endpoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "true");
    mocks.retry.mockResolvedValue("accepted");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("requires service authorization and the test fulfillment flag", async () => {
    expect((await POST(request("Bearer invalid"), context)).status).toBe(401);
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "false");
    expect((await POST(request(`Bearer ${token}`), context)).status).toBe(503);
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it("passes the order, attempt and actor to the retry", async () => {
    expect(await (await POST(request(`Bearer ${token}`), context)).json()).toEqual({ result: "accepted" });
    expect(mocks.retry).toHaveBeenCalledWith(orderId, attemptId, actorId);
  });

  it("surfaces unconfirmed outcomes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.retry.mockRejectedValue(new Error("unknown"));
    expect((await POST(request(`Bearer ${token}`), context)).status).toBe(503);
  });
});
