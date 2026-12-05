import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: () => ({ from: mocks.from }) }));
import { GET } from "@/app/api/internal/admin/historical-orders/route";

const token = "test-only-token-with-at-least-32-characters";
const orderId = "00000000-0000-4000-8000-000000000001";
const ticketId = "00000000-0000-4000-8000-000000000002";
const row = {
  source_order_id: orderId, created_at: "2026-12-05T06:00:00+00:00",
  order_data: { id: orderId, user_email: "buyer@example.invalid", quantity: 1, amount_total: 2500,
    currency: "usd", status: "fulfilled", stripe_payment_intent_id: "private-payment" },
  tickets_data: [{ id: ticketId, order_id: orderId, project_id: 3, ticket_code: "CODE",
    status: "issued", first_name: "Test", last_name: "Buyer", qr_token: "private-qr" }],
};

describe("historical order endpoint", () => {
  const query = { select: vi.fn(), order: vi.fn(), limit: vi.fn(), or: vi.fn(),
    then: (resolve: (value: { data: unknown; error: unknown }) => void) => resolve({ data: [row], error: null }) };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    query.select.mockReturnValue(query);
    query.order.mockReturnValue(query);
    query.limit.mockReturnValue(query);
    query.or.mockReturnValue(query);
    query.then = (resolve) => resolve({ data: [row], error: null });
    mocks.from.mockReturnValue(query);
  });

  it("requires service authorization and rejects malformed cursors", async () => {
    expect((await GET(new Request("https://example.test/"))).status).toBe(401);
    expect((await GET(new Request("https://example.test/?cursor=bad!", {
      headers: { authorization: `Bearer ${token}` },
    }))).status).toBe(400);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("returns read-only records without QR tokens or payment IDs", async () => {
    const response = await GET(new Request("https://example.test/", { headers: { authorization: `Bearer ${token}` } }));
    const result = await response.text();
    expect(response.status).toBe(200);
    expect(result).toContain("buyer@example.invalid");
    expect(result).toContain("CODE");
    expect(result).not.toContain("private-qr");
    expect(result).not.toContain("private-payment");
  });

  it("does not display a ticket attached to a different order", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    query.then = (resolve) => resolve({ data: [{ ...row, tickets_data: [{ ...row.tickets_data[0], order_id: ticketId }] }], error: null });
    expect((await GET(new Request("https://example.test/", { headers: { authorization: `Bearer ${token}` } }))).status).toBe(500);
    log.mockRestore();
  });
});
