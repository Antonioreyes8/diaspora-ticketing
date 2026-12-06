import "server-only";
import { getUpcomingEvents } from "@/lib/events";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import type { ShopEvent } from "@/app/ticket-shop";

export async function getShopEvents(): Promise<ShopEvent[]> {
  const events = await getUpcomingEvents();
  if (events.length === 0) return [];

  const db = getSupabaseAdmin();
  const { data: sales, error } = await db.from("event_sales")
    .select("event_id, price_usd_cents, capacity")
    .in("event_id", events.map((event) => event.id));
  if (error) throw new Error("Could not load ticket sales configuration.", { cause: error });
  if (!Array.isArray(sales) || !sales.every((sale) =>
    typeof sale.event_id === "number" && Number.isSafeInteger(sale.event_id) && sale.event_id > 0
    && typeof sale.price_usd_cents === "number" && Number.isSafeInteger(sale.price_usd_cents) && sale.price_usd_cents > 0
    && (sale.capacity === null || (typeof sale.capacity === "number"
      && Number.isSafeInteger(sale.capacity) && sale.capacity >= 0)))) {
    throw new Error("Invalid ticket sales configuration.");
  }

  return Promise.all(events.map(async (event) => {
    const sale = sales.find((item) => item.event_id === event.id);
    let remaining: number | null = null;
    if (sale && sale.capacity !== null) {
      const { count, error: countError } = await db.from("tickets")
        .select("id", { count: "exact", head: true })
        .eq("project_id", event.id)
        .in("status", ["paid", "issued", "checked_in"]);
      if (countError || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
        throw new Error("Could not load ticket availability.", { cause: countError });
      }
      remaining = Math.max(0, sale.capacity - count);
    }
    return {
      id: event.id, title: event.title, date: event.event_date,
      location: event.location,
      image: event.img ? new URL(event.img, process.env.MAIN_SITE_URL).toString() : null,
      description: event.description ?? null,
      price: sale?.price_usd_cents ?? null,
      remaining,
    };
  }));
}
