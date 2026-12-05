import "server-only";
import type Stripe from "stripe";
import { uuidPattern } from "@/lib/admin-api";
import { bindTicketCheckoutSession } from "@/lib/bind-ticket-checkout-session";
import { loadCheckoutItems, type CheckoutItem } from "@/lib/checkout-attempt-items";
import { getCurrentEvent, isEventUpcoming } from "@/lib/events";
import { getStripe } from "@/lib/stripe";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

type RequestItem = CheckoutItem & { title: string; image: string | null };
type CheckoutRequest = {
  version: 1;
  expires_at: number;
  success_url: string;
  cancel_url: string;
  items: RequestItem[];
};

export class CheckoutExpiredError extends Error {
  constructor() {
    super("The checkout session expired.");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCheckoutRequest(value: unknown): value is CheckoutRequest {
  if (!isObject(value) || value.version !== 1 || typeof value.expires_at !== "number"
    || !Number.isSafeInteger(value.expires_at) || value.expires_at <= 0
    || typeof value.success_url !== "string" || typeof value.cancel_url !== "string"
    || !Array.isArray(value.items) || value.items.length < 1 || value.items.length > 5) return false;
  return value.items.every((item: unknown) => isObject(item)
    && typeof item.event_id === "number" && Number.isSafeInteger(item.event_id) && item.event_id > 0
    && typeof item.quantity === "number" && Number.isSafeInteger(item.quantity) && item.quantity > 0
    && typeof item.unit_price_usd_cents === "number" && Number.isSafeInteger(item.unit_price_usd_cents)
    && item.unit_price_usd_cents > 0 && typeof item.title === "string" && item.title.trim().length > 0
    && (item.image === null || (typeof item.image === "string" && item.image.startsWith("https://"))));
}

function buildStripeParams(attemptId: string, request: CheckoutRequest): Stripe.Checkout.SessionCreateParams {
  return {
    mode: "payment",
    expires_at: request.expires_at,
    client_reference_id: attemptId,
    metadata: { ticket_checkout_attempt_id: attemptId },
    allow_promotion_codes: true,
    automatic_tax: { enabled: false },
    adaptive_pricing: { enabled: false },
    managed_payments: { enabled: false },
    customer_creation: "always",
    custom_fields: [
      { key: "first_name", label: { type: "custom", custom: "First name" }, type: "text", optional: false },
      { key: "last_name", label: { type: "custom", custom: "Last name" }, type: "text", optional: false },
    ],
    line_items: request.items.map((item) => ({
      price_data: {
        currency: "usd",
        unit_amount: item.unit_price_usd_cents,
        product_data: {
          name: `${item.title} ticket`,
          metadata: { ticket_event_id: String(item.event_id) },
          ...(item.image ? { images: [item.image] } : {}),
        },
      },
      quantity: item.quantity,
    })),
    success_url: request.success_url,
    cancel_url: request.cancel_url,
  };
}

export async function createTestTicketCheckout(attemptId: string) {
  if (!uuidPattern.test(attemptId)) throw new Error("Invalid checkout attempt ID.");
  attemptId = attemptId.toLowerCase();
  const stripe = getStripe();
  const db = getSupabaseAdmin();
  const { data: attempt, error: attemptError } = await db.from("checkout_attempts")
    .select("id, stripe_checkout_session_id").eq("id", attemptId).maybeSingle();
  if (attemptError) throw new Error("Could not load checkout attempt.", { cause: attemptError });
  if (!attempt) throw new Error("Checkout attempt not found.");
  const { items } = await loadCheckoutItems(db, attemptId);
  const events = await Promise.all([...items.keys()].map((id) => getCurrentEvent(id)));
  if (events.some((event) => !isEventUpcoming(event))) {
    throw new Error("One or more events are no longer available for checkout.");
  }

  const loadRequest = async () => {
    const { data, error } = await db.from("test_checkout_requests")
      .select("request").eq("checkout_attempt_id", attemptId).maybeSingle();
    if (error) throw new Error("Could not load the checkout request.", { cause: error });
    return data?.request as unknown;
  };
  let stored = await loadRequest();
  if (stored === undefined || stored === null) {
    if (attempt.stripe_checkout_session_id) throw new Error("Bound checkout has no stored request.");
    const site = process.env.TICKETING_SITE_URL;
    if (!site) throw new Error("Missing TICKETING_SITE_URL");
    const base = new URL(site);
    if (base.username || base.password || base.pathname !== "/" || base.search || base.hash
      || (base.protocol !== "https:" && !(base.protocol === "http:" && base.hostname === "localhost"))) {
      throw new Error("Invalid TICKETING_SITE_URL.");
    }
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = Math.min(now + 23 * 60 * 60, ...events.map((event) => Math.floor(Date.parse(event.event_date) / 1000)));
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now + 31 * 60) {
      throw new Error("One or more events start too soon to create a checkout.");
    }
    const request: CheckoutRequest = {
      version: 1,
      expires_at: expiresAt,
      success_url: `${base.origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base.origin}/?checkout=cancelled`,
      items: events.map((event) => {
        const item = items.get(event.id);
        if (!item) throw new Error("Event does not match checkout items.");
        return { ...item, title: event.title, image: event.img?.startsWith("https://") ? event.img : null };
      }),
    };
    const { error } = await db.from("test_checkout_requests")
      .insert({ checkout_attempt_id: attemptId, request });
    if (error && error.code !== "23505") throw new Error("Could not save the checkout request.", { cause: error });
    stored = error ? await loadRequest() : request;
  }
  if (!isCheckoutRequest(stored) || stored.items.length !== items.size
    || stored.items.some((item) => {
      const original = items.get(item.event_id);
      return !original || item.quantity !== original.quantity
        || item.unit_price_usd_cents !== original.unit_price_usd_cents;
    }) || new Set(stored.items.map((item) => item.event_id)).size !== items.size) {
    throw new Error("Invalid stored checkout request.");
  }

  let sessionId = attempt.stripe_checkout_session_id;
  if (!sessionId) {
    if (stored.expires_at <= Math.floor(Date.now() / 1000) + 31 * 60) {
      throw new Error("Checkout creation needs manual reconciliation; the request is too old to retry.");
    }
    const session = await stripe.checkout.sessions.create(buildStripeParams(attemptId, stored), {
      idempotencyKey: `ticket-checkout-${attemptId}`,
    });
    if (!/^cs_test_[A-Za-z0-9_]+$/.test(session.id) || session.livemode !== false) {
      throw new Error("Stripe returned an invalid test checkout session.");
    }
    sessionId = session.id;
  }

  await bindTicketCheckoutSession(attemptId, sessionId);
  const current = await stripe.checkout.sessions.retrieve(sessionId);
  if (current.id !== sessionId || current.livemode !== false || current.mode !== "payment"
    || current.metadata?.ticket_checkout_attempt_id !== attemptId || current.client_reference_id !== attemptId) {
    throw new Error("The bound test checkout session does not match.");
  }
  if (current.status === "expired") throw new CheckoutExpiredError();
  if (current.status !== "open" || !current.url) {
    throw new Error("The bound test checkout session is not open.");
  }
  return { sessionId, checkoutUrl: current.url };
}
