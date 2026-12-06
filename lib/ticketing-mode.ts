import "server-only";

export function ticketingMode(): "test" | "live" {
  const mode = process.env.TICKETING_PAYMENT_MODE ?? "test";
  if (mode !== "test" && mode !== "live") throw new Error("Invalid TICKETING_PAYMENT_MODE.");
  return mode;
}

export function isTicketCheckoutSessionId(sessionId: string): boolean {
  return new RegExp(`^cs_${ticketingMode()}_[A-Za-z0-9_]+$`).test(sessionId);
}

export function ticketFulfillmentEnabled(): boolean {
  return ticketingMode() === "live"
    ? process.env.LIVE_TICKET_FULFILLMENT_ENABLED === "true"
    : process.env.TEST_TICKET_FULFILLMENT_ENABLED === "true";
}

export function ticketCheckoutEnabled(): boolean {
  return ticketFulfillmentEnabled() && (ticketingMode() === "live"
    ? process.env.LIVE_TICKET_CHECKOUT_ENABLED === "true"
    : process.env.TEST_TICKET_CHECKOUT_ENABLED === "true");
}
