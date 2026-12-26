import type { BrowserContext } from "@playwright/test";
import { encode } from "next-auth/jwt";

// BUG-7: logging out revokes that session on the server, and every spec of a
// worker shares the one session auth.setup.ts saved. So a spec that logs out
// starts a session of its own first, or it signs out the specs after it.

/** Auth.js's cookie over plain http, which is also the salt of its token. */
export const SESSION_COOKIE = "authjs.session-token";

/** Signs the browser in as `userId` with a session nothing else uses, by
 * minting the cookie a login would set. No login form, so it doesn't count
 * towards the login rate limit. `withId: false` makes a token as issued
 * before sessions had ids. */
export async function startOwnSession(
  context: BrowserContext,
  baseURL: string,
  userId: string,
  { withId = true, maxAge = 30 * 24 * 60 * 60 } = {},
) {
  const value = await encode({
    token: { sub: userId, id: userId, pwdChangedAt: null, ...(withId && { sid: crypto.randomUUID() }) },
    secret: process.env.AUTH_SECRET!,
    salt: SESSION_COOKIE,
    maxAge,
  });
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value,
      url: baseURL,
      httpOnly: true,
      sameSite: "Lax",
      expires: Math.floor(Date.now() / 1000) + maxAge,
    },
  ]);
}
