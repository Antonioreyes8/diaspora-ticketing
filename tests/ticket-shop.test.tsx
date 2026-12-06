import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import TicketShop, { restoreCart } from "@/app/ticket-shop";
import { matchesCompletedCheckout } from "@/app/checkout/success/clear-completed-checkout";

describe("ticketing storefront", () => {
  it("links back to the configured main site", () => {
    const html = renderToStaticMarkup(<TicketShop events={[]} mainSiteUrl="http://127.0.0.1:48711" />);
    expect(html).toContain('href="http://127.0.0.1:48711"');
  });

  it("displays ticket pricing while keeping unfinished checkout disabled", () => {
    const html = renderToStaticMarkup(<TicketShop events={[
      { id: 1, title: "Test event", date: "2027-01-01T12:00:00Z", location: "Venue", image: null, price: 2500, limit: 5 },
      { id: 2, title: "Unconfigured event", date: "2027-01-01T12:00:00Z", location: null, image: null, price: null, limit: null },
    ]} />);
    expect(html).toContain("Test event");
    expect(html).toContain("$25.00");
    expect(html).toContain("Tickets not configured");
    expect(html).toContain('disabled="">Checkout coming soon');
  });

  it("shows event flyer and description with the original cart controls", () => {
    const html = renderToStaticMarkup(<TicketShop events={[
      { id: 1, title: "Test event", date: "2027-01-01T12:00:00Z", location: "Venue",
        image: "https://example.invalid/flyer.png", description: "An upcoming event.", price: 2500, limit: 5 },
    ]} />);
    expect(html).toContain('alt="Test event event flyer"');
    expect(html).toContain("An upcoming event.");
    expect(html).toContain("Add to cart");
    expect(html).toContain("Subtotal");
  });

  it("only clears checkout retry state for the matching completed session", () => {
    const saved = JSON.stringify({ requestId: "request", sessionId: "cs_test_completed" });
    expect(matchesCompletedCheckout(saved, "cs_test_completed")).toBe(true);
    expect(matchesCompletedCheckout(saved, "cs_test_other")).toBe(false);
    expect(matchesCompletedCheckout(saved, null)).toBe(false);
    expect(matchesCompletedCheckout("bad json", "cs_test_completed")).toBe(false);
  });

  it("restores only a valid cart whose events and limits are still available", () => {
    const events = [{ id: 1, title: "Test", date: "2027-01-01", location: null, image: null, price: 2500, limit: 3 }];
    expect(restoreCart(JSON.stringify({ items: [{ event_id: 1, quantity: 2 }] }), events)).toEqual({ 1: 2 });
    expect(restoreCart(JSON.stringify({ items: [{ event_id: 1, quantity: 4 }] }), events)).toEqual({});
    expect(restoreCart(JSON.stringify({ items: [{ event_id: 2, quantity: 1 }] }), events)).toEqual({});
    expect(restoreCart("bad json", events)).toEqual({});
  });
});
