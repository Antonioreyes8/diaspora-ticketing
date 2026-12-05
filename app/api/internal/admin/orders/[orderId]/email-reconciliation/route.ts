import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { EmailVerificationMismatch, reconcileTicketEmailAcceptance } from "@/lib/reconcile-ticket-email";

export async function POST(request: Request, context: { params: Promise<{ orderId: string }> }) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;
  const { orderId } = await context.params;
  if (!uuidPattern.test(orderId)) return adminResponse({ error: "Invalid order ID" }, 400);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return adminResponse({ error: "Invalid reconciliation request" }, 400);
  }
  if (typeof body !== "object" || body === null || !("attemptId" in body)
    || !("emailId" in body) || !("actorId" in body)
    || typeof body.attemptId !== "string" || !uuidPattern.test(body.attemptId)
    || typeof body.emailId !== "string" || !uuidPattern.test(body.emailId)
    || typeof body.actorId !== "string" || !uuidPattern.test(body.actorId)) {
    return adminResponse({ error: "Invalid reconciliation request" }, 400);
  }
  try {
    const result = await reconcileTicketEmailAcceptance(orderId, body.attemptId, body.emailId, body.actorId);
    return adminResponse({ result });
  } catch (error) {
    if (error instanceof EmailVerificationMismatch) {
      return adminResponse({ error: "This email does not verify the attempt." }, 422);
    }
    console.error("Could not verify or record ticket email acceptance", error);
    return adminResponse({ error: "Could not verify or record the outcome. Refresh and check before trying again." }, 503);
  }
}
