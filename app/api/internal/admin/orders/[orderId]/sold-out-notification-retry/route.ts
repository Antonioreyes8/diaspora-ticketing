import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { retryFailedSoldOutNotification } from "@/lib/send-sold-out-notification";

export async function POST(request: Request, context: { params: Promise<{ orderId: string }> }) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;
  if (process.env.TEST_TICKET_FULFILLMENT_ENABLED !== "true") {
    return adminResponse({ error: "Ticket fulfillment is not enabled" }, 503);
  }
  const { orderId } = await context.params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return adminResponse({ error: "Invalid notification retry request" }, 400);
  }
  if (!uuidPattern.test(orderId) || typeof body !== "object" || body === null
    || !("attemptId" in body) || typeof body.attemptId !== "string" || !uuidPattern.test(body.attemptId)
    || !("actorId" in body) || typeof body.actorId !== "string" || !uuidPattern.test(body.actorId)) {
    return adminResponse({ error: "Invalid notification retry request" }, 400);
  }
  try {
    const result = await retryFailedSoldOutNotification(
      orderId.toLowerCase(), body.attemptId.toLowerCase(), body.actorId.toLowerCase(),
    );
    if (result !== "accepted" && result !== "already_exists") throw new Error("Unexpected notification retry result.");
    return adminResponse({ result });
  } catch (error) {
    console.error("Could not retry sold-out notification", error);
    return adminResponse({ error: "Notification retry could not be confirmed. Refresh and review its status before trying again." }, 503);
  }
}
