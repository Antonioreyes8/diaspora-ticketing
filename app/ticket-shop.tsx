"use client";

import Image from "next/image";
import { useEffect, useState, useSyncExternalStore } from "react";
import styles from "./ticket-shop.module.css";

export type ShopEvent = {
  id: number;
  title: string;
  date: string;
  location: string | null;
  image: string | null;
  description?: string | null;
  price: number | null;
  remaining: number | null;
};

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const storageKey = "diaspora-ticket-checkout";

function subscribeToStorage(callback: () => void) {
  window.addEventListener("storage", callback);
  return () => window.removeEventListener("storage", callback);
}

function savedCheckout() {
  try {
    return sessionStorage.getItem(storageKey);
  } catch (error) {
    console.error("Could not read the saved checkout", error);
    return null;
  }
}

export function restoreCart(saved: string | null, events: ShopEvent[]): Record<number, number> {
  if (!saved) return {};
  try {
    const data: unknown = JSON.parse(saved);
    if (typeof data !== "object" || data === null || !("items" in data) || !Array.isArray(data.items)
      || data.items.length > 5) return {};
    const cart: Record<number, number> = {};
    for (const item of data.items) {
      if (typeof item !== "object" || item === null || !("event_id" in item) || !("quantity" in item)
        || typeof item.event_id !== "number" || typeof item.quantity !== "number"
        || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || cart[item.event_id]) return {};
      const event = events.find((candidate) => candidate.id === item.event_id);
      if (!event || event.price === null || item.quantity > 2147483647) return {};
      cart[item.event_id] = item.quantity;
    }
    return cart;
  } catch {
    return {};
  }
}

export function reusableRequestId(saved: string | null, items: { event_id: number; quantity: number }[], mode: "test" | "live"): string | null {
  if (!saved) return null;
  try {
    const previous: unknown = JSON.parse(saved);
    if (typeof previous === "object" && previous !== null && "requestId" in previous
      && typeof previous.requestId === "string" && /^[0-9a-f-]{36}$/i.test(previous.requestId)
      && "items" in previous && JSON.stringify(previous.items) === JSON.stringify(items)
      && ("mode" in previous ? previous.mode === mode : mode === "test")) return previous.requestId;
  } catch {
    return null;
  }
  return null;
}

