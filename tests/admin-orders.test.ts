import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));

import { GET } from "@/app/api/internal/admin/orders/route";

const token = "test-only-token-with-at-least-32-characters";
const createdAt = "2026-12-05T06:00:00.123456+00:00";

function request(authorization?: string, cursor?: string) {
  const url = new URL("https://ticketing.example/api/internal/admin/orders");
  if (cursor !== undefined) url.searchParams.set("cursor", cursor);
  return new Request(url, { headers: authorization ? { authorization } : {} });
}

describe("internal admin orders", () => {
  const query = {
    select: vi.fn(),
    order: vi.fn(),
    limit: vi.fn(),
    or: vi.fn(),
    eq: vi.fn(),
    gt: vi.fn(),
    in: vi.fn(),
    then: (resolve: (value: { data: unknown[] | null; error: { message: string } | null }) => void) =>
      resolve({ data: [], error: null }),
  };
  const from = vi.fn();
  const refunds = { select: vi.fn(), eq: vi.fn(), in: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", token);
    query.select.mockReturnValue(query);
    query.order.mockReturnValue(query);
    query.limit.mockReturnValue(query);
    query.or.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    query.gt.mockReturnValue(query);
    query.in.mockReturnValue(query);
    query.then = (resolve) => resolve({ data: [], error: null });
    refunds.select.mockReturnValue(refunds);
    refunds.eq.mockReturnValue(refunds);
    refunds.in.mockResolvedValue({ data: [], error: null });
    from.mockImplementation((table: string) => table === "ticket_refunds" ? refunds : query);
    mocks.getSupabaseAdmin.mockReturnValue({ from });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("rejects unauthorized requests before accessing the database", async () => {
    expect((await GET(request())).status).toBe(401);
    expect((await GET(request("Bearer wrong"))).status).toBe(401);
    expect(from).not.toHaveBeenCalled();
  });

  it("fails closed when the service token is missing", async () => {
    vi.stubEnv("TICKETING_ADMIN_API_TOKEN", "");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await GET(request(`Bearer ${token}`))).status).toBe(503);
    expect(from).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("returns a cursor and resumes after the last order", async () => {
    const orders = Array.from({ length: 26 }, (_, index) => ({
      id: `00000000-0000-0000-0000-${String(26 - index).padStart(12, "0")}`,
      created_at: createdAt,
      sold_out_notification_status: null,
      project_id: 3,
      checkout_attempts: { payment_mode: "test", checkout_attempt_items: [{ event_id: 3 }] },
    }));
    query.then = (resolve) => resolve({ data: orders, error: null });
    const first = await GET(request(`Bearer ${token}`));
    const body = await first.json();
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(body.orders).toHaveLength(25);
    expect(body.nextCursor).toBeTruthy();

    await GET(request(`Bearer ${token}`, body.nextCursor));
    expect(query.or).toHaveBeenCalledWith(
      `created_at.lt.${createdAt},and(created_at.eq.${createdAt},id.lt.00000000-0000-0000-0000-000000000002)`,
    );
  });

  it("rejects malformed cursors without querying", async () => {
    const cursor = Buffer.from(JSON.stringify({
      createdAt: `${createdAt},id.eq.other`,
      id: "00000000-0000-0000-0000-000000000001",
    })).toString("base64url");
    expect((await GET(request(`Bearer ${token}`, cursor))).status).toBe(400);
    expect(from).not.toHaveBeenCalled();
  });

  it("filters paid sold-out orders before pagination", async () => {
    const url = "https://ticketing.example/api/internal/admin/orders?attention=capacity";
    const response = await GET(new Request(url, { headers: { authorization: `Bearer ${token}` } }));
    expect(await response.json()).toEqual({ orders: [], nextCursor: null, filter: "capacity" });
    expect(query.eq).toHaveBeenCalledWith("status", "capacity_exceeded");
    expect(query.gt).toHaveBeenCalledWith("amount_total", 0);
    expect(query.limit).toHaveBeenCalledWith(26);
  });

  it("filters unresolved ticket emails before pagination", async () => {
    const url = "https://ticketing.example/api/internal/admin/orders?attention=email";
    const response = await GET(new Request(url, { headers: { authorization: `Bearer ${token}` } }));
    expect(await response.json()).toEqual({ orders: [], nextCursor: null, filter: "email" });
    expect(query.eq).toHaveBeenCalledWith("status", "fulfilled");
    expect(query.in).toHaveBeenCalledWith("ticket_email_status", ["pending", "failed", "unknown"]);
  });

  it("rejects unknown order filters without querying", async () => {
    const url = "https://ticketing.example/api/internal/admin/orders?attention=other";
    expect((await GET(new Request(url, { headers: { authorization: `Bearer ${token}` } }))).status).toBe(400);
    expect(from).not.toHaveBeenCalled();
  });

  it("reports database failures instead of returning an empty list", async () => {
    query.then = (resolve) => resolve({ data: null, error: { message: "database unavailable" } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await GET(request(`Bearer ${token}`));
    expect(result.status).toBe(500);
    expect(await result.json()).toEqual({ error: "Could not load orders" });
    log.mockRestore();
  });

  it("adds sold-out refund statuses without exposing provider IDs", async () => {
    const id = "00000000-0000-0000-0000-000000000001";
    query.then = (resolve) => resolve({ data: [{ id, created_at: createdAt, sold_out_notification_status: "unknown",
      project_id: 3, checkout_attempts: { payment_mode: "test", checkout_attempt_items: [{ event_id: 3 }] } }], error: null });
    refunds.in.mockResolvedValue({
      data: [{ order_id: id, status: "pending", stripe_status: "requires_action" }],
      error: null,
    });
    const response = await GET(request(`Bearer ${token}`));
    expect(await response.json()).toEqual({
      orders: [{ id, created_at: createdAt, capacity_refund: { status: "pending", stripe_status: "requires_action" }, sold_out_notification_status: "unknown",
        event_ids: [3], payment_mode: "test", refund_available: true }],
      nextCursor: null,
    });

    expect(refunds.select).toHaveBeenCalledWith("order_id, status, stripe_status");
    expect(refunds.eq).toHaveBeenCalledWith("kind", "capacity");
    expect(refunds.in).toHaveBeenCalledWith("order_id", [id]);
  });

  it("rejects an invalid notice status", async () => {
    query.then = (resolve) => resolve({
      data: [{ id: "00000000-0000-0000-0000-000000000001", created_at: createdAt, sold_out_notification_status: "invalid",
        project_id: 3, checkout_attempts: null }], error: null,
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await GET(request(`Bearer ${token}`))).status).toBe(500);
    log.mockRestore();
  });

  it("reports refund lookup failures instead of implying no refund exists", async () => {
    query.then = (resolve) => resolve({
      data: [{ id: "00000000-0000-0000-0000-000000000001", created_at: createdAt, sold_out_notification_status: null,
        project_id: 3, checkout_attempts: null }],
      error: null,
    });

    refunds.in.mockResolvedValue({ data: null, error: { message: "database unavailable" } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await GET(request(`Bearer ${token}`))).status).toBe(500);
    log.mockRestore();
  });

  it("disables refunds when an order belongs to another payment mode", async () => {
    vi.stubEnv("TICKETING_PAYMENT_MODE", "live");
    query.then = (resolve) => resolve({ data: [{
      id: "00000000-0000-0000-0000-000000000001", created_at: createdAt,
      sold_out_notification_status: null, project_id: 3,
      checkout_attempts: { payment_mode: "test", checkout_attempt_items: [{ event_id: 3 }, { event_id: 4 }] },
    }], error: null });
    const body = await (await GET(request(`Bearer ${token}`))).json();
    expect(body.orders[0]).toMatchObject({ event_ids: [3, 4], payment_mode: "test", refund_available: false });
  });
});
