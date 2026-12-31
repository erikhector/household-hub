import { getTimeZone } from "@/lib/get-time-zone";

// MCP-1: shared bits for the read tools, which query Prisma directly (the
// pages read the same way; there are no read actions to reuse). Every query
// is scoped by `household.id` from requireHousehold(), never by an id the
// assistant sent.

/** Today's `YYYY-MM-DD` on the user's own clock: the token maker's
 * (AgentToken.timeZone), or in the app the browser's time zone cookie. */
export async function todayKey(): Promise<string> {
  const timeZone = await getTimeZone();
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(),
  );
}

/** A Date as its UTC `YYYY-MM-DD`, for the app's UTC-midnight date columns. */
export function dayKey(date: Date | null | undefined): string | null {
  return date ? date.toISOString().slice(0, 10) : null;
}
