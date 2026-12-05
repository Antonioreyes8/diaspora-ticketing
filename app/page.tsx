import { Suspense } from "react";
import { getUpcomingEvents } from "@/lib/events";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

export default function Home() {
  return (
    <main>
      <h1>Upcoming events</h1>
      <Suspense fallback={<p>Loading events...</p>}>
        <EventList />
      </Suspense>
    </main>
  );
}

async function EventList() {
  const events = await getUpcomingEvents();
  if (events.length === 0) return <p>No upcoming events yet.</p>;

  const { data: sales, error } = await getSupabaseAdmin()
    .from("event_sales")
    .select("event_id, price_usd_cents")
    .in("event_id", events.map((event) => event.id));

  if (error) {
    console.error("Could not load ticket prices:", error);
    throw new Error("Could not load ticket prices");
  }

  return (
    <ul>
      {events.map((event) => {
        const sale = sales.find((item) => item.event_id === event.id);
        const price = sale
          ? new Intl.NumberFormat("en-US", {
              style: "currency",
              currency: "USD",
            }).format(sale.price_usd_cents / 100)
          : "Tickets not configured";

        return <li key={event.id}>{event.title} — {price}</li>;
      })}
    </ul>
  );
}