// SCALE-H and BUG-7: revoking JWT sessions, all of a user's when the password
// changes and a single one when it's logged out.
//
// Sessions are stateless JWTs (src/lib/auth.config.ts), so there is no
// server-side session row to delete when a password is reset or changed.
// Instead every token carries `pwdChangedAt` — the user's
// `User.passwordChangedAt` as of sign-in — and the Node-side guards compare
// it with the database on each request. Logging out ends one session only, so
// that is a RevokedSession row for the token's `sid`, read in the same query
// (revocationSelect). This module holds that comparison so src/lib/session.ts
// (which decides to bounce the request) and src/app/session-expired/route.ts
// (which actually clears the cookie) can never disagree about what "revoked"
// means — if they did, a request could ping-pong between the two.
//
// Pure (no Prisma, no auth import) so it's trivially testable and safe to
// import from anywhere.

// Where session.ts sends a revoked session. It can't be /login: proxy.ts
// redirects any request that still carries a session cookie away from
// /login to /dashboard, which would bounce straight back here forever. The
// route handler at this path clears the cookie first, then goes to /login.
export const SESSION_EXPIRED_PATH = "/session-expired";

// Query param /login reads to explain why the user was signed out.
export const SESSION_EXPIRED_LOGIN_PATH = "/login?expired=password";

// The id a token's session is revoked under. `sid` is stamped at sign-in and
// survives every renewal. A token from before BUG-7 has none, so its own `jti`
// stands in: Auth.js puts a fresh one in each token it signs, so it is unique,
// and every request sent with that same cookie derives the same id, however
// many of them race. Nobody has to be logged out for the id to exist.
export function sessionIdOf(token: { sid?: unknown; jti?: unknown }): string | undefined {
  const id = token.sid ?? token.jti;
  return typeof id === "string" && id ? id : undefined;
}

// What isSessionRevoked needs from the User row, for a Prisma `select`. The
// `?? ""` matters: Prisma drops an undefined filter, which would match every
// session the user ever logged out of.
export function revocationSelect(sid: string | undefined) {
  return {
    passwordChangedAt: true,
    revokedSessions: { where: { id: sid ?? "" }, select: { id: true } },
  } as const;
}

type RevocationState = { passwordChangedAt: Date | null; revokedSessions: { id: string }[] };

// Where /session-expired lands. Someone who logged out themselves needs no
// explanation, and "your password was changed" would be untrue.
export function signedOutPath(user: RevocationState | null): string {
  return user?.revokedSessions.length ? "/login" : SESSION_EXPIRED_LOGIN_PATH;
}

// `user` is the row as it is now (null if it no longer exists), read with
// revocationSelect;
// `tokenPwdChangedAt` is the epoch-ms copy stamped into the JWT at sign-in.
export function isSessionRevoked(
  user: RevocationState | null,
  tokenPwdChangedAt: number | null | undefined
): boolean {
  // A token for a user that has since been deleted can't be valid either.
  // Account deletion signs its own session out, but any other device's
  // cookie would otherwise keep "working" against a missing row.
  if (!user) return true;
  // BUG-7: this session was logged out, whatever cookie came back since.
  if (user.revokedSessions.length > 0) return true;
  // Null = the password hasn't changed since this column was added, so
  // every token is valid — deploying SCALE-H logs nobody out.
  if (!user.passwordChangedAt) return false;
  // A token issued before SCALE-H has no claim at all, and one issued
  // before the user's first change carries null; both predate the change.
  if (tokenPwdChangedAt == null) return true;
  // Strictly newer: signing in after a change stamps the token with that
  // exact value (Postgres and Date both keep milliseconds), so equal means
  // "issued under the current password".
  return user.passwordChangedAt.getTime() > tokenPwdChangedAt;
}
