import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ connection: vi.fn() }));
const mocks = vi.hoisted(() => ({ events: vi.fn(), from: vi.fn() }));
vi.mock("@/lib/events", () => ({ getUpcomingEvents: mocks.events }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: () => ({ from: mocks.from }) }));
import { getShopEvents } from "@/lib/shop-events";
import { GET } from "@/app/api/availability/route";

const event = (id: number) => ({
  id, title: `Event ${id}`, event_date: "2027-01-01T12:00:00Z", location: null, img: null,
});

describe("storefront ticket availability", () => {
  const countQuery = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.events.mockResolvedValue([event(1), event(2), event(3)]);
    mocks.from.mockImplementation((table: string) => {
      if (table === "event_sales") return { select: () => ({ in: async () => ({
        data: [
          { event_id: 1, price_usd_cents: 2500, capacity: 5 },
          { event_id: 2, price_usd_cents: 2500, capacity: null },
          { event_id: 3, price_usd_cents: 2500, capacity: 2 },
        ], error: null,
      }) }) };
      return { select: () => ({ eq: (_column: string, id: number) => ({ in: countQuery.bind(null, id) }) }) };
    });
    countQuery.mockImplementation(async (id: number) => ({ count: id === 1 ? 3 : 2, error: null }));
  });

  it("uses issued ticket counts, including sold-out and unlimited events", async () => {
    const events = await getShopEvents();
    expect(events.map(({ id, remaining }) => ({ id, remaining }))).toEqual([
      { id: 1, remaining: 2 }, { id: 2, remaining: null }, { id: 3, remaining: 0 },
    ]);
    expect(countQuery).toHaveBeenCalledWith(1, "status", ["paid", "issued", "checked_in"]);
    expect(countQuery).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the database cannot count tickets", async () => {
    countQuery.mockResolvedValue({ count: null, error: new Error("database unavailable") });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Could not refresh ticket availability." });
    log.mockRestore();
  });

  it("returns uncached availability without buyer details", async () => {
    const response = await GET();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ events: [
      { id: 1, remaining: 2 }, { id: 2, remaining: null }, { id: 3, remaining: 0 },
    ] });
  });
});
