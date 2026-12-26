import "server-only";
import { cache } from "react";
import { connection } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getAgentPrincipal } from "@/lib/agent-context";
import { isSessionRevoked, revocationSelect } from "@/lib/session-revocation";

// Account-level UI preferences (theme, locale, inventory view). Cached per
// request the same way requireUserId/requireHousehold are (src/lib/session.ts)
// so the several call sites that each want one field (RootLayout for theme,
// getLocale() for locale, the inventory page for view prefs) share a single
// query instead of one each. Returns null for anonymous requests, and for a
// revoked session (BUG-7) — callers
// fall back to their pre-existing cookie/hardcoded default in that case.
export const getUserPreferences = cache(async () => {
  // PERF-31: say "per request" before auth(), which can reach
  // crypto.getRandomValues() for a visitor with no session cookie. Next logs
  // that as an unstable value read while prerendering (Cache Components).
  await connection();
  // MCP-1: an AI assistant's request has no session cookie; its token's
  // user decides the language its tool results and errors come back in.
  const agent = getAgentPrincipal();
  const sessionUser = agent ? undefined : (await auth())?.user;
  const userId = agent?.userId ?? sessionUser?.id;
  if (!userId) return null;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      theme: true,
      locale: true,
      inventoryViewPrefs: true,
      ...revocationSelect(sessionUser?.sid),
    },
  });
  if (!user || (sessionUser && isSessionRevoked(user, sessionUser.pwdChangedAt))) return null;

  const { theme, locale, inventoryViewPrefs } = user;
  return { theme, locale, inventoryViewPrefs };
});
