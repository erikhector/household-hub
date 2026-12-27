import NextAuth from "next-auth";
import { NextResponse } from "next/server";
import { authConfig } from "@/lib/auth.config";

// Uses the Edge-safe config (no Prisma-backed providers) since proxy.ts
// runs in the Edge runtime.
const { auth } = NextAuth(authConfig);

export default auth((req) => {
  const isLoggedIn = !!req.auth;
  const { pathname } = req.nextUrl;
  const isLandingPage = pathname === "/";
  // /login and /signup are logged-out-only; /join/[token] is intentionally
  // excluded — it doubles as a signup entry point (accept-invite) for
  // logged-out visitors, see REQUIREMENTS.md.
  const isAuthPage = pathname.startsWith("/login") || pathname.startsWith("/signup");
  const isProtectedPage = pathname.startsWith("/dashboard");

  if (!isLoggedIn && isProtectedPage) {
    // Carries the page the visitor was headed to as a redirect-back param —
    // loginAction (src/lib/actions/auth.ts) reads and validates it, then
    // sends them there instead of the /dashboard default once they sign in,
    // so a deep link followed while logged out isn't lost. See A5 in
    // docs/archive/UX_AUDIT_IMPLEMENTATION_PLAN.md.
    const loginUrl = new URL("/login", req.nextUrl);
    loginUrl.searchParams.set("next", pathname + req.nextUrl.search);
    return NextResponse.redirect(loginUrl);
  }
  // Page loads only. This runs without the database, so a session that was
  // logged out or outlived a password change still counts as logged in here,
  // and redirecting a form's own POST would keep its Server Action (log in,
  // sign up, change language) from ever running on these pages (BUG-7).
  if (isLoggedIn && req.method !== "POST" && (isAuthPage || isLandingPage)) {
    return NextResponse.redirect(new URL("/dashboard", req.nextUrl));
  }
});

export const config = {
  matcher: [
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      // Auth.js answers whatever runs through here with a renewed session
      // cookie. A prefetch the login page sent with a logged-out cookie could
      // be answered after the login and put that cookie back over the new
      // session (BUG-8). So link prefetches skip the proxy: a dashboard page's
      // own guard (requireHousehold) still covers them, and a click sends its
      // own request, which is still redirected here. It has to be the matcher,
      // as Next strips this header before the function above runs. Only a
      // full prefetch (`<Link prefetch={true}>` with `partialPrefetching` off in
      // next.config.ts) is sent without it.
      missing: [{ type: "header", key: "next-router-prefetch" }],
    },
  ],
};
