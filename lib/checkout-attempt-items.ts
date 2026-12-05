import "server-only";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

export type CheckoutItem = {
  event_id: number;
  quantity: number;
  unit_price_usd_cents: number;
};

function isCheckoutItem(value: unknown): value is CheckoutItem {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item.event_id === "number" && Number.isSafeInteger(item.event_id) && item.event_id > 0
    && typeof item.quantity === "number" && Number.isSafeInteger(item.quantity) && item.quantity > 0
    && typeof item.unit_price_usd_cents === "number"
    && Number.isSafeInteger(item.unit_price_usd_cents) && item.unit_price_usd_cents > 0;
}

export async function loadCheckoutItems(db: ReturnType<typeof getSupabaseAdmin>, attemptId: string) {
  const { data: rows, error } = await db.from("checkout_attempt_items")
    .select("event_id, quantity, unit_price_usd_cents")
    .eq("checkout_attempt_id", attemptId).order("event_id", { ascending: true }).limit(6);
  if (error) throw new Error("Could not load checkout items.", { cause: error });
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 5 || !rows.every(isCheckoutItem)) {
    throw new Error("Invalid checkout items.");
  }
  const items = new Map<number, CheckoutItem>();
  let subtotal = 0;
  for (const item of rows) {
    const itemTotal = item.quantity * item.unit_price_usd_cents;
    if (items.has(item.event_id) || !Number.isSafeInteger(itemTotal)
      || !Number.isSafeInteger(subtotal + itemTotal)) {
      throw new Error("Invalid checkout items.");
    }
    items.set(item.event_id, item);
    subtotal += itemTotal;
  }
  return { items, subtotal };
}
