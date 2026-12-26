// Pure function, no mocking needed. See the doc comment on isSessionRevoked
// (src/lib/session-revocation.ts) for why each branch exists — src/lib/
// session.ts and src/app/session-expired/route.ts both call through this
// one comparison so they can never disagree about what "revoked" means.
import { describe, expect, it } from "vitest";
import {
  isSessionRevoked,
  revocationSelect,
  SESSION_EXPIRED_LOGIN_PATH,
  SESSION_EXPIRED_PATH,
  sessionIdOf,
  signedOutPath,
} from "@/lib/session-revocation";

describe("isSessionRevoked", () => {
  it("revokes when the user row no longer exists", () => {
    expect(isSessionRevoked(null, 1700000000000)).toBe(true);
    expect(isSessionRevoked(null, null)).toBe(true);
  });

  it("never revokes a user whose password has not changed since the column was added", () => {
    expect(isSessionRevoked({ passwordChangedAt: null, revokedSessions: [] }, null)).toBe(false);
    expect(isSessionRevoked({ passwordChangedAt: null, revokedSessions: [] }, 1700000000000)).toBe(false);
  });

  it("revokes a token issued before SCALE-H (no claim at all) once the password has changed", () => {
    expect(isSessionRevoked({ passwordChangedAt: new Date("2026-01-01"), revokedSessions: [] }, null)).toBe(true);
    expect(isSessionRevoked({ passwordChangedAt: new Date("2026-01-01"), revokedSessions: [] }, undefined)).toBe(true);
  });

  it("does not revoke a token stamped with exactly the current passwordChangedAt", () => {
    const changedAt = new Date("2026-01-01T12:00:00.000Z");
    expect(isSessionRevoked({ passwordChangedAt: changedAt, revokedSessions: [] }, changedAt.getTime())).toBe(false);
  });

  it("revokes a token stamped with an older passwordChangedAt than the row now has", () => {
    const oldChange = new Date("2026-01-01T12:00:00.000Z").getTime();
    const newChange = new Date("2026-02-01T12:00:00.000Z");
    expect(isSessionRevoked({ passwordChangedAt: newChange, revokedSessions: [] }, oldChange)).toBe(true);
  });

  it("does not revoke a token stamped after the row's current value (should not happen, but not a revocation)", () => {
    const rowChange = new Date("2026-01-01T12:00:00.000Z");
    const futureToken = new Date("2026-02-01T12:00:00.000Z").getTime();
    expect(isSessionRevoked({ passwordChangedAt: rowChange, revokedSessions: [] }, futureToken)).toBe(false);
  });

  it("exposes the redirect paths session.ts and the sign-out route agree on", () => {
    expect(SESSION_EXPIRED_PATH).toBe("/session-expired");
    expect(SESSION_EXPIRED_LOGIN_PATH).toBe("/login?expired=password");
  });

  it("revokes a logged-out session even though the password never changed", () => {
    expect(isSessionRevoked({ passwordChangedAt: null, revokedSessions: [{ id: "s1" }] }, null)).toBe(true);
  });
});

describe("sessionIdOf", () => {
  it("prefers the id stamped at sign-in, which survives renewals", () => {
    expect(sessionIdOf({ sid: "s1", jti: "j1" })).toBe("s1");
  });

  it("falls back to the jti of a token issued before BUG-7", () => {
    expect(sessionIdOf({ jti: "j1" })).toBe("j1");
  });

  it("is undefined when the token has neither", () => {
    expect(sessionIdOf({})).toBeUndefined();
  });
});

describe("revocationSelect", () => {
  it("asks for this session's row only", () => {
    expect(revocationSelect("s1").revokedSessions.where).toEqual({ id: "s1" });
  });

  // Prisma ignores an undefined filter, so this would match every session the
  // user ever logged out of and sign them out of this one too.
  it("never passes Prisma an undefined id", () => {
    expect(revocationSelect(undefined).revokedSessions.where).toEqual({ id: "" });
  });
});

describe("signedOutPath", () => {
  it("explains a password change, but not a logout", () => {
    expect(signedOutPath({ passwordChangedAt: new Date(), revokedSessions: [] })).toBe(SESSION_EXPIRED_LOGIN_PATH);
    expect(signedOutPath(null)).toBe(SESSION_EXPIRED_LOGIN_PATH);
    expect(signedOutPath({ passwordChangedAt: null, revokedSessions: [{ id: "s1" }] })).toBe("/login");
  });
});