export default function TicketShop({ events, checkoutEnabled = false, mode = "test", mainSiteUrl = "https://thediasporaproject.org" }: {
  events: ShopEvent[]; checkoutEnabled?: boolean; mode?: "test" | "live"; mainSiteUrl?: string;
}) {
  const [editedCart, setCart] = useState<Record<number, number> | null>(null);
  const saved = useSyncExternalStore(subscribeToStorage, savedCheckout, () => null);
  const cart = editedCart ?? restoreCart(saved, events);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [availability, setAvailability] = useState<Record<number, number | null>>(() =>
    Object.fromEntries(events.filter((event) => event.price !== null)
      .map((event) => [event.id, event.remaining])));
  const [availabilityFailed, setAvailabilityFailed] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const selected = events.filter((event) => (cart[event.id] ?? 0) > 0 && event.price !== null);
  const cartCount = selected.reduce((sum, event) => sum + cart[event.id], 0);
  const total = selected.reduce((sum, event) => sum + (event.price ?? 0) * cart[event.id], 0);
  const unavailable = selected.find((event) => {
    const remaining = availability[event.id];
    return remaining === undefined || (remaining !== null && cart[event.id] > remaining);
  });

  useEffect(() => {
    if (events.length === 0) return;
    let active = true;
    let controller: AbortController | null = null;
    async function refresh() {
      if (controller) return;
      controller = new AbortController();
      const current = controller;
      const timeout = window.setTimeout(() => current.abort(), 10000);
      try {
        const response = await fetch("/ticketing/api/availability", { cache: "no-store", signal: current.signal });
        if (!response.ok) throw new Error("Availability request failed");
        const data: unknown = await response.json();
        if (typeof data !== "object" || data === null || !("events" in data) || !Array.isArray(data.events)) {
          throw new Error("Invalid availability response");
        }
        const next: Record<number, number | null> = {};
        for (const event of data.events as unknown[]) {
          if (typeof event !== "object" || event === null || !("id" in event) || !("remaining" in event)
            || typeof event.id !== "number"
            || !Number.isSafeInteger(event.id) || event.id < 1 || event.id in next
            || (event.remaining !== null && (typeof event.remaining !== "number"
              || !Number.isSafeInteger(event.remaining) || event.remaining < 0))) {
            throw new Error("Invalid availability response");
          }
          next[event.id] = event.remaining;
        }
        if (active) {
          setAvailability(next);
          setAvailabilityFailed(false);
        }
      } catch (error) {
        if (active) {
          console.error("Could not refresh ticket availability", error);
          setAvailabilityFailed(true);
        }
      } finally {
        window.clearTimeout(timeout);
        controller = null;
      }
    }
    void refresh();
    const interval = window.setInterval(() => void refresh(), 15000);
    return () => {
      active = false;
      window.clearInterval(interval);
      controller?.abort();
    };
  }, [events.length, refreshKey]);

  function update(event: ShopEvent, quantity: number) {
    if (event.price === null) return;
    const remaining = availability[event.id];
    if (quantity > (cart[event.id] ?? 0)
      && (availabilityFailed || remaining === undefined || quantity > 2147483647
        || (remaining !== null && quantity > remaining))) {
      setMessage(`The requested quantity is not available for ${event.title}.`);
      return;
    }
    if (quantity > 0 && !cart[event.id] && selected.length >= 5) {
      setMessage("A cart can contain up to five events.");
      return;
    }
    setMessage("");
    setCart((current) => ({ ...(current ?? cart), [event.id]: Math.max(0, quantity) }));
  }

  async function checkout() {
    if (!checkoutEnabled || selected.length === 0 || busy || availabilityFailed || unavailable) return;
    setCart(cart);
    setBusy(true);
    setMessage("");
    try {
      const items = selected.map((event) => ({ event_id: event.id, quantity: cart[event.id] }));
      const key = storageKey;
      const saved = sessionStorage.getItem(key);
      const requestId = reusableRequestId(saved, items, mode) ?? crypto.randomUUID();
      sessionStorage.setItem(key, JSON.stringify({ requestId, items, mode }));
      const response = await fetch("/ticketing/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, items }),
      });
      const result: unknown = await response.json();
      if (response.status === 409 && typeof result === "object" && result !== null
        && "code" in result && result.code === "availability_changed") {
        setRefreshKey((key) => key + 1);
        throw new Error("Ticket availability changed. Please update your cart.");
      }
      if (response.status === 409 && typeof result === "object" && result !== null
        && "code" in result && result.code === "checkout_expired") {
        sessionStorage.removeItem(key);
        throw new Error("Your previous checkout expired. Select checkout again to start a new one.");
      }
      if (!response.ok || typeof result !== "object" || result === null
        || !("checkoutUrl" in result) || typeof result.checkoutUrl !== "string"
        || !("sessionId" in result) || typeof result.sessionId !== "string"
        || !new RegExp(`^cs_${mode}_[A-Za-z0-9_]+$`).test(result.sessionId)) {
        throw new Error("Checkout could not be started. Please try again with the same cart.");
      }
      const url = new URL(result.checkoutUrl);
      if (url.protocol !== "https:" || url.hostname !== "checkout.stripe.com" || url.username || url.password) {
        throw new Error("Checkout returned an invalid URL.");
      }
      sessionStorage.setItem(key, JSON.stringify({ requestId, items, mode, sessionId: result.sessionId }));
      window.location.assign(url.toString());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Checkout could not be started.");
    } finally {
      setBusy(false);
    }
  }

  return <div className={styles.shop}>
    <header className={styles.header}>
      <a href={mainSiteUrl} className={styles.brand}>THE DIASPORA PROJECT</a>
      <a href="#cart" className={styles.cartLink}>Cart ({cartCount})</a>
    </header>
    <div className={styles.layout}>
      <section aria-labelledby="shop-title">
        <p className={styles.eyebrow}>EVENTS &amp; EXPERIENCES</p>
        <h1 id="shop-title">Upcoming events</h1>
        <p className={styles.intro}>Find your next experience with The Diaspora Project.</p>
        {events.length === 0 && <p>No upcoming events yet.</p>}
        <div className={styles.grid}>
          {events.map((event) => {
            const remaining = availability[event.id];
            const soldOut = event.price !== null && remaining === 0;
            const notAvailable = event.price !== null && remaining === undefined;
            return <article className={`${styles.card} ${event.image && /^https?:\/\//.test(event.image) ? styles.hasImage : ""}`} key={event.id}>
            {event.image && /^https?:\/\//.test(event.image) && <div className={styles.image}>
              <Image src={event.image} alt={`${event.title} event flyer`} fill sizes="(max-width: 700px) 100vw, 40vw" unoptimized />
            </div>}
            <div className={styles.cardBody}>
              <p className={styles.date}>{new Date(event.date).toLocaleDateString("en-US", {
                year: "numeric", month: "long", day: "numeric", timeZone: "UTC",
              })} (UTC)</p>
              <h2>{event.title}</h2>
              {event.location && <p className={styles.location}>{event.location}</p>}
              {event.description && <p className={styles.description}>{event.description}</p>}
              <div className={styles.cardFooter}>
                <strong>{event.price === null ? "Tickets not configured" : money.format(event.price / 100)}</strong>
                <button type="button" disabled={event.price === null || availabilityFailed || notAvailable || soldOut
                  || (remaining !== null && remaining !== undefined && (cart[event.id] ?? 0) >= remaining)}
                  aria-label={soldOut ? `${event.title} sold out` : `Add ${event.title} ticket to cart`}
                  onClick={() => update(event, (cart[event.id] ?? 0) + 1)}>
                  {soldOut ? "Sold out" : notAvailable ? "Unavailable" : cart[event.id] ? `Added ${cart[event.id]}` : "Add to cart"}
                  {!soldOut && !notAvailable && <span aria-hidden="true">+</span>}
                </button>
              </div>
            </div>
          </article>;
          })}
        </div>
      </section>
      <aside className={styles.cart} id="cart" aria-labelledby="cart-title">
        <div className={styles.cartHeading}>
          <h2 id="cart-title">Your cart</h2>
          <span>{cartCount} {cartCount === 1 ? "ticket" : "tickets"}</span>
        </div>
        {selected.length === 0 && <p className={styles.emptyCart}>Your cart is empty. Add an event to get started.</p>}
        {selected.map((event) => {
          const remaining = availability[event.id];
          return <div className={styles.cartItem} key={event.id}>
          <div><strong>{event.title}</strong><p>{money.format((event.price ?? 0) / 100)} each</p></div>
          <div className={styles.quantity}>
            <button type="button" aria-label={`Remove one ticket for ${event.title}`} onClick={() => update(event, cart[event.id] - 1)}>−</button>
            <span>{cart[event.id]}</span>
            <button type="button" aria-label={`Add one ticket for ${event.title}`}
              disabled={availabilityFailed || remaining === undefined
                || (remaining !== null && cart[event.id] >= remaining)}
              onClick={() => update(event, cart[event.id] + 1)}>+</button>
            <button type="button" className={styles.remove} aria-label={`Remove ${event.title} from cart`}
              onClick={() => update(event, 0)}>Remove</button>
          </div>
        </div>;
        })}
        {message && <p role="alert" className={styles.message}>{message}</p>}
        {availabilityFailed && <p role="alert" className={styles.message}>Could not refresh ticket availability. Please wait and try again.</p>}
        {unavailable && <p role="alert" className={styles.message}>
          {availability[unavailable.id] === 0
            ? `${unavailable.title} is sold out. Remove it from your cart to continue.`
            : availability[unavailable.id] === undefined
              ? `${unavailable.title} is no longer available. Remove it from your cart to continue.`
              : `Fewer tickets are available for ${unavailable.title}. Reduce the quantity to continue.`}
        </p>}
        <p className={styles.total}><span>Subtotal</span><strong>{money.format(total / 100)}</strong></p>
        <p className={styles.note}>Taxes, if applicable, are calculated at checkout.</p>
        <button type="button" className={styles.checkout}
          disabled={!checkoutEnabled || selected.length === 0 || busy || availabilityFailed || !!unavailable}
          onClick={() => void checkout()}>
          {!checkoutEnabled ? "Checkout coming soon" : busy ? "Starting checkout..." : mode === "test" ? "Test checkout" : "Checkout"}
        </button>
        <p className={styles.note}>{checkoutEnabled && mode === "test"
          ? "Test mode only. No real payment will be collected. Availability is confirmed after payment."
          : "Ticket availability is confirmed after payment."}</p>
      </aside>
    </div>
  </div>;
}
