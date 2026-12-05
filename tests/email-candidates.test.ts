import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));

import { findTicketEmailCandidates } from "@/lib/find-ticket-email-candidates";
import { GET } from "@/app/api/internal/admin/orders/[orderId]/email-candidates/route";

const orderId = "00000000-0000-4000-8000-000000000001";
const attemptId = "00000000-0000-4000-8000-000000000002";
const emailId = "00000000-0000-4000-8000-000000000003";
const otherId = "00000000-0000-4000-8000-000000000004";
const token = "test-only-token-with-at-least-32-characters";

describe("email candidate search", () => {
  const fetchMock = vi.fn();
  const rpc = vi.fn();
  let attempt: object | null;
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("RESEND_API_KEY", "test-key");
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    vi.stubGlobal("fetch", fetchMock);
    attempt = { id: attemptId, order_id: orderId, status: "unknown" };
    mocks.getSupabaseAdmin.mockReturnValue({
      from: (table: string) => ({
        select: () => ({ eq: () => table === "ticket_email_attempts"
          ? { in: () => ({ maybeSingle: async () => ({ data: attempt, error: null }) }) }
          : { single: async () => ({ data: { user_email: "buyer@example.com" }, error: null }) } }),
      }),
      rpc,
    });
    fetchMock.mockResolvedValue(Response.json({
      object: "list", has_more: true,
      data: [
        { id: emailId, to: ["BUYER@example.com"] },
        { id: otherId, to: ["other@example.com"] },
      ],
    }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns recipient matches only as candidates, with the provider cursor", async () => {
    await expect(findTicketEmailCandidates(orderId, null)).resolves.toEqual({
      attemptId, candidates: [emailId], nextCursor: otherId,
    });
    expect(fetchMock.mock.calls[0][0].toString()).toBe("https://api.resend.com/emails?limit=100");
    expect(fetchMock.mock.calls[0][1].headers["User-Agent"]).toBe("diaspora-ticketing/0.1");
    expect(rpc).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(Response.json({ object: "list", has_more: false, data: [] }));
    await findTicketEmailCandidates(orderId, emailId);
    expect(fetchMock.mock.calls[1][0].toString()).toContain(`after=${emailId}`);
  });

  it("does not claim absence means failure and handles a missing unresolved attempt", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ object: "list", has_more: false, data: [] }));
    await expect(findTicketEmailCandidates(orderId, null)).resolves.toEqual({
      attemptId, candidates: [], nextCursor: null,
    });
    attempt = null;
    await expect(findTicketEmailCandidates(orderId, null)).resolves.toEqual({
      attemptId: null, candidates: [], nextCursor: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    ["provider error", Response.json({}, { status: 429 })],
    ["invalid recipient list", Response.json({ object: "list", has_more: false, data: [{ id: emailId }] })],
    ["invalid pagination", Response.json({ object: "list", has_more: true, data: [] })],
  ])("surfaces %s instead of returning no matches", async (_label, response) => {
    fetchMock.mockResolvedValue(response);
    await expect(findTicketEmailCandidates(orderId, null)).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("requires the shared service token and rejects invalid cursors", async () => {
    const context = { params: Promise.resolve({ orderId }) };
    const url = `http://localhost/api/internal/admin/orders/${orderId}/email-candidates`;
    expect((await GET(new Request(url), context)).status).toBe(401);
    const invalid = new Request(`${url}?cursor=not-a-uuid`, { headers: { authorization: `Bearer ${token}` } });
    expect((await GET(invalid, context)).status).toBe(400);
    expect(mocks.getSupabaseAdmin).not.toHaveBeenCalled();
  });
});
