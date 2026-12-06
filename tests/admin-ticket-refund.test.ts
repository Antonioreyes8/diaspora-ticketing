import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ start: vi.fn(), rpc: vi.fn(), order: vi.fn() }));
vi.mock("@/lib/ticket-refunds", () => ({ startTestTicketRefund: mocks.start }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: () => ({
  rpc: mocks.rpc,
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: mocks.order }) }) }),
}) }));
import { POST } from "@/app/api/internal/admin/orders/[orderId]/tickets/[ticketId]/refund/route";

const orderId = "00000000-0000-4000-8000-000000000001";
const ticketId = "00000000-0000-4000-8000-000000000002";
const refundId = "00000000-0000-4000-8000-000000000003";
const actorId = "00000000-0000-4000-8000-000000000004";
const token = "test-only-token-with-at-least-32-characters";
const context = { params: Promise.resolve({ orderId, ticketId }) };

function request(body: unknown = { refundId, actorId, amount: 1250 }, authorized = true) {
  return new Request("https://ticketing.example/api/internal/refund", {
    method: "POST", headers: authorized ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
  });
}

describe("internal ticket refund", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "true");
    mocks.rpc.mockResolvedValue({ data: refundId, error: null });
    mocks.order.mockResolvedValue({ data: { checkout_session_id: "cs_test_checkout" }, error: null });
    mocks.start.mockResolvedValue("updated");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("requires authentication, test mode and valid amounts", async () => {
    expect((await POST(request(undefined, false), context)).status).toBe(401);
    expect((await POST(request({ refundId, actorId, amount: 0 }), context)).status).toBe(400);
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "");
    expect((await POST(request(), context)).status).toBe(503);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("reserves the order-scoped refund with the actor before sending", async () => {
    expect(await (await POST(request(), context)).json()).toEqual({ result: "updated" });
    expect(mocks.rpc).toHaveBeenCalledWith("reserve_new_ticket_refund", {
      p_order_id: orderId, p_ticket_id: ticketId, p_refund_id: refundId, p_requested_by: actorId, p_amount: 1250,
    });
    expect(mocks.start).toHaveBeenCalledWith(refundId);
  });

  it("does not submit if reservation fails and does not hide ambiguous send outcomes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.rpc.mockResolvedValueOnce({ data: null, error: new Error("not eligible") });
    expect((await POST(request(), context)).status).toBe(503);
    expect(mocks.start).not.toHaveBeenCalled();
    mocks.start.mockRejectedValueOnce(new Error("unknown"));
    expect((await POST(request(), context)).status).toBe(503);
  });

  it("does not reserve a refund for an order in another payment mode", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.order.mockResolvedValue({ data: { checkout_session_id: "cs_live_checkout" }, error: null });
    expect((await POST(request(), context)).status).toBe(503);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
