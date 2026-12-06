import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  getSupabaseAdmin: vi.fn(),
  getStripe: vi.fn(),
  getCurrentEvent: vi.fn(),
  isEventUpcoming: vi.fn(),
  bind: vi.fn(),
}));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock("@/lib/stripe", () => ({ getStripe: mocks.getStripe }));
vi.mock("@/lib/events", () => ({
  getCurrentEvent: mocks.getCurrentEvent,
  isEventUpcoming: mocks.isEventUpcoming,
}));
vi.mock("@/lib/bind-ticket-checkout-session", () => ({ bindTicketCheckoutSession: mocks.bind }));

import { createTestTicketCheckout } from "@/lib/create-test-ticket-checkout";

const attemptId = "00000000-0000-4000-8000-000000000abc";
const sessionId = "cs_test_checkout";
const now = 1800000000000;
const items = [
  { event_id: 3, quantity: 2, unit_price_usd_cents: 2500 },
  { event_id: 4, quantity: 1, unit_price_usd_cents: 3000 },
];
const session = {
  id: sessionId, livemode: false, mode: "payment", status: "open",
  metadata: { ticket_checkout_attempt_id: attemptId }, client_reference_id: attemptId,
  url: "https://checkout.stripe.com/test",
};

describe("test checkout session creation", () => {
  const create = vi.fn();
  const retrieve = vi.fn();
  let saved: unknown;
  let bound: string | null;
  let insertError: { code: string } | null;
  let loseInsertResponse: boolean;
  let raceInsert: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.stubEnv("TICKETING_SITE_URL", "https://ticketing.example.invalid");
    saved = null;
    bound = null;
    insertError = null;
    loseInsertResponse = false;
    raceInsert = false;
    mocks.getStripe.mockReturnValue({ checkout: { sessions: { create, retrieve } } });
    create.mockResolvedValue(session);
    retrieve.mockResolvedValue(session);
    mocks.bind.mockImplementation(async (_attempt: string, id: string) => { bound = id; });
    mocks.getCurrentEvent.mockImplementation(async (id: number) => ({
      id, title: `Event ${id}`, slug: `event-${id}`, img: null,
      event_date: "2028-01-01T00:00:00Z", location: null,
    }));
    mocks.isEventUpcoming.mockReturnValue(true);
    mocks.getSupabaseAdmin.mockReturnValue({
      from: (table: string) => ({
        select: () => ({ eq: () => table === "checkout_attempt_items"
          ? { order: () => ({ limit: async () => ({ data: items, error: null }) }) }
          : { maybeSingle: async () => ({
            data: { id: attemptId, stripe_checkout_session_id: bound, stripe_request: saved },
            error: null,
          }) } }),
      }),
      rpc: async (_name: string, value: { p_request: unknown }) => {
        if (insertError) return { data: null, error: insertError };
        if (saved === null) {
          saved = structuredClone(value.p_request);
          if (raceInsert && saved && typeof saved === "object" && "items" in saved
            && Array.isArray(saved.items)) {
            saved.items[0].title = "Concurrent event";
          }
        }
        if (loseInsertResponse) return { data: null, error: { code: "network_error" } };
        return { data: saved, error: null };
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("persists trusted items and binds before returning the test checkout URL", async () => {
    await expect(createTestTicketCheckout(attemptId)).resolves.toEqual({
      sessionId, checkoutUrl: session.url,
    });

    expect(saved).toMatchObject({
      version: 1, expires_at: now / 1000 + 23 * 60 * 60,
      items: [{ ...items[0], title: "Event 3" }, { ...items[1], title: "Event 4" }],
    });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      client_reference_id: attemptId,
      metadata: { ticket_checkout_attempt_id: attemptId },
      success_url: "https://ticketing.example.invalid/ticketing/checkout/success?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://ticketing.example.invalid/ticketing?checkout=cancelled",
      line_items: [
        expect.objectContaining({ price_data: expect.objectContaining({
          unit_amount: 2500, product_data: expect.objectContaining({ metadata: { ticket_event_id: "3" } }),
        }), quantity: 2 }),
        expect.objectContaining({ price_data: expect.objectContaining({
          unit_amount: 3000, product_data: expect.objectContaining({ metadata: { ticket_event_id: "4" } }),
        }), quantity: 1 }),
      ],
    }), { idempotencyKey: `ticket-checkout-${attemptId}` });
    expect(mocks.bind).toHaveBeenCalledWith(attemptId, sessionId);
    expect(mocks.bind.mock.invocationCallOrder[0]).toBeLessThan(retrieve.mock.invocationCallOrder[0]);
  });

  it("creates and binds a live checkout only in live mode", async () => {
    vi.stubEnv("TICKETING_PAYMENT_MODE", "live");
    const liveSession = { ...session, id: "cs_live_checkout", livemode: true };
    create.mockResolvedValue(liveSession);
    retrieve.mockResolvedValue(liveSession);
    await expect(createTestTicketCheckout(attemptId)).resolves.toMatchObject({ sessionId: liveSession.id });
    expect(mocks.bind).toHaveBeenCalledWith(attemptId, liveSession.id);
  });

  it("uses the public ticketing path for Stripe return URLs", async () => {
    vi.stubEnv("TICKETING_SITE_URL", "https://example.invalid/ticketing");
    await createTestTicketCheckout(attemptId);
    expect(create.mock.calls[0][0]).toMatchObject({
      success_url: "https://example.invalid/ticketing/checkout/success?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://example.invalid/ticketing?checkout=cancelled",
    });
  });

  it("rejects a site URL with an unrelated path", async () => {
    vi.stubEnv("TICKETING_SITE_URL", "https://example.invalid/other");
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("Invalid TICKETING_SITE_URL");
    expect(create).not.toHaveBeenCalled();
  });

  it("reuses identical parameters after an ambiguous Stripe response", async () => {
    create.mockRejectedValueOnce(new Error("response lost"));
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("response lost");
    mocks.getCurrentEvent.mockImplementation(async (id: number) => ({
      id, title: "Changed title", slug: "changed", img: null,
      event_date: "2028-01-01T00:00:00Z", location: null,
    }));
    await expect(createTestTicketCheckout(attemptId.toUpperCase())).resolves.toMatchObject({ sessionId });
    expect(create.mock.calls[0]).toEqual(create.mock.calls[1]);
  });

  it("recovers a stored request after its database response was lost", async () => {
    loseInsertResponse = true;
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("Could not save");
    expect(create).not.toHaveBeenCalled();
    loseInsertResponse = false;
    await expect(createTestTicketCheckout(attemptId)).resolves.toMatchObject({ sessionId });
  });

  it("loads the winning request after a concurrent insert", async () => {
    raceInsert = true;
    await expect(createTestTicketCheckout(attemptId)).resolves.toMatchObject({ sessionId });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].line_items[0].price_data.product_data.name).toBe("Concurrent event ticket");
  });

  it("does not recreate a session after a lost binding response", async () => {
    mocks.bind.mockImplementationOnce(async () => {
      bound = sessionId;
      throw new Error("binding response lost");
    });
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("binding response lost");
    await expect(createTestTicketCheckout(attemptId)).resolves.toMatchObject({ sessionId });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("fails closed instead of retrying an old unbound request", async () => {
    create.mockRejectedValueOnce(new Error("response lost"));
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("response lost");
    vi.spyOn(Date, "now").mockReturnValue(now + 23 * 60 * 60 * 1000);
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("manual reconciliation");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("does not call Stripe if persistence fails", async () => {
    insertError = { code: "database_unavailable" };
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("Could not save");
    expect(create).not.toHaveBeenCalled();
  });

  it("does not return a URL if binding fails or the session is no longer open", async () => {
    mocks.bind.mockRejectedValueOnce(new Error("bind failed"));
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("bind failed");
    expect(retrieve).not.toHaveBeenCalled();
    retrieve.mockResolvedValueOnce({ ...session, status: "complete", url: null });
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("not open");
  });

  it("distinguishes a verified expired session from other checkout errors", async () => {
    retrieve.mockResolvedValueOnce({ ...session, status: "expired", url: null });
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("checkout session expired");
  });

  it("does not create sessions for unavailable events", async () => {
    mocks.isEventUpcoming.mockReturnValue(false);
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("no longer available");
    expect(create).not.toHaveBeenCalled();
    expect(saved).toBeNull();
  });

  it("expires checkout no later than the earliest event and refuses events starting too soon", async () => {
    mocks.getCurrentEvent.mockImplementation(async (id: number) => ({
      id, title: `Event ${id}`, slug: null, img: null,
      event_date: new Date(now + (id === 3 ? 2 : 3) * 60 * 60 * 1000).toISOString(), location: null,
    }));
    await createTestTicketCheckout(attemptId);
    expect(create.mock.calls[0][0].expires_at).toBe(now / 1000 + 2 * 60 * 60);
    saved = null;
    bound = null;
    mocks.getCurrentEvent.mockImplementation(async (id: number) => ({
      id, title: `Event ${id}`, slug: null, img: null,
      event_date: new Date(now + 30 * 60 * 1000).toISOString(), location: null,
    }));
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("start too soon");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed or mismatched stored requests", async () => {
    saved = { version: 2 };
    await expect(createTestTicketCheckout(attemptId)).rejects.toThrow("Invalid stored");
    expect(create).not.toHaveBeenCalled();
  });
});
