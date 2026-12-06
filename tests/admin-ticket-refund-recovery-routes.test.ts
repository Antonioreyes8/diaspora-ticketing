import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ reconcile: vi.fn() }));
vi.mock("@/lib/ticket-refunds", () => ({ adminReconcileTicketRefund: mocks.reconcile }));
import { POST } from "@/app/api/internal/admin/orders/[orderId]/tickets/[ticketId]/refunds/[refundId]/reconciliation/route";

const orderId = "00000000-0000-4000-8000-000000000001";
const ticketId = "00000000-0000-4000-8000-000000000002";
const refundId = "00000000-0000-4000-8000-000000000003";
const actorId = "00000000-0000-4000-8000-000000000004";
const token = "test-only-token-with-at-least-32-characters";
const context = { params: Promise.resolve({ orderId, ticketId, refundId }) };

function request(authorized = true) {
  return new Request("https://ticketing.example/refund", {
    method: "POST", headers: authorized ? { authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ stripeRefundId: "re_one", actorId }),
  });
}
describe("internal ticket refund recovery routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    mocks.reconcile.mockResolvedValue("updated");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("authenticates before reconciling", async () => {
    expect((await POST(request(false), context)).status).toBe(401);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });
  it("passes scoped identifiers and the trusted actor", async () => {
    expect(await (await POST(request(), context)).json()).toEqual({ result: "updated" });
    expect(mocks.reconcile).toHaveBeenCalledWith(orderId, ticketId, refundId, "re_one", actorId);
  });
});
