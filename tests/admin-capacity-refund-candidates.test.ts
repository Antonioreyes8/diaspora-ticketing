import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn(), find: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock("@/lib/capacity-refunds", () => ({ findCapacityRefundCandidates: mocks.find }));

import { GET } from "@/app/api/internal/admin/orders/[orderId]/capacity-refund-candidates/route";

const orderId = "00000000-0000-4000-8000-000000000001";
const refundId = "00000000-0000-4000-8000-000000000002";
const token = "test-only-token-with-at-least-32-characters";
const context = { params: Promise.resolve({ orderId }) };
const query = { select: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn() };
const from = vi.fn();

function request(cursor?: string, authorized = true) {
  const url = new URL("https://ticketing.example/api/internal/refunds");
  if (cursor !== undefined) url.searchParams.set("cursor", cursor);
  return new Request(url, { headers: authorized ? { authorization: `Bearer ${token}` } : {} });
}

describe("internal capacity refund candidate search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    query.maybeSingle.mockResolvedValue({ data: { id: refundId, order_id: orderId }, error: null });
    from.mockReturnValue(query);
    mocks.getSupabaseAdmin.mockReturnValue({ from });
    mocks.find.mockResolvedValue({ candidates: ["re_one"], nextCursor: "re_next" });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("authenticates and validates identifiers before querying", async () => {
    expect((await GET(request(undefined, false), context)).status).toBe(401);
    expect((await GET(request("invalid"), context)).status).toBe(400);
    expect((await GET(request(), { params: Promise.resolve({ orderId: "invalid" }) })).status).toBe(400);
    expect(from).not.toHaveBeenCalled();
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it("scopes the reservation to the order and passes the Stripe cursor", async () => {
    const response = await GET(request("re_previous"), context);
    expect(query.eq).toHaveBeenCalledWith("order_id", orderId);
    expect(mocks.find).toHaveBeenCalledWith(refundId, "re_previous");
    expect(await response.json()).toEqual({ refundId, candidates: ["re_one"], nextCursor: "re_next" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("returns an explicit empty result when no reservation exists", async () => {
    query.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await (await GET(request(), context)).json()).toEqual({ refundId: null, candidates: [], nextCursor: null });
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it("fails closed for mismatched reservations and provider errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    query.maybeSingle.mockResolvedValueOnce({ data: { id: refundId, order_id: refundId }, error: null });
    expect((await GET(request(), context)).status).toBe(503);
    expect(mocks.find).not.toHaveBeenCalled();
    mocks.find.mockRejectedValueOnce(new Error("provider unavailable"));
    expect((await GET(request(), context)).status).toBe(503);
  });
});
