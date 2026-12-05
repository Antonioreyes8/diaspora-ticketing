import { createHash, timingSafeEqual } from "node:crypto";
import { adminResponse } from "@/lib/admin-api";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

export async function GET(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 32) {
    console.error("Ticketing monitoring secret is not configured");
    return adminResponse({ error: "Monitoring is not configured" }, 503);
  }
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!supplied || !timingSafeEqual(
    createHash("sha256").update(secret).digest(), createHash("sha256").update(supplied).digest(),
  )) return adminResponse({ error: "Unauthorized" }, 401);

  const recipient = process.env.TICKETING_MONITORING_EMAIL;
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!recipient?.trim() || !apiKey?.trim() || !from?.trim()) {
    console.error("Ticketing monitoring email is not configured");
    return adminResponse({ error: "Monitoring is not configured" }, 503);
  }

  const db = getSupabaseAdmin();
  const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  try {
    const [emails, notices, capacity, refunds] = await Promise.all([
      db.from("ticket_orders").select("id", { count: "exact", head: true })
        .eq("status", "fulfilled").in("ticket_email_status", ["pending", "failed", "unknown"]).lt("updated_at", cutoff),
      db.from("sold_out_notifications").select("order_id", { count: "exact", head: true })
        .in("status", ["pending", "failed", "unknown"]).lt("updated_at", cutoff),
      db.from("ticket_orders").select("id", { count: "exact", head: true })
        .eq("status", "capacity_exceeded").gt("amount_total", 0).lt("updated_at", cutoff),
      db.from("ticket_refunds").select("id", { count: "exact", head: true })
        .in("status", ["reserved", "pending", "unknown", "failed", "canceled"]).lt("updated_at", cutoff),
    ]);
    const counts = [emails, notices, capacity, refunds];
    if (counts.some((result) => result.error || typeof result.count !== "number")) {
      throw new Error("Could not count unresolved ticketing records.");
    }
    if (counts.every((result) => result.count === 0)) return adminResponse({ result: "no_issues" });
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from, to: [recipient], subject: "Ticketing items need review",
        text: `Items older than one hour:\nTicket emails: ${emails.count}\nSold-out notices: ${notices.count}\nSold-out orders awaiting refund: ${capacity.count}\nIndividual refunds: ${refunds.count}\n\nReview the ticket orders page in your admin dashboard. Check Vercel logs for other errors.`,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Monitoring email was rejected (${response.status}).`);
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("id" in body)
      || typeof body.id !== "string" || !body.id.trim()) throw new Error("Invalid monitoring email response.");
    return adminResponse({ result: "alert_accepted" });
  } catch (error) {
    console.error("Ticketing monitoring failed", error);
    return adminResponse({ error: "Could not check or send ticketing monitoring alert" }, 503);
  }
}
