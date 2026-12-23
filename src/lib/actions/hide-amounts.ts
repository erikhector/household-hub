"use server";

import { cookies } from "next/headers";
import { HIDE_AMOUNTS_COOKIE, HIDE_AMOUNTS_COOKIE_MAX_AGE } from "@/lib/cookie-inventory";

// GAP-97: a Server Action rather than document.cookie, because setting a
// cookie in an action also re-renders the page and empties the browser's
// client cache (staleTimes, next.config.ts). Otherwise going back to Home
// within 15 seconds would show its figures as they were before.
//
// No session check: it only writes the caller's own view preference and
// touches no household data. Showing the amounts again removes the cookie, so
// nothing is stored for someone who doesn't use this.
export async function setHideAmountsAction(hidden: boolean): Promise<void> {
  const cookieStore = await cookies();
  if (hidden !== true) {
    cookieStore.delete(HIDE_AMOUNTS_COOKIE);
    return;
  }
  cookieStore.set(HIDE_AMOUNTS_COOKIE, "1", {
    maxAge: HIDE_AMOUNTS_COOKIE_MAX_AGE,
    path: "/",
    sameSite: "lax",
  });
}
