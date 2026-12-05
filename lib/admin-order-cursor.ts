import { uuidPattern } from "@/lib/admin-api";

const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

export type OrderCursor = { createdAt: string; id: string };

export function isOrderCursor(value: unknown): value is OrderCursor {
  return typeof value === "object" && value !== null
    && "createdAt" in value && typeof value.createdAt === "string"
    && timestampPattern.test(value.createdAt) && !Number.isNaN(Date.parse(value.createdAt))
    && "id" in value && typeof value.id === "string" && uuidPattern.test(value.id);
}

export function parseOrderCursor(value: string): OrderCursor | null {
  if (value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) return null;
    const decoded: unknown = JSON.parse(bytes.toString("utf8"));
    return isOrderCursor(decoded) ? decoded : null;
  } catch {
    return null;
  }
}
