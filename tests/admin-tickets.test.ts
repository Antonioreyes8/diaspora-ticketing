import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn(), loadAmounts: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock("@/lib/ticket-paid-amounts", () => ({ loadTicketPaidAmounts: mocks.loadAmounts }));

import { GET } from "@/app/api/internal/admin/orders/[orderId]/tickets/route";

const token = "test-only-token-with-at-least-32-characters";
const orderId = "00000000-0000-0000-0000-000000000001";

function request(cursor?: string, authenticated = true) {
  const url = new URL("https://ticketing.example/api/internal/admin/orders/test/tickets");
  if (cursor !== undefined) url.searchParams.set("cursor", cursor);
  return new Request(url, { headers: authenticated ? { authorization: `Bearer ${token}` } : {} });
}
const context = { params: Promise.resolve({ orderId }) };

describe("internal order tickets", () => {
  const query = {
    select: vi.fn(),
    eq: vi.fn(),
    order: vi.fn(),
    limit: vi.fn(),
    or: vi.fn(),
    is: vi.fn(),
    gt: vi.fn(),
    then: (resolve: (value: { data: unknown[]; error: null }) => void) =>
      resolve({ data: [], error: null }),
  };
  const from = vi.fn();
  const refunds = { select: vi.fn(), eq: vi.fn(), in: vi.fn(), order: vi.fn(), range: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadAmounts.mockResolvedValue({ amountFor: () => 1250 });
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    for (const method of [query.select, query.eq, query.order, query.limit, query.or, query.is, query.gt]) {
      method.mockReturnValue(query);
    }
    query.then = (resolve) => resolve({ data: [], error: null });
    for (const method of [refunds.select, refunds.eq, refunds.in, refunds.order]) method.mockReturnValue(refunds);
    refunds.range.mockResolvedValue({ data: [], error: null });
    from.mockImplementation((table: string) => table === "ticket_refunds" ? refunds : query);
    mocks.getSupabaseAdmin.mockReturnValue({ from });
  });

  it("requires authorization and a valid order ID", async () => {
    expect((await GET(request(undefined, false), context)).status).toBe(401);
    expect((await GET(request(), { params: Promise.resolve({ orderId: "invalid" }) })).status).toBe(400);
    expect(from).not.toHaveBeenCalled();
  });

  it("pages numbered tickets without requesting QR tokens", async () => {
    const records = Array.from({ length: 51 }, (_, index) => ({
      id: `00000000-0000-0000-0000-${String(index + 1).padStart(12, "0")}`,
      order_ticket_number: index + 1,
    }));
    query.then = (resolve) => resolve({ data: records, error: null });
    const result = await GET(request(), context);
    const body = await result.json();
    expect(body.tickets).toHaveLength(50);
    expect(query.select.mock.calls[0][0]).not.toContain("qr_token");
    await GET(request(body.nextCursor), context);
    expect(query.or).toHaveBeenCalledWith("order_ticket_number.gt.50,order_ticket_number.is.null");
  });

  it("pages tickets with no order number by ID", async () => {
    const cursor = Buffer.from(JSON.stringify({
      number: null,
      id: "00000000-0000-0000-0000-000000000010",
    })).toString("base64url");
    await GET(request(cursor), context);
    expect(query.is).toHaveBeenCalledWith("order_ticket_number", null);
    expect(query.gt).toHaveBeenCalledWith("id", "00000000-0000-0000-0000-000000000010");
  });

  it("includes refund status without exposing payment details", async () => {
    const ticketId = "00000000-0000-0000-0000-000000000002";
    const refundId = "00000000-0000-0000-0000-000000000003";
    query.then = (resolve) => resolve({ data: [{ id: ticketId, order_ticket_number: 1 }], error: null });
    refunds.range.mockResolvedValue({ data: [{ id: refundId, ticket_id: ticketId, amount: 1000, status: "unknown" }], error: null });
    expect(await (await GET(request(), context)).json()).toEqual({
      tickets: [{ id: ticketId, order_ticket_number: 1, paid_amount: 1250, refunds: [{ id: refundId, amount: 1000, status: "unknown" }] }],
      nextCursor: null,
    });
  });

  it("keeps tickets visible but disables refunds when paid amounts cannot be verified", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    query.then = (resolve) => resolve({ data: [{ id: "00000000-0000-0000-0000-000000000002", order_ticket_number: 1 }], error: null });
    mocks.loadAmounts.mockRejectedValue(new Error("Stripe unavailable"));
    const body = await (await GET(request(), context)).json();
    expect(body.tickets[0].paid_amount).toBeNull();
    vi.restoreAllMocks();
  });

  it("rejects malformed cursors without querying", async () => {
    const cursor = Buffer.from(JSON.stringify({
      number: "1),id.gt.anything",
      id: "00000000-0000-0000-0000-000000000010",
    })).toString("base64url");
    expect((await GET(request(cursor), context)).status).toBe(400);
    expect(from).not.toHaveBeenCalled();
  });
});
