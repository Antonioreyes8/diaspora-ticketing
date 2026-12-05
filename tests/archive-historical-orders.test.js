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
