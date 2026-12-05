import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ find: vi.fn(), reconcile: vi.fn() }));
vi.mock("@/lib/ticket-refunds", () => ({ findTicketRefundCandidates: mocks.find, adminReconcileTicketRefund: mocks.reconcile }));
import { GET } from "@/app/api/internal/admin/orders/[orderId]/tickets/[ticketId]/refunds/[refundId]/candidates/route";
import { POST } from "@/app/api/internal/admin/orders/[orderId]/tickets/[ticketId]/refunds/[refundId]/reconciliation/route";

const orderId = "00000000-0000-4000-8000-000000000001";
const ticketId = "00000000-0000-4000-8000-000000000002";
const refundId = "00000000-0000-4000-8000-000000000003";
const actorId = "00000000-0000-4000-8000-000000000004";
const token = "test-only-token-with-at-least-32-characters";
const context = { params: Promise.resolve({ orderId, ticketId, refundId }) };

function request(method: "GET" | "POST", authorized = true) {
  return new Request("https://ticketing.example/refund", {
    method, headers: authorized ? { authorization: `Bearer ${token}` } : {},
    ...(method === "POST" ? { body: JSON.stringify({ stripeRefundId: "re_one", actorId }) } : {}),
  });
}
describe("internal ticket refund recovery routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    mocks.find.mockResolvedValue({ candidates: ["re_one"], nextCursor: null });
    mocks.reconcile.mockResolvedValue("updated");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("authenticates before searching or reconciling", async () => {
    expect((await GET(request("GET", false), context)).status).toBe(401);
    expect((await POST(request("POST", false), context)).status).toBe(401);
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });
  it("passes scoped identifiers and the trusted actor", async () => {
    expect(await (await GET(request("GET"), context)).json()).toEqual({ refundId, candidates: ["re_one"], nextCursor: null });
    expect(await (await POST(request("POST"), context)).json()).toEqual({ result: "updated" });
    expect(mocks.find).toHaveBeenCalledWith(orderId, ticketId, refundId, null);
    expect(mocks.reconcile).toHaveBeenCalledWith(orderId, ticketId, refundId, "re_one", actorId);
  });
});
