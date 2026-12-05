import { createClient } from "@supabase/supabase-js";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

async function loadPages(db, table, orderId) {
  const rows = [];
  let cursor;
  for (;;) {
    let query = db.from(table).select("*").order("id").limit(500);
    if (orderId) query = query.eq("order_id", orderId);
    if (cursor) query = query.gt("id", cursor);
    const { data, error } = await query;
    if (error || !Array.isArray(data)) throw new Error(`Could not load historical ${table}.`, { cause: error });
    for (const row of data) {
      if (!row || typeof row.id !== "string" || (cursor && row.id <= cursor)) {
        throw new Error(`Invalid historical ${table} pagination.`);
      }
      if (orderId && row.order_id !== orderId) throw new Error("Historical ticket belongs to another order.");
      rows.push(row);
      cursor = row.id;
    }
    if (data.length < 500) return rows;
  }
}

export async function archiveHistoricalOrders(source, destination, apply, verify = false) {
  if (apply && verify) throw new Error("Import and verification must be run separately.");
  const { count, error } = await source.from("tickets").select("id", { count: "exact", head: true }).is("order_id", null);
  if (error || typeof count !== "number") throw new Error("Could not check for tickets without an order.", { cause: error });
  if (count > 0) throw new Error("Historical tickets without an order require review before import.");
  const total = await source.from("tickets").select("id", { count: "exact", head: true });
  if (total.error || typeof total.count !== "number") throw new Error("Could not count historical tickets.", { cause: total.error });

  const orders = await loadPages(source, "ticket_orders");
  if (verify) {
    const archived = await destination.from("historical_ticket_orders")
      .select("source_order_id", { count: "exact", head: true });
    if (archived.error || typeof archived.count !== "number") throw new Error("Could not count archived orders.", { cause: archived.error });
    if (archived.count !== orders.length) throw new Error("Historical order counts do not match.");
  }
  let tickets = 0;
  for (const order of orders) {
    if (typeof order.created_at !== "string" || Number.isNaN(Date.parse(order.created_at))) {
      throw new Error("A historical order has an invalid creation date.");
    }
    const orderTickets = await loadPages(source, "tickets", order.id);
    tickets += orderTickets.length;
    if (apply) {
      const { error: writeError } = await destination.from("historical_ticket_orders").upsert({
        source_order_id: order.id,
        created_at: order.created_at,
        order_data: order,
        tickets_data: orderTickets,
        imported_at: new Date().toISOString(),
      }, { onConflict: "source_order_id" });
      if (writeError) throw new Error("Could not archive a historical order; rerun after resolving the error.", { cause: writeError });
    }
    if (verify) {
      const { data: archived, error: readError } = await destination.from("historical_ticket_orders")
        .select("created_at, order_data, tickets_data").eq("source_order_id", order.id).maybeSingle();
      if (readError) throw new Error("Could not read an archived order.", { cause: readError });
      if (!archived || Date.parse(archived.created_at) !== Date.parse(order.created_at)
        || !isDeepStrictEqual(archived.order_data, order)
        || !isDeepStrictEqual(archived.tickets_data, orderTickets)) {
        throw new Error("An archived order or its tickets do not match the source.");
      }
    }
  }
  if (tickets !== total.count) {
    throw new Error("Historical ticket count changed or some tickets have no matching order; review and rerun.");
  }
  return { orders: orders.length, tickets };
}

function client(url, key) {
  if (!url || !key) throw new Error("Both database URLs and server keys are required.");
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("Database URLs must be HTTPS project origins.");
  }
  return createClient(parsed.origin, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--apply" && arg !== "--verify") || args.length > 1) {
    throw new Error("Usage: node scripts/archive-historical-orders.mjs [--apply | --verify]");
  }
  const sourceUrl = process.env.MAIN_SITE_SUPABASE_URL;
  const targetUrl = process.env.TICKETING_SUPABASE_URL;
  if (!sourceUrl || !targetUrl || new URL(sourceUrl).origin === new URL(targetUrl).origin) {
    throw new Error("Source and destination must be different Supabase projects.");
  }
  const source = client(sourceUrl, process.env.MAIN_SITE_SUPABASE_SERVICE_ROLE_KEY);
  const destination = client(targetUrl, process.env.TICKETING_SUPABASE_SECRET_KEY);
  const apply = args.includes("--apply");
  const verify = args.includes("--verify");
  const result = await archiveHistoricalOrders(source, destination, apply, verify);
  console.log(`${verify ? "Verified" : apply ? "Archived" : "Would archive"} ${result.orders} orders and ${result.tickets} tickets.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
