import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import TicketShop, { restoreCart, reusableRequestId } from "@/app/ticket-shop";
import { matchesCompletedCheckout } from "@/app/checkout/success/clear-completed-checkout";

describe("ticketing storefront", () => {
  it("links back to the configured main site", () => {
    const html = renderToStaticMarkup(<TicketShop events={[]} mainSiteUrl="http://127.0.0.1:48711" />);
    expect(html).toContain('href="http://127.0.0.1:48711"');
  });

  it("displays ticket pricing while keeping unfinished checkout disabled", () => {
    const html = renderToStaticMarkup(<TicketShop events={[
      { id: 1, title: "Test event", date: "2027-01-01T12:00:00Z", location: "Venue", image: null, price: 2500, remaining: 5 },
      { id: 2, title: "Unconfigured event", date: "2027-01-01T12:00:00Z", location: null, image: null, price: null, remaining: null },
    ]} />);
    expect(html).toContain("Test event");
    expect(html).toContain("$25.00");
    expect(html).toContain("Tickets not configured");
    expect(html).toContain('disabled="">Checkout coming soon');
  });

  it("shows event flyer and description with the original cart controls", () => {
    const html = renderToStaticMarkup(<TicketShop events={[
      { id: 1, title: "Test event", date: "2027-01-01T12:00:00Z", location: "Venue",
        image: "https://example.invalid/flyer.png", description: "An upcoming event.", price: 2500, remaining: 5 },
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
    expect(matchesCompletedCheckout(JSON.stringify({ sessionId: "cs_live_completed" }), "cs_live_completed")).toBe(true);
  });

  it("labels enabled live checkout without test-mode messaging", () => {
    const html = renderToStaticMarkup(<TicketShop events={[]} checkoutEnabled mode="live" />);
    expect(html).toContain(">Checkout</button>");
    expect(html).not.toContain("Test mode only");
  });

  it("keeps a valid cart when availability changes so the buyer can update it", () => {
    const events = [{ id: 1, title: "Test", date: "2027-01-01", location: null, image: null, price: 2500, remaining: 3 }];
    expect(restoreCart(JSON.stringify({ items: [{ event_id: 1, quantity: 2 }] }), events)).toEqual({ 1: 2 });
    expect(restoreCart(JSON.stringify({ items: [{ event_id: 1, quantity: 4 }] }), events)).toEqual({ 1: 4 });
    expect(restoreCart(JSON.stringify({ items: [{ event_id: 2, quantity: 1 }] }), events)).toEqual({});
    expect(restoreCart("bad json", events)).toEqual({});
  });

  it("allows an event with no capacity limit", () => {
    const events = [{ id: 1, title: "Test", date: "2027-01-01", location: null, image: null, price: 2500, remaining: null }];
    expect(restoreCart(JSON.stringify({ items: [{ event_id: 1, quantity: 10 }] }), events)).toEqual({ 1: 10 });
    expect(renderToStaticMarkup(<TicketShop events={events} />)).toContain("Add to cart");
  });

  it("shows a sold-out event with a disabled add-to-cart button", () => {
    const html = renderToStaticMarkup(<TicketShop events={[
      { id: 1, title: "Full event", date: "2027-01-01", location: null, image: null, price: 2500, remaining: 0 },
    ]} checkoutEnabled mode="live" />);
    expect(html).toContain('disabled="" aria-label="Full event sold out"');
    expect(html).toContain(">Sold out</button>");
  });

  it("does not reuse a test checkout request for live payment", () => {
    const items = [{ event_id: 1, quantity: 1 }];
    const requestId = "00000000-0000-4000-8000-000000000001";
    const saved = JSON.stringify({ requestId, items });
    expect(reusableRequestId(saved, items, "test")).toBe(requestId);
    expect(reusableRequestId(saved, items, "live")).toBeNull();
    expect(reusableRequestId(JSON.stringify({ requestId, items, mode: "live" }), items, "live")).toBe(requestId);
  });
});
