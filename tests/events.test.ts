import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { getCurrentEvent, getUpcomingEvents, isEventUpcoming } from "@/lib/events";

const event = {
  id: 3,
  title: "Current event",
  slug: "event",
  event_date: "2027-01-01T12:00:00Z",
  location: "Venue",
  img: null,
};
const fetchMock = vi.fn();

describe("main-site event lookup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("MAIN_SITE_URL", "http://localhost:3000");
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("loads the current event without caching", async () => {
    fetchMock.mockResolvedValue(Response.json({ event }));
    await expect(getCurrentEvent(3)).resolves.toEqual(event);
    expect(fetchMock).toHaveBeenCalledWith(
      new URL("http://localhost:3000/api/events/3"),
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("allows past events to be fetched but excludes them from upcoming sales", async () => {
    fetchMock.mockResolvedValue(Response.json({ event }));
    const result = await getCurrentEvent(3);
    expect(isEventUpcoming(result, Date.parse("2027-01-01T12:00:00Z"))).toBe(false);
    expect(isEventUpcoming(result, Date.parse("2026-12-01T00:00:00Z"))).toBe(true);
  });

  it("does not substitute stale details when an event is unavailable", async () => {
    fetchMock.mockResolvedValue(Response.json({ error: "Not found" }, { status: 404 }));
    await expect(getCurrentEvent(3)).rejects.toThrow("Event is not available");
  });

  it.each([
    ["wrong event", { ...event, id: 4 }],
    ["invalid date", { ...event, event_date: "invalid" }],
    ["missing title", { ...event, title: "" }],
  ])("rejects a response with %s", async (_label, invalidEvent) => {
    fetchMock.mockResolvedValue(Response.json({ event: invalidEvent }));
    await expect(getCurrentEvent(3)).rejects.toThrow("Invalid event response");
  });

  it("loads upcoming event summaries and rejects malformed data", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ events: [event] }));
    await expect(getUpcomingEvents()).resolves.toEqual([event]);
    fetchMock.mockResolvedValueOnce(Response.json({ events: [{ ...event, event_date: "invalid" }] }));
    await expect(getUpcomingEvents()).rejects.toThrow("Invalid events response");
  });

  it("does not fetch an invalid event ID", async () => {
    await expect(getCurrentEvent(0)).rejects.toThrow("Invalid event ID");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
