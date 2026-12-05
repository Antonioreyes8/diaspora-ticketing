import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function adminResponse(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function authorizeAdminRequest(request: Request): Response | null {
  const token = process.env.TICKETING_ADMIN_API_TOKEN;
  if (!token || token.length < 32) {
    console.error("Ticketing admin API token is not configured");
    return adminResponse({ error: "Admin service is not configured" }, 503);
  }

  const authorization = request.headers.get("authorization") ?? "";
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const expectedHash = createHash("sha256").update(token).digest();
  const suppliedHash = createHash("sha256").update(supplied).digest();
  if (!supplied || !timingSafeEqual(expectedHash, suppliedHash)) {
    return adminResponse({ error: "Unauthorized" }, 401);
  }
  return null;
}
