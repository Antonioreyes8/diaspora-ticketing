import { describe, expect, it, vi } from "vitest";
import { archiveHistoricalOrders } from "../scripts/archive-historical-orders.mjs";

function source(orphanCount = 0) {
  const orders = [{ id: "00000000-0000-4000-8000-000000000001", created_at: "2026-12-05T00:00:00Z" }];
  const tickets = [{ id: "00000000-0000-4000-8000-000000000002", order_id: orders[0].id, qr_token: "private" }];
  return {
    from(table) {
      let head = false;
      const query = {
        select: vi.fn((_columns, options) => { head = options?.head === true; return query; }),
        order: vi.fn(() => query), limit: vi.fn(() => query),
        eq: vi.fn(() => query), gt: vi.fn(() => query),
        is: vi.fn(async () => ({ count: orphanCount, error: null })),
        then: (resolve) => resolve(head
          ? { count: tickets.length, error: null }
          : { data: table === "ticket_orders" ? orders : tickets, error: null }),
      };
      return query;
    },
  };
}

describe("historical import", () => {
  it("previews without writing, then upserts complete records", async () => {
    const upsert = vi.fn(async () => ({ error: null }));
    const destination = { from: () => ({ upsert }) };
    expect(await archiveHistoricalOrders(source(), destination, false)).toEqual({ orders: 1, tickets: 1 });
    expect(upsert).not.toHaveBeenCalled();
    expect(await archiveHistoricalOrders(source(), destination, true)).toEqual({ orders: 1, tickets: 1 });
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      source_order_id: "00000000-0000-4000-8000-000000000001",
      tickets_data: [expect.objectContaining({ qr_token: "private" })],
    }), { onConflict: "source_order_id" });
  });

  it("stops rather than dropping unassociated tickets", async () => {
    const upsert = vi.fn();
    await expect(archiveHistoricalOrders(source(1), { from: () => ({ upsert }) }, true)).rejects.toThrow("without an order");
    expect(upsert).not.toHaveBeenCalled();
  });

  it("verifies complete order and ticket records without writing", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const order = { id, created_at: "2026-12-05T00:00:00Z" };
    const ticket = { id: "00000000-0000-4000-8000-000000000002", order_id: id, qr_token: "private" };
    const archived = { created_at: "2026-12-05T00:00:00+00:00", order_data: order, tickets_data: [ticket] };
    const upsert = vi.fn();
    const destination = {
      from: () => ({
        select: (_columns, options) => options?.head
          ? Promise.resolve({ count: 1, error: null })
          : { eq: () => ({ maybeSingle: async () => ({ data: archived, error: null }) }) },
        upsert,
      }),
    };

    expect(await archiveHistoricalOrders(source(), destination, false, true)).toEqual({ orders: 1, tickets: 1 });
    expect(upsert).not.toHaveBeenCalled();
    archived.tickets_data[0] = { ...ticket, qr_token: "changed" };
    await expect(archiveHistoricalOrders(source(), destination, false, true)).rejects.toThrow("do not match");
    archived.tickets_data[0] = ticket;
    archived.order_data = { ...order, status: "changed" };
    await expect(archiveHistoricalOrders(source(), destination, false, true)).rejects.toThrow("do not match");
  });

  it("rejects a missing or extra archived order during verification", async () => {
    const destination = {
      from: () => ({ select: async () => ({ count: 0, error: null }) }),
    };
    await expect(archiveHistoricalOrders(source(), destination, false, true)).rejects.toThrow("counts do not match");
    await expect(archiveHistoricalOrders(source(), destination, true, true)).rejects.toThrow("separately");
  });

  it("rejects a missing order even when the totals match", async () => {
    const destination = {
      from: () => ({
        select: (_columns, options) => options?.head
          ? Promise.resolve({ count: 1, error: null })
          : { eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) },
      }),
    };
    await expect(archiveHistoricalOrders(source(), destination, false, true)).rejects.toThrow("do not match");
  });

  it("includes orders on later pages without copying any data during preview", async () => {
    const orders = Array.from({ length: 501 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      created_at: "2026-12-05T00:00:00Z",
    }));
    const pagedSource = {
      from(table) {
        let cursor = "";
        let head = false;
        const query = {
          select: (_columns, options) => { head = options?.head === true; return query; },
          order: () => query, limit: () => query,
          eq: () => query, gt: (_field, value) => { cursor = value; return query; },
          is: async () => ({ count: 0, error: null }),
          then: (resolve) => resolve(head ? { count: 0, error: null }
            : { data: table === "ticket_orders"
              ? orders.filter((order) => order.id > cursor).slice(0, 500) : [], error: null }),
        };
        return query;
      },
    };
    expect(await archiveHistoricalOrders(pagedSource, null, false)).toEqual({ orders: 501, tickets: 0 });
  });
});
