import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  getSupabaseAdmin: vi.fn(),
  getCurrentEvent: vi.fn(),
  renderTicketEmail: vi.fn(),
}));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock("@/lib/events", () => ({ getCurrentEvent: mocks.getCurrentEvent }));
vi.mock("@/lib/ticket-email", () => ({ renderTicketEmail: mocks.renderTicketEmail }));

import { retryFailedTicketEmail, sendInitialTicketEmail } from "@/lib/send-ticket-email";

const orderId = "00000000-0000-4000-8000-000000000001";
const attemptId = "00000000-0000-4000-8000-000000000002";
const event = {
  id: 3, title: "Event", event_date: "2027-01-01T12:00:00Z",
  slug: null, location: null, img: null,
};
const row = {
  id: "00000000-0000-4000-8000-000000000004",
  project_id: 3, ticket_code: "CODE", qr_token: "secret-token",
  first_name: "Test", last_name: "Buyer", order_ticket_number: 1, status: "issued",
};
const message = {
  subject: "Tickets", html: "<p>Tickets</p>", text: "Tickets",
  attachments: [{ filename: "qr.png", content: Buffer.from("qr"), contentId: "qr", contentType: "image/png" }],
};

describe("initial ticket email", () => {
  const rpc = vi.fn();
  const fetchMock = vi.fn();
  let pages: unknown[][];
  let order: object;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("RESEND_API_KEY", "test-key");
    vi.stubEnv("RESEND_FROM_EMAIL", "Tickets <tickets@example.com>");
    vi.stubGlobal("fetch", fetchMock);
    pages = [[row], []];
    order = { id: orderId, user_email: "buyer@example.com", quantity: 1, status: "fulfilled" };
    rpc.mockImplementation(async (name: string) => ({
      data: name === "reserve_ticket_email_attempt" || name === "reserve_failed_ticket_email_retry" ? "created" : "updated", error: null,
    }));
    mocks.getSupabaseAdmin.mockReturnValue({
      rpc,
      from: (table: string) => ({
        select: () => table === "ticket_orders"
          ? { eq: () => ({ single: async () => ({ data: order, error: null }) }) }
          : { eq: () => {
            const query = {
              gt: () => query,
              order: () => ({ limit: async () => ({ data: pages.shift(), error: null }) }),
            };
            return query;
          } },
      }),
    });
    mocks.getCurrentEvent.mockResolvedValue(event);
    mocks.renderTicketEmail.mockResolvedValue(message);
    fetchMock.mockResolvedValue(Response.json({ id: "email-id" }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("sends one complete email and records provider acceptance", async () => {
    order = { id: orderId, user_email: "buyer@example.com", quantity: 2, status: "fulfilled" };
    pages = [[row], [{ ...row, order_ticket_number: 2, ticket_code: "SECOND" }], []];
    await expect(sendInitialTicketEmail(orderId, attemptId)).resolves.toBe("accepted");
    expect(mocks.getCurrentEvent).toHaveBeenCalledTimes(1);
    expect(mocks.renderTicketEmail.mock.calls[0][0]).toHaveLength(2);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(options.headers["Idempotency-Key"]).toBe(`ticket-email/${attemptId}`);
    expect(JSON.parse(options.body)).toMatchObject({
      to: ["buyer@example.com"],
      attachments: [{ content: "cXI=", content_id: "qr" }],
      tags: [{ name: "ticket_email_attempt", value: attemptId }],
    });
    expect(rpc).toHaveBeenLastCalledWith("record_ticket_email_attempt_result", {
      p_attempt_id: attemptId, p_status: "accepted", p_provider_email_id: "email-id", p_error_code: null,
    });
  });

  it("does not resend an existing attempt", async () => {
    rpc.mockResolvedValueOnce({ data: "already_exists", error: null });
    await expect(sendInitialTicketEmail(orderId, attemptId)).resolves.toBe("already_exists");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("uses the audited failed-only reservation for admin retries", async () => {
    const actorId = "00000000-0000-4000-8000-000000000003";
    await expect(retryFailedTicketEmail(orderId, attemptId, actorId)).resolves.toBe("accepted");
    expect(rpc).toHaveBeenCalledWith("reserve_failed_ticket_email_retry", {
      p_order_id: orderId, p_attempt_id: attemptId, p_requested_by: actorId,
    });
  });

  it("resends only active tickets after verifying refunded tickets", async () => {
    const refundedId = "00000000-0000-4000-8000-000000000005";
    order = { id: orderId, user_email: "buyer@example.com", quantity: 2, status: "fulfilled" };
    pages = [[row, { ...row, id: refundedId, order_ticket_number: 2, status: "refunded" }], []];
    await expect(retryFailedTicketEmail(orderId, attemptId, "00000000-0000-4000-8000-000000000003", [refundedId])).resolves.toBe("accepted");
    expect(mocks.renderTicketEmail.mock.calls[0][0]).toHaveLength(1);
  });

  it("does not resend if ticket status differs from verified refunds", async () => {
    pages = [[{ ...row, status: "refunded" }], []];
    await expect(retryFailedTicketEmail(orderId, attemptId, "00000000-0000-4000-8000-000000000003", [])).rejects.toThrow("preparation failed");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not send if a retry reservation is rejected", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: new Error("unresolved") });
    await expect(retryFailedTicketEmail(orderId, attemptId, "00000000-0000-4000-8000-000000000003")).rejects.toThrow("reserve");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["missing tickets", [[row], []], 2],
    ["refunded ticket", [[{ ...row, status: "refunded" }]], 1],
    ["gap in ticket numbers", [[{ ...row, order_ticket_number: 2 }]], 1],
    ["missing ticket number", [[{ ...row, order_ticket_number: null }]], 1],
  ])("records a preparation failure for %s without sending", async (_label, ticketPages, quantity) => {
    order = { id: orderId, user_email: "buyer@example.com", quantity, status: "fulfilled" };
    pages = ticketPages;
    await expect(sendInitialTicketEmail(orderId, attemptId)).rejects.toThrow("preparation failed");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenLastCalledWith("record_ticket_email_attempt_result", expect.objectContaining({
      p_status: "failed", p_error_code: "ticket_data_invalid",
    }));
  });

  it.each([400, 422])("marks a provider validation rejection with status %i as failed", async (status) => {
    fetchMock.mockResolvedValue(Response.json({ name: "validation_error" }, { status }));
    await expect(sendInitialTicketEmail(orderId, attemptId)).rejects.toThrow("rejected");
    expect(rpc).toHaveBeenLastCalledWith("record_ticket_email_attempt_result", expect.objectContaining({
      p_status: "failed", p_error_code: "provider_rejected",
    }));
  });

  it.each([
    ["network failure", () => fetchMock.mockRejectedValue(new Error("network error"))],
    ["idempotency conflict", () => fetchMock.mockResolvedValue(
      Response.json({ name: "concurrent_idempotent_requests" }, { status: 409 }))],
    ["server failure", () => fetchMock.mockResolvedValue(
      Response.json({ name: "application_error" }, { status: 500 }))],
    ["malformed success", () => fetchMock.mockResolvedValue(Response.json({}))],
  ])("blocks retries when the outcome is uncertain: %s", async (_label, setup) => {
    setup();
    await expect(sendInitialTicketEmail(orderId, attemptId)).rejects.toThrow("outcome is unknown");
    expect(rpc).toHaveBeenLastCalledWith("record_ticket_email_attempt_result", expect.objectContaining({
      p_status: "unknown", p_error_code: "provider_error",
    }));
  });

  it("surfaces an unrecorded acceptance without sending a second message", async () => {
    rpc.mockResolvedValueOnce({ data: "created", error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "database unavailable" } });
    await expect(sendInitialTicketEmail(orderId, attemptId)).rejects.toThrow("remains unresolved");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports acceptance if verification wins a race with a network error", async () => {
    fetchMock.mockRejectedValue(new Error("network error"));
    rpc.mockResolvedValueOnce({ data: "created", error: null })
      .mockResolvedValueOnce({ data: "already_accepted", error: null });
    await expect(sendInitialTicketEmail(orderId, attemptId)).resolves.toBe("accepted");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
