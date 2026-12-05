import "server-only";
import QRCode from "qrcode";
import type { CurrentEvent } from "@/lib/events";

type EmailTicket = {
  event: CurrentEvent;
  code: string;
  qrToken: string;
  firstName: string;
  lastName: string;
};

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

function formatEventDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("Ticket event has an invalid date");
  return new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeZone: "UTC" }).format(date);
}

export async function renderTicketEmail(tickets: EmailTicket[]) {
  if (tickets.length === 0) throw new Error("Ticket email requires at least one ticket");

  const events = new Map<number, { event: CurrentEvent; tickets: typeof details }>();
  const details: { code: string; contentId: string; image: Buffer; name: string }[] = [];

  for (const ticket of tickets) {
    const { event } = ticket;
    const firstName = ticket.firstName.trim();
    const lastName = ticket.lastName.trim();
    if (!Number.isSafeInteger(event.id) || event.id < 1 || !event.title.trim()
      || !firstName || !lastName || !ticket.code.trim() || !ticket.qrToken.trim()) {
      throw new Error("Ticket email has incomplete ticket details");
    }
    formatEventDate(event.event_date);
    const group = events.get(event.id);
    if (group && (group.event.title !== event.title
      || group.event.event_date !== event.event_date
      || group.event.location !== event.location || group.event.img !== event.img)) {
      throw new Error("Ticket email has inconsistent event details");
    }
    const detail = {
      code: ticket.code,
      contentId: `ticket-qr-${details.length + 1}`,
      image: await QRCode.toBuffer(ticket.qrToken, {
        type: "png",
        width: 240,
        margin: 2,
        errorCorrectionLevel: "M",
      }),
      name: `${firstName} ${lastName}`,
    };
    details.push(detail);
    if (group) group.tickets.push(detail);
    else events.set(event.id, { event, tickets: [detail] });
  }

  const eventGroups = [...events.values()];
  const subject = eventGroups.length === 1
    ? `Your tickets for ${eventGroups[0].event.title.replace(/\s+/g, " ").trim()}`
    : "Your Diaspora Project event tickets";
  const htmlEvents = eventGroups.map(({ event, tickets: eventTickets }) => {
    const poster = event.img?.startsWith("https://")
      ? `<img src="${escapeHtml(event.img)}" alt="${escapeHtml(event.title)} event poster" width="600" style="display:block;width:100%;max-width:600px;height:auto;margin:12px 0;border-radius:8px">`
      : "";
    const htmlTickets = eventTickets.map((ticket) => `<li style="margin:0 0 16px;padding:16px;border:1px solid #ddd;border-radius:8px">
      <p style="margin:0 0 8px"><strong>Admit one — ${escapeHtml(ticket.name)}</strong></p>
      <p style="margin:8px 0 4px">Show this QR code at the event:</p>
      <img src="cid:${ticket.contentId}" alt="Ticket QR code for ${escapeHtml(ticket.name)}" width="180" height="180" style="display:block;width:180px;height:180px">
      <p style="margin:8px 0 0">Ticket code: <strong>${escapeHtml(ticket.code)}</strong></p>
    </li>`).join("");
    return `<section style="margin:28px 0">
      <h2 style="font-size:20px;margin:0">${escapeHtml(event.title)}</h2>
      <p style="margin:6px 0">${escapeHtml(formatEventDate(event.event_date))}</p>
      ${event.location ? `<p style="margin:6px 0">${escapeHtml(event.location)}</p>` : ""}
      ${poster}
      <ul style="padding:0;list-style:none">${htmlTickets}</ul>
    </section>`;
  }).join("");
  const textEvents = eventGroups.map(({ event, tickets: eventTickets }) => [
    event.title,
    formatEventDate(event.event_date),
    event.location,
    ...eventTickets.map((ticket) => `Admit one — ${ticket.name}\nTicket code: ${ticket.code}`),
  ].filter(Boolean).join("\n")).join("\n\n");

  return {
    subject,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.5;color:#1c1c1c">
      <h1 style="font-size:24px">Your tickets are ready</h1>
      <p>Thank you for supporting The Diaspora Project. Each ticket admits one person; present its QR code at the event.</p>
      ${htmlEvents}
    </div>`,
    text: `Your tickets are ready\n\nThank you for supporting The Diaspora Project. Each ticket admits one person; present its QR code at the event.\n\n${textEvents}`,
    attachments: details.map((ticket) => ({
      filename: `${ticket.contentId}.png`,
      content: ticket.image,
      contentType: "image/png",
      contentId: ticket.contentId,
    })),
  };
}
