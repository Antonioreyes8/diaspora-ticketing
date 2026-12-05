import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { renderTicketEmail } from "@/lib/ticket-email";

const event = {
  id: 3,
  title: "Current <event>",
  event_date: "2027-01-01T12:00:00Z",
  slug: "event",
  location: "Venue & hall",
  img: "https://example.com/poster.png",
};
const ticket = {
  event,
  code: "CODE-1",
  qrToken: "secret-qr-token-1",
  firstName: "A & B",
  lastName: "Buyer",
};

describe("ticket email rendering", () => {
  it("renders all tickets in one email with separate QR attachments", async () => {
    const result = await renderTicketEmail([
      ticket,
      { ...ticket, code: "CODE-2", qrToken: "secret-qr-token-2" },
      { ...ticket, event: { ...event, id: 4, title: "Another event" }, code: "CODE-3" },
    ]);

    expect(result.subject).toBe("Your Diaspora Project event tickets");
    expect(result.attachments).toHaveLength(3);
    for (const [index, attachment] of result.attachments.entries()) {
      expect(attachment.contentId).toBe(`ticket-qr-${index + 1}`);
      expect(result.html).toContain(`cid:${attachment.contentId}`);
      expect(attachment.content.subarray(0, 8)).toEqual(Buffer.from("89504e470d0a1a0a", "hex"));
    }
    expect(result.attachments[0].content.equals(result.attachments[1].content)).toBe(false);
    expect(result.html).toContain("Current &lt;event&gt;");
    expect(result.html).toContain("Venue &amp; hall");
    expect(result.html).toContain("A &amp; B Buyer");
    expect(result.html).toContain('src="https://example.com/poster.png"');
    expect(result.text).toContain("CODE-1");
    expect(result.text).toContain("CODE-2");
    expect(result.text).toContain("CODE-3");
    expect(result.html).not.toContain("secret-qr-token");
    expect(result.text).not.toContain("secret-qr-token");
  });

  it("uses the supplied current date and handles events with identical titles separately", async () => {
    const result = await renderTicketEmail([
      ticket,
      { ...ticket, event: { ...event, id: 4, event_date: "2027-02-02T12:00:00Z" } },
    ]);
    expect(result.html).toContain("Friday, January 1, 2027");
    expect(result.html).toContain("Tuesday, February 2, 2027");
    expect(result.subject).toBe("Your Diaspora Project event tickets");
  });

  it("rejects incomplete or inconsistent inputs rather than omitting tickets", async () => {
    await expect(renderTicketEmail([])).rejects.toThrow("at least one ticket");
    await expect(renderTicketEmail([{ ...ticket, qrToken: "" }])).rejects.toThrow("incomplete");
    await expect(renderTicketEmail([{ ...ticket, event: { ...event, event_date: "invalid" } }]))
      .rejects.toThrow("invalid date");
    await expect(renderTicketEmail([
      ticket,
      { ...ticket, event: { ...event, title: "Different title" } },
    ])).rejects.toThrow("inconsistent event details");
  });
});
