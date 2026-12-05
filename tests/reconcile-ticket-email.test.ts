import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));

import { reconcileTicketEmailAcceptance } from "@/lib/reconcile-ticket-email";

const attemptId = "00000000-0000-4000-8000-000000000001";
const emailId = "00000000-0000-4000-8000-000000000002";
const orderId = "00000000-0000-4000-8000-000000000003";
const actorId = "00000000-0000-4000-8000-000000000004";
const email = {
  object: "email",
  id: emailId,
  to: ["buyer@example.com"],
  last_event: "sent",
  tags: [{ name: "ticket_email_attempt", value: attemptId }],
};

describe("verified email acceptance", () => {
  const rpc = vi.fn();
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("RESEND_API_KEY", "test-key");
    vi.stubGlobal("fetch", fetchMock);
    mocks.getSupabaseAdmin.mockReturnValue({
      from: (table: string) => ({
        select: () => ({ eq: () => ({ single: async () => ({
          data: table === "ticket_email_attempts"
            ? { id: attemptId, order_id: orderId } : { user_email: "buyer@example.com" },
          error: null,
        }) }) }),
      }),
      rpc,
    });
    rpc.mockResolvedValue({ data: "updated", error: null });
    fetchMock.mockResolvedValue(Response.json(email));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("verifies the provider email, tag and recipient before recording acceptance", async () => {
    await expect(reconcileTicketEmailAcceptance(orderId, attemptId, emailId, actorId)).resolves.toBe("updated");
    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.resend.com/emails/${emailId}`,
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(rpc).toHaveBeenCalledWith("admin_reconcile_ticket_email_acceptance", {
      p_order_id: orderId, p_attempt_id: attemptId, p_provider_email_id: emailId,
      p_recipient: "buyer@example.com", p_actor_id: actorId,
    });
  });

  it("recognizes delivery as evidence of acceptance", async () => {
    fetchMock.mockResolvedValue(Response.json({ ...email, last_event: "delivered" }));
    await expect(reconcileTicketEmailAcceptance(orderId, attemptId, emailId, actorId)).resolves.toBe("updated");
  });

  it.each([
    ["wrong ID", { id: "another" }],
    ["wrong recipient", { to: ["other@example.com"] }],
    ["multiple recipients", { to: ["buyer@example.com", "other@example.com"] }],
    ["missing tag", { tags: [] }],
    ["wrong tag", { tags: [{ name: "ticket_email_attempt", value: "other" }] }],
    ["duplicate tag", { tags: [...email.tags, ...email.tags] }],
    ["failed delivery", { last_event: "failed" }],
    ["suppressed delivery", { last_event: "suppressed" }],
    ["unrecognized event", { last_event: "new_status" }],
  ])("does not resolve an attempt for %s", async (_label, change) => {
    fetchMock.mockResolvedValue(Response.json({ ...email, ...change }));
    await expect(reconcileTicketEmailAcceptance(orderId, attemptId, emailId, actorId)).rejects.toThrow("does not confirm");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("does not infer failure from a missing provider record", async () => {
    fetchMock.mockResolvedValue(Response.json({}, { status: 404 }));
    await expect(reconcileTicketEmailAcceptance(orderId, attemptId, emailId, actorId)).rejects.toThrow("Could not verify");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("surfaces database conflicts", async () => {
    rpc.mockResolvedValue({ data: null, error: { message: "conflict" } });
    await expect(reconcileTicketEmailAcceptance(orderId, attemptId, emailId, actorId)).rejects.toThrow("Could not record");
  });

  it("rejects an attempt from another order before contacting Resend", async () => {
    const wrongOrder = "00000000-0000-4000-8000-000000000005";
    await expect(reconcileTicketEmailAcceptance(wrongOrder, attemptId, emailId, actorId))
      .rejects.toThrow("Invalid email attempt");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
});
