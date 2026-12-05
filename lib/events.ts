import "server-only";

type EventSummary = { id: number; title: string };
export type CurrentEvent = EventSummary & {
  event_date: string;
  slug: string | null;
  location: string | null;
  img: string | null;
  description?: string | null;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isEventSummary(value: unknown): value is EventSummary {
  return isObject(value) && typeof value.id === "number"
    && Number.isSafeInteger(value.id) && value.id > 0
    && typeof value.title === "string" && value.title.trim().length > 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isCurrentEvent(value: unknown): value is CurrentEvent {
  return isEventSummary(value) && "event_date" in value
    && typeof value.event_date === "string" && !Number.isNaN(Date.parse(value.event_date))
    && "slug" in value && isNullableString(value.slug)
    && "location" in value && isNullableString(value.location)
    && "img" in value && isNullableString(value.img)
    && (!("description" in value) || isNullableString(value.description));
}

function mainSiteUrl(path: string) {
  const base = process.env.MAIN_SITE_URL;
  if (!base) throw new Error("Missing MAIN_SITE_URL");
  return new URL(path, base);
}

export async function getUpcomingEvents(): Promise<CurrentEvent[]> {
  const response = await fetch(mainSiteUrl("/api/events"), {
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Could not load events from the main site");

  const data: unknown = await response.json();
  if (!isObject(data) || !Array.isArray(data.events) || !data.events.every(isCurrentEvent)) {
    throw new Error("Invalid events response from the main site");
  }
  return data.events;
}

export async function getCurrentEvent(eventId: number): Promise<CurrentEvent> {
  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    throw new Error("Invalid event ID");
  }
  const response = await fetch(mainSiteUrl(`/api/events/${eventId}`), {
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  if (response.status === 404) throw new Error("Event is not available on the main site");
  if (!response.ok) throw new Error("Could not load event from the main site");

  const data: unknown = await response.json();
  if (!isObject(data) || !isCurrentEvent(data.event) || data.event.id !== eventId) {
    throw new Error("Invalid event response from the main site");
  }
  return data.event;
}

export function isEventUpcoming(event: CurrentEvent, now = Date.now()) {
  return Date.parse(event.event_date) > now;
}
