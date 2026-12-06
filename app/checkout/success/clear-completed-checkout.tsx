"use client";

import { useEffect } from "react";

export function matchesCompletedCheckout(saved: string | null, sessionId: string | null) {
  if (!saved || !sessionId || !/^cs_(test|live)_[A-Za-z0-9_]+$/.test(sessionId)) return false;
  try {
    const data: unknown = JSON.parse(saved);
    return typeof data === "object" && data !== null && "sessionId" in data && data.sessionId === sessionId;
  } catch {
    return false;
  }
}

export default function ClearCompletedCheckout() {
  useEffect(() => {
    try {
      const key = "diaspora-ticket-checkout";
      const sessionId = new URLSearchParams(window.location.search).get("session_id");
      if (matchesCompletedCheckout(sessionStorage.getItem(key), sessionId)) sessionStorage.removeItem(key);
    } catch (error) {
      console.error("Could not clear the completed checkout", error);
    }
  }, []);
  return null;
}
