import { connection } from "next/server";
import { getShopEvents } from "@/lib/shop-events";

export async function GET() {
  await connection();
  try {
    const events = await getShopEvents();
    return Response.json({
      events: events.filter((event) => event.price !== null)
        .map(({ id, remaining }) => ({ id, remaining })),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Could not refresh ticket availability", error);
    return Response.json({ error: "Could not refresh ticket availability." }, {
      status: 503, headers: { "Cache-Control": "no-store" },
    });
  }
}
