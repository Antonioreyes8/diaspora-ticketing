import { Suspense } from "react";
import { getShopEvents } from "@/lib/shop-events";
import { ticketCheckoutEnabled, ticketingMode } from "@/lib/ticketing-mode";
import TicketShop from "./ticket-shop";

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
  const events = await getShopEvents();
  const checkoutEnabled = ticketCheckoutEnabled();
  const mode = ticketingMode();
  const mainSiteUrl = process.env.NODE_ENV === "development" ? process.env.MAIN_SITE_URL : undefined;
  return <TicketShop events={events} checkoutEnabled={checkoutEnabled} mode={mode} mainSiteUrl={mainSiteUrl} />;
}