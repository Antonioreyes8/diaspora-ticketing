import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { getStripe } from "@/lib/stripe";
import { isTicketCheckoutSessionId, ticketCheckoutEnabled, ticketFulfillmentEnabled, ticketingMode } from "@/lib/ticketing-mode";

afterEach(() => vi.unstubAllEnvs());

describe("ticket payment mode", () => {
  it("defaults to test and rejects live keys and session IDs", () => {
    vi.stubEnv("TICKETING_PAYMENT_MODE", "");
    expect(() => ticketingMode()).toThrow("Invalid TICKETING_PAYMENT_MODE");
    vi.stubEnv("TICKETING_PAYMENT_MODE", "test");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_example");
    expect(() => getStripe()).toThrow("Stripe test secret key");
    expect(isTicketCheckoutSessionId("cs_live_example")).toBe(false);
    expect(isTicketCheckoutSessionId("cs_test_example")).toBe(true);
  });

  it("requires live credentials and both live flags for checkout", () => {
    vi.stubEnv("TICKETING_PAYMENT_MODE", "live");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_example");
    vi.stubEnv("TEST_TICKET_FULFILLMENT_ENABLED", "true");
    vi.stubEnv("TEST_TICKET_CHECKOUT_ENABLED", "true");
    expect(() => getStripe()).toThrow("Stripe live secret key");
    expect(ticketCheckoutEnabled()).toBe(false);
    vi.stubEnv("LIVE_TICKET_FULFILLMENT_ENABLED", "true");
    expect(ticketFulfillmentEnabled()).toBe(true);
    expect(ticketCheckoutEnabled()).toBe(false);
    vi.stubEnv("LIVE_TICKET_CHECKOUT_ENABLED", "true");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_example");
    expect(ticketCheckoutEnabled()).toBe(true);
    expect(getStripe()).toBeDefined();
    expect(isTicketCheckoutSessionId("cs_live_example")).toBe(true);
    expect(isTicketCheckoutSessionId("cs_test_example")).toBe(false);
  });
});
