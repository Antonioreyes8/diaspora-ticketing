import { uuidPattern } from "@/lib/admin-api";
import { CheckoutExpiredError, createTestTicketCheckout } from "@/lib/create-test-ticket-checkout";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { ticketCheckoutEnabled, ticketingMode } from "@/lib/ticketing-mode";

type CheckoutItem = { event_id: number; quantity: number };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isItem(value: unknown): value is CheckoutItem {
  return isObject(value) && typeof value.event_id === "number" && Number.isSafeInteger(value.event_id)
    && value.event_id > 0 && typeof value.quantity === "number" && Number.isSafeInteger(value.quantity)
    && value.quantity > 0 && value.quantity <= 2147483647;
}

export async function POST(request: Request) {
  if (!ticketCheckoutEnabled()) {
    return Response.json({ error: "Ticket checkout is not available yet." }, { status: 503 });
  }
  const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    return Response.json({ error: "Invalid checkout request." }, { status: 400 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid checkout request." }, { status: 400 });
  }
  if (!isObject(body) || typeof body.requestId !== "string" || !uuidPattern.test(body.requestId)
    || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 5
    || !body.items.every(isItem) || new Set(body.items.map((item) => item.event_id)).size !== body.items.length) {
    return Response.json({ error: "Invalid checkout request." }, { status: 400 });
  }
  const items = body.items.map(({ event_id, quantity }) => ({ event_id, quantity }));
  try {
    const { data: attemptId, error } = await getSupabaseAdmin().rpc("create_ticket_checkout_start", {
      p_request_id: body.requestId.toLowerCase(), p_items: items, p_mode: ticketingMode(),
    });
    if (error?.code === "P0001" && error.message === "Not enough tickets are available") {
      return Response.json({ error: "Not enough tickets are available.", code: "availability_changed" }, {
        status: 409, headers: { "Cache-Control": "no-store" },
      });
    }
    if (error || typeof attemptId !== "string" || !uuidPattern.test(attemptId)) {
      throw new Error("Could not prepare checkout.", { cause: error });
    }
    const result = await createTestTicketCheckout(attemptId);
    const url = new URL(result.checkoutUrl);
    if (url.protocol !== "https:" || url.hostname !== "checkout.stripe.com" || url.username || url.password) {
      throw new Error("Stripe returned an invalid checkout URL.");
    }
    return Response.json({ checkoutUrl: url.toString(), sessionId: result.sessionId }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof CheckoutExpiredError) {
      return Response.json({ error: "The checkout session expired. Start a new checkout.", code: "checkout_expired" }, {
        status: 409, headers: { "Cache-Control": "no-store" },
      });
    }
    console.error("Could not start ticket checkout", error);
    return Response.json({ error: "Checkout could not be started. Please try again." }, { status: 503 });
  }
}
