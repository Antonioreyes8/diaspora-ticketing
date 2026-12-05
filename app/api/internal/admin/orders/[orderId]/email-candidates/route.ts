import { adminResponse, authorizeAdminRequest, uuidPattern } from "@/lib/admin-api";
import { findTicketEmailCandidates } from "@/lib/find-ticket-email-candidates";

export async function GET(request: Request, context: { params: Promise<{ orderId: string }> }) {
  const denied = authorizeAdminRequest(request);
  if (denied) return denied;
  const { orderId } = await context.params;
  const cursor = new URL(request.url).searchParams.get("cursor");
  if (!uuidPattern.test(orderId) || (cursor !== null && !uuidPattern.test(cursor))) {
    return adminResponse({ error: "Invalid email candidate search" }, 400);
  }
  try {
    return adminResponse(await findTicketEmailCandidates(orderId, cursor));
  } catch (error) {
    console.error("Could not search for ticket email candidates", error);
    return adminResponse({ error: "Could not search for email candidates" }, 503);
  }
}
