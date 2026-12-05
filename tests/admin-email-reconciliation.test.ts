import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ reconcile: vi.fn() }));
vi.mock("@/lib/reconcile-ticket-email", () => ({
  reconcileTicketEmailAcceptance: mocks.reconcile,
  EmailVerificationMismatch: class EmailVerificationMismatch extends Error {},
}));

import { POST } from "@/app/api/internal/admin/orders/[orderId]/email-reconciliation/route";
import { EmailVerificationMismatch } from "@/lib/reconcile-ticket-email";

const orderId = "00000000-0000-4000-8000-000000000001";
const attemptId = "00000000-0000-4000-8000-000000000002";
const emailId = "00000000-0000-4000-8000-000000000003";
const actorId = "00000000-0000-4000-8000-000000000004";
const token = "test-only-token-with-at-least-32-characters";
const context = { params: Promise.resolve({ orderId }) };

function request(body: unknown, authorized = true) {
  return new Request("https://ticketing.example/api/internal/reconcile", {
    method: "POST",
    headers: authorized ? { authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
  });
}

describe("internal email reconciliation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    mocks.reconcile.mockResolvedValue("updated");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("rejects unauthorized and invalid requests before verification", async () => {
    expect((await POST(request({}, false), context)).status).toBe(401);
    expect((await POST(request({ attemptId, emailId, actorId: "invalid" }), context)).status).toBe(400);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });
  it("passes the order, candidate, attempt and actor to verified reconciliation", async () => {
    const result = await POST(request({ attemptId, emailId, actorId }), context);
    expect(await result.json()).toEqual({ result: "updated" });
    expect(mocks.reconcile).toHaveBeenCalledWith(orderId, attemptId, emailId, actorId);
  });
  it("reports a mismatch without changing an attempt", async () => {
    mocks.reconcile.mockRejectedValue(new EmailVerificationMismatch());
    const result = await POST(request({ attemptId, emailId, actorId }), context);
    expect(result.status).toBe(422);
  });
});
