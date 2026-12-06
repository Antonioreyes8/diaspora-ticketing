import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getSupabaseAdmin: vi.fn(), getStripe: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock("@/lib/stripe", () => ({ getStripe: mocks.getStripe }));

import { bindTicketCheckoutSession } from "@/lib/bind-ticket-checkout-session";

const attemptId = "00000000-0000-4000-8000-000000000001";
const sessionId = "cs_test_checkout";
const session = {
  id: sessionId,
  livemode: false,
  mode: "payment",
  metadata: { ticket_checkout_attempt_id: attemptId },
  client_reference_id: attemptId,
};

describe("test-mode checkout session binding", () => {
  const retrieve = vi.fn();
  let boundSession: string | null;
  let attemptExists: boolean;
  let updateError: Error | null;
  let readError: Error | null;
  let loseUpdateResponse: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    boundSession = null;
    attemptExists = true;
    updateError = null;
    readError = null;
    loseUpdateResponse = false;
    retrieve.mockResolvedValue(session);
    mocks.getStripe.mockReturnValue({ checkout: { sessions: { retrieve } } });
    mocks.getSupabaseAdmin.mockReturnValue({
      from: () => ({
        update: (values: { stripe_checkout_session_id: string }) => ({
          eq: () => ({ is: () => ({ select: () => ({
            maybeSingle: async () => {
              if (updateError) return { data: null, error: updateError };
              if (!attemptExists || boundSession !== null) return { data: null, error: null };
              boundSession = values.stripe_checkout_session_id;
              if (loseUpdateResponse) return { data: null, error: new Error("response lost") };
              return { data: { id: attemptId }, error: null };
            },
          }) }) }),
        }),
        select: () => ({ eq: () => ({
          maybeSingle: async () => ({
            data: attemptExists ? { id: attemptId, stripe_checkout_session_id: boundSession } : null,
            error: readError,
          }),
        }) }),
      }),
    });
  });

  it("binds once and accepts a retry of the same session", async () => {
    await bindTicketCheckoutSession(attemptId, sessionId);
    await bindTicketCheckoutSession(attemptId, sessionId);
    expect(boundSession).toBe(sessionId);
  });

  it("never replaces a different bound session", async () => {
    boundSession = "cs_test_other";
    await expect(bindTicketCheckoutSession(attemptId, sessionId)).rejects.toThrow("bound to another session");
    expect(boundSession).toBe("cs_test_other");
  });

  it("recovers when the binding succeeded but its response was lost", async () => {
    loseUpdateResponse = true;
    await expect(bindTicketCheckoutSession(attemptId, sessionId)).rejects.toThrow("Could not bind");
    loseUpdateResponse = false;
    await expect(bindTicketCheckoutSession(attemptId, sessionId)).resolves.toBeUndefined();
    expect(boundSession).toBe(sessionId);
  });

  it("rejects a missing attempt", async () => {
    attemptExists = false;
    await expect(bindTicketCheckoutSession(attemptId, sessionId)).rejects.toThrow("missing or bound");
  });

  it.each([
    ["live", { livemode: true }],
    ["wrong session", { id: "cs_test_other" }],
    ["wrong mode", { mode: "subscription" }],
    ["wrong metadata", { metadata: { ticket_checkout_attempt_id: "other" } }],
    ["wrong reference", { client_reference_id: "other" }],
  ])("rejects a %s Stripe session before binding", async (_label, change) => {
    retrieve.mockResolvedValue({ ...session, ...change });
    await expect(bindTicketCheckoutSession(attemptId, sessionId)).rejects.toThrow("does not identify");
    expect(boundSession).toBeNull();
    expect(mocks.getSupabaseAdmin).not.toHaveBeenCalled();
  });

  it("surfaces database errors instead of claiming a binding", async () => {
    updateError = new Error("update failed");
    await expect(bindTicketCheckoutSession(attemptId, sessionId)).rejects.toThrow("Could not bind");
    updateError = null;
    boundSession = sessionId;
    readError = new Error("read failed");
    await expect(bindTicketCheckoutSession(attemptId, sessionId)).rejects.toThrow("Could not load");
  });

  it("rejects invalid identifiers before contacting Stripe", async () => {
    await expect(bindTicketCheckoutSession(attemptId, "cs_live_other")).rejects.toThrow("Invalid checkout");
    expect(retrieve).not.toHaveBeenCalled();
  });
});
