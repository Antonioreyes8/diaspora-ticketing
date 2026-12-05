import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));

import { sendInitialTicketEmail } from "@/lib/send-ticket-email";
import { GET as findCandidates } from "@/app/api/internal/admin/orders/[orderId]/email-candidates/route";
import { POST as verifyCandidate } from "@/app/api/internal/admin/orders/[orderId]/email-reconciliation/route";

const orderId = "00000000-0000-4000-8000-000000000001";
const attemptId = "00000000-0000-4000-8000-000000000002";
const emailId = "00000000-0000-4000-8000-000000000003";
const otherId = "00000000-0000-4000-8000-000000000004";
const actorId = "00000000-0000-4000-8000-000000000005";
const token = "test-only-token-with-at-least-32-characters";
const recipient = "buyer@example.invalid";
const context = { params: Promise.resolve({ orderId }) };

function verificationRequest(id: string) {
  return new Request("https://ticketing.example/api/internal/reconcile", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ attemptId, emailId: id, actorId }),
  });
}

describe("simulated ticket email recovery", () => {
  let status: "none" | "pending" | "unknown" | "accepted";
  let sentPayload: Record<string, unknown> | null;
  let providerAccepted: boolean;
  let outcomeRecordingFails: boolean;
  let audit: { actor: unknown; providerId: unknown }[];
  let providerSends: number;
  let idempotencyKey: string | null;
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    rpcCalls.length = 0;
    status = "none";
    sentPayload = null;
    providerAccepted = true;
    outcomeRecordingFails = false;
    audit = [];
    providerSends = 0;
    idempotencyKey = null;
    vi.stubEnv("MAIN_SITE_URL", "https://main.example.invalid");
    vi.stubEnv("RESEND_API_KEY", "fake-resend-key");
    vi.stubEnv("RESEND_FROM_EMAIL", "Tickets <tickets@example.invalid>");
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);

    const tickets = [1, 2].map((number) => ({
      project_id: 3, ticket_code: `CODE-${number}`, qr_token: `fake-token-${number}`,
      first_name: "Test", last_name: "Buyer", order_ticket_number: number, status: "issued",
    }));
    mocks.getSupabaseAdmin.mockReturnValue({
      from(table: string) {
        return {
          select() {
            return {
              eq() {
                if (table === "ticket_orders") {
                  return { single: async () => ({
                    data: { id: orderId, user_email: recipient, quantity: 2, status: "fulfilled" }, error: null,
                  }) };
                }
                if (table === "ticket_email_attempts") {
                  return {
                    single: async () => ({ data: { id: attemptId, order_id: orderId, status }, error: null }),
                    in: () => ({ maybeSingle: async () => ({
                      data: status === "pending" || status === "unknown"
                        ? { id: attemptId, order_id: orderId, status } : null,
                      error: null,
                    }) }),
                  };
                }
                if (table === "tickets") {
                  let after = 0;
                  const query = {
                    gt(_field: string, value: number) { after = value; return query; },
                    order() { return { limit: async () => ({
                      data: tickets.filter((ticket) => ticket.order_ticket_number > after), error: null,
                    }) }; },
                  };
                  return query;
                }
                throw new Error(`Unexpected table: ${table}`);
              },
            };
          },
        };
      },
      async rpc(name: string, args: Record<string, unknown>) {
        rpcCalls.push({ name, args });
        if (name === "reserve_ticket_email_attempt") {
          if (status !== "none") return { data: "already_exists", error: null };
          status = "pending";
          return { data: "created", error: null };
        }
        if (name === "record_ticket_email_attempt_result") {
          if (args.p_status !== "unknown") throw new Error("Unexpected simulated email outcome");
          if (outcomeRecordingFails) return { data: null, error: { message: "simulated database failure" } };
          status = "unknown";
          return { data: "updated", error: null };
        }
        if (name === "admin_reconcile_ticket_email_acceptance") {
          const result = status === "accepted" ? "already_current" : "updated";
          status = "accepted";
          audit.push({ actor: args.p_actor_id, providerId: args.p_provider_email_id });
          return { data: result, error: null };
        }
        throw new Error(`Unexpected RPC: ${name}`);
      },
    });

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input.toString());
      if (url.origin === "https://main.example.invalid" && url.pathname === "/api/events/3") {
        return Response.json({ event: {
          id: 3, title: "Current event", event_date: "2027-01-01T12:00:00Z",
          slug: null, location: null, img: null,
        } });
      }
      if (url.origin === "https://api.resend.com" && url.pathname === "/emails" && init?.method === "POST") {
        providerSends++;
        idempotencyKey = new Headers(init.headers).get("Idempotency-Key");
        sentPayload = JSON.parse(String(init.body));
        throw new DOMException("Simulated lost response", "TimeoutError");
      }
      if (url.origin === "https://api.resend.com" && url.pathname === "/emails") {
        return Response.json({
          object: "list", has_more: false, data: providerAccepted
            ? [{ id: otherId, to: [recipient] }, { id: emailId, to: [recipient] }] : [],
        });
      }
      if (url.origin === "https://api.resend.com" && url.pathname.startsWith("/emails/")) {
        if (!providerAccepted) return Response.json({}, { status: 404 });
        const id = url.pathname.split("/").at(-1);
        return Response.json({
          object: "email", id, to: [recipient], last_event: "sent",
          tags: id === emailId ? sentPayload?.tags : [{ name: "ticket_email_attempt", value: "different" }],
        });
      }
      throw new Error(`Unexpected simulated request: ${url.origin}${url.pathname}`);
    }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("finds and verifies an accepted email after its response is lost, without resending", async () => {
    await expect(sendInitialTicketEmail(orderId, attemptId)).rejects.toThrow("outcome is unknown");
    expect(status).toBe("unknown");
    expect(idempotencyKey).toBe(`ticket-email/${attemptId}`);
    expect(rpcCalls.at(-1)?.args).toMatchObject({ p_status: "unknown", p_error_code: "provider_timeout" });
    expect(sentPayload).toMatchObject({
      to: [recipient], subject: "Your tickets for Current event",
      tags: [{ name: "ticket_email_attempt", value: attemptId }],
      attachments: [{ content_id: "ticket-qr-1" }, { content_id: "ticket-qr-2" }],
    });
    expect(await sendInitialTicketEmail(orderId, attemptId)).toBe("already_exists");

    const search = await findCandidates(new Request("https://ticketing.example/search", {
      headers: { authorization: `Bearer ${token}` },
    }), context);
    expect(await search.json()).toEqual({ attemptId, candidates: [otherId, emailId], nextCursor: null });
    expect((await verifyCandidate(verificationRequest(otherId), context)).status).toBe(422);
    expect(status).toBe("unknown");
    expect(audit).toEqual([]);

    const verified = await verifyCandidate(verificationRequest(emailId), context);
    expect(await verified.json()).toEqual({ result: "updated" });
    expect(status).toBe("accepted");
    expect(audit).toEqual([{ actor: actorId, providerId: emailId }]);
    expect(providerSends).toBe(1);
  });

  it("leaves a missing or unverified provider record unresolved", async () => {
    providerAccepted = false;
    await expect(sendInitialTicketEmail(orderId, attemptId)).rejects.toThrow("outcome is unknown");
    const search = await findCandidates(new Request("https://ticketing.example/search", {
      headers: { authorization: `Bearer ${token}` },
    }), context);
    expect(await search.json()).toEqual({ attemptId, candidates: [], nextCursor: null });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await verifyCandidate(verificationRequest(emailId), context)).status).toBe(503);
    log.mockRestore();
    expect(status).toBe("unknown");
    expect(audit).toEqual([]);
    expect(providerSends).toBe(1);
  });

  it("can verify an attempt left pending when recording the timeout fails", async () => {
    outcomeRecordingFails = true;
    await expect(sendInitialTicketEmail(orderId, attemptId)).rejects.toThrow("remains unresolved");
    expect(status).toBe("pending");
    const search = await findCandidates(new Request("https://ticketing.example/search", {
      headers: { authorization: `Bearer ${token}` },
    }), context);
    expect(await search.json()).toMatchObject({ attemptId, candidates: [otherId, emailId] });
    expect((await verifyCandidate(verificationRequest(emailId), context)).status).toBe(200);
    expect(status).toBe("accepted");
    expect(audit).toEqual([{ actor: actorId, providerId: emailId }]);
    expect(providerSends).toBe(1);
  });
});
