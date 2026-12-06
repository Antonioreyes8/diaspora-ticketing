import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ rpc: vi.fn(), single: vi.fn() }));
vi.mock("@/lib/supabase-admin", () => ({
  getSupabaseAdmin: () => ({
    rpc: mocks.rpc, from: () => ({ select: () => ({ eq: () => ({ single: mocks.single }) }) }),
  }),
}));
import { sendSoldOutNotification } from "@/lib/send-sold-out-notification";

const orderId = "00000000-0000-4000-8000-000000000001";
const fetchMock = vi.fn();

describe("sold-out notification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("RESEND_API_KEY", "test-key");
    vi.stubEnv("RESEND_FROM_EMAIL", "Tickets <tickets@example.invalid>");
    vi.stubGlobal("fetch", fetchMock);
    mocks.rpc.mockImplementation(async (name: string) => ({
      data: name === "reserve_sold_out_notification" ? "created" : "updated", error: null,
    }));
    mocks.single.mockResolvedValue({
      data: { id: orderId, user_email: "buyer@example.invalid", amount_total: 2500, status: "capacity_exceeded" },
      error: null,
    });
    fetchMock.mockResolvedValue(Response.json({ id: "email-id" }));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("notifies a paid buyer without claiming the refund has succeeded", async () => {
    await sendSoldOutNotification(orderId);
    const [, options] = fetchMock.mock.calls[0];
    expect(JSON.parse(options.body).text).toContain("A full refund is required");
    expect(options.headers["Idempotency-Key"]).toBe(`sold-out/${orderId}`);
    expect(mocks.rpc).toHaveBeenLastCalledWith("record_sold_out_notification", {
      p_order_id: orderId, p_status: "accepted", p_provider_email_id: "email-id",
    });
  });

  it("explains that no payment was collected for a free order", async () => {
    mocks.single.mockResolvedValue({ data: {
      id: orderId, user_email: "buyer@example.invalid", amount_total: 0, status: "capacity_exceeded",
    }, error: null });
    await sendSoldOutNotification(orderId);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).text).toContain("no payment was collected");
  });

  it("never resends an existing reservation", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: "already_exists", error: null });
    mocks.single.mockResolvedValueOnce({ data: { sold_out_notification_status: "accepted" }, error: null });
    await sendSoldOutNotification(orderId);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports an unresolved existing reservation without resending", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: "already_exists", error: null });
    mocks.single.mockResolvedValueOnce({ data: { sold_out_notification_status: "unknown" }, error: null });
    await expect(sendSoldOutNotification(orderId)).rejects.toThrow("operator review");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("records an ambiguous provider outcome and does not retry", async () => {
    fetchMock.mockRejectedValue(new Error("network"));
    await expect(sendSoldOutNotification(orderId)).rejects.toThrow("unknown");
    expect(mocks.rpc).toHaveBeenLastCalledWith("record_sold_out_notification", {
      p_order_id: orderId, p_status: "unknown", p_provider_email_id: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

});
