import { Suspense } from "react";
import { getUpcomingEvents } from "@/lib/events";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import TicketShop, { type ShopEvent } from "./ticket-shop";

export default function Home() {
  return (
    <main>
      <Suspense fallback={<p className="loading">Loading events...</p>}>
        <EventList />
      </Suspense>
    </main>
  );
}

async function EventList() {
  const events = await getUpcomingEvents();
  const checkoutEnabled = process.env.TEST_TICKET_CHECKOUT_ENABLED === "true"
    && process.env.TEST_TICKET_FULFILLMENT_ENABLED === "true";
  const mainSiteUrl = process.env.NODE_ENV === "development" ? process.env.MAIN_SITE_URL : undefined;
  if (events.length === 0) return <TicketShop events={[]} checkoutEnabled={checkoutEnabled} mainSiteUrl={mainSiteUrl} />;

  const { data: sales, error } = await getSupabaseAdmin()
    .from("event_sales")
    .select("event_id, price_usd_cents, max_tickets_per_order")
    .in("event_id", events.map((event) => event.id));

  if (error) {
    console.error("Could not load ticket prices:", error);
    throw new Error("Could not load ticket prices");
  }

  if (!Array.isArray(sales) || !sales.every((sale) =>
    typeof sale.event_id === "number" && Number.isSafeInteger(sale.event_id) && sale.event_id > 0
    && typeof sale.price_usd_cents === "number" && Number.isSafeInteger(sale.price_usd_cents) && sale.price_usd_cents > 0
    && typeof sale.max_tickets_per_order === "number" && Number.isSafeInteger(sale.max_tickets_per_order)
    && sale.max_tickets_per_order > 0)) {
    throw new Error("Invalid ticket sales configuration");
  }
  const shopEvents: ShopEvent[] = events.map((event) => {
    const sale = sales.find((item) => item.event_id === event.id);
    const image = event.img ? new URL(event.img, process.env.MAIN_SITE_URL).toString() : null;
    return {
      id: event.id, title: event.title, date: event.event_date,
      location: event.location, image, description: event.description ?? null,
      price: sale?.price_usd_cents ?? null,
      limit: sale?.max_tickets_per_order ?? null,
    };
  });
  return <TicketShop events={shopEvents} checkoutEnabled={checkoutEnabled} mainSiteUrl={mainSiteUrl} />;
}