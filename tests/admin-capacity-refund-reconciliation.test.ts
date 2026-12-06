import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ reconcile: vi.fn(), lookup: vi.fn() }));
vi.mock("@/lib/capacity-refunds", () => ({ adminReconcileCapacityRefund: mocks.reconcile }));
vi.mock("@/lib/supabase-admin", () => ({
  getSupabaseAdmin: () => ({
    from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: mocks.lookup }) }) }) }),
  }),
}));
import { POST } from "@/app/api/internal/admin/orders/[orderId]/capacity-refund-reconciliation/route";

const orderId = "00000000-0000-4000-8000-000000000001";
const refundId = "00000000-0000-4000-8000-000000000002";
const actorId = "00000000-0000-4000-8000-000000000003";
const token = "test-only-token-with-at-least-32-characters";
const context = { params: Promise.resolve({ orderId }) };

function request(body: unknown, authorized = true) {
  return new Request("https://ticketing.example/api/internal/reconcile", {
    method: "POST",
    headers: authorized ? { authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
  });
}

describe("internal capacity refund reconciliation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    mocks.reconcile.mockResolvedValue("updated");
    mocks.lookup.mockResolvedValue({ data: { id: refundId, order_id: orderId }, error: null });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("requires authentication and valid identifiers", async () => {
    const body = { refundId, stripeRefundId: "re_one", actorId };
    expect((await POST(request(body, false), context)).status).toBe(401);
    expect((await POST(request({ ...body, actorId: "invalid" }), context)).status).toBe(400);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("passes the verified identifiers to the reconciliation service", async () => {
    const result = await POST(request({ refundId, stripeRefundId: "re_one", actorId }), context);
    expect(await result.json()).toEqual({ result: "updated" });
    expect(mocks.reconcile).toHaveBeenCalledWith(orderId, refundId, "re_one", actorId);
    expect(result.headers.get("cache-control")).toBe("no-store");
  });

  it("finds the reservation for the order when only the Stripe ID is supplied", async () => {
    const result = await POST(request({ stripeRefundId: "re_one", actorId }), context);
    expect(await result.json()).toEqual({ result: "updated" });
    expect(mocks.reconcile).toHaveBeenCalledWith(orderId, refundId, "re_one", actorId);
  });

  it("does not verify without an existing reservation", async () => {
    mocks.lookup.mockResolvedValue({ data: null, error: null });
    expect((await POST(request({ stripeRefundId: "re_one", actorId }), context)).status).toBe(409);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("does not claim success when reconciliation fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.reconcile.mockRejectedValue(new Error("stale"));
    expect((await POST(request({ refundId, stripeRefundId: "re_one", actorId }), context)).status).toBe(503);
  });
});
