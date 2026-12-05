import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdmin: () => ({ from: mocks.from }) }));
import { GET } from "@/app/api/internal/monitoring/route";

const secret = "test-only-monitoring-secret-32-characters";
const fetchMock = vi.fn();
function request(token = secret) {
  return new Request("https://example.test/api/internal/monitoring", { headers: { authorization: `Bearer ${token}` } });
}
function query(count: number, error: unknown = null) {
  const builder = {
    select: vi.fn(), eq: vi.fn(), in: vi.fn(), gt: vi.fn(), lt: vi.fn(),
    then: (resolve: (value: { count: number | null; error: unknown }) => void) => resolve({ count, error }),
  };
  for (const method of [builder.select, builder.eq, builder.in, builder.gt, builder.lt]) method.mockReturnValue(builder);
  return builder;
}

describe("daily ticketing monitoring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CRON_SECRET", secret);
    vi.stubEnv("TICKETING_MONITORING_EMAIL", "admin@example.invalid");
    vi.stubEnv("RESEND_FROM_EMAIL", "tickets@example.invalid");
    vi.stubEnv("RESEND_API_KEY", "test-key");
    vi.stubGlobal("fetch", fetchMock);
    mocks.from.mockImplementation(() => query(0));
    fetchMock.mockResolvedValue(Response.json({ id: "email-id" }));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("rejects unauthorized requests before querying", async () => {
    expect((await GET(request("wrong"))).status).toBe(401);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("does not send an email when there are no unresolved records", async () => {
    expect(await (await GET(request())).json()).toEqual({ result: "no_issues" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends only counts when records require attention", async () => {
    mocks.from.mockImplementation((table: string) => query(table === "sold_out_notifications" ? 2 : 0));
    expect(await (await GET(request())).json()).toEqual({ result: "alert_accepted" });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.to).toEqual(["admin@example.invalid"]);
    expect(body.text).toContain("Sold-out notices: 2");
    expect(body.text).not.toContain("buyer");
  });

  it("surfaces database and provider failures instead of reporting success", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.from.mockImplementation(() => query(0, new Error("database unavailable")));
    expect((await GET(request())).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
    mocks.from.mockImplementation(() => query(1));
    fetchMock.mockResolvedValue(Response.json({ error: "rejected" }, { status: 500 }));
    expect((await GET(request())).status).toBe(503);
  });
});
