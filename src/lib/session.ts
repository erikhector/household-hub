import { connection } from "next/server";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { isSessionRevoked, revocationSelect, SESSION_EXPIRED_PATH } from "@/lib/session-revocation";
import { AgentAccessError, getAgentPrincipal, type AgentPrincipal } from "@/lib/agent-context";

export const ACTIVE_HOUSEHOLD_COOKIE = "active_household";

// Where a signed-in user with zero HouseholdMember rows is sent. Deliberately
// outside /dashboard (whose layout calls requireHousehold, so it would loop)
// and not /login: proxy.ts bounces any request carrying a session away from
// /login back to /dashboard, which used to trap these users in an endless
// /dashboard → /login → /dashboard redirect. See REQUIREMENTS.md's
// "Users with no household".
export const NO_HOUSEHOLD_PATH = "/no-household";

// For the personal budget (see AGENTS.md's "Personal hub" work): scoped to
// the signed-in user rather than any household, so unlike requireHousehold
// it doesn't need a membership at all.
//
// Wrapped in React's cache() so repeat calls within the same request (e.g.
// dashboard/layout.tsx and its page.tsx both calling this) reuse one result
// instead of re-querying the DB per call.
//
// Both guards also reject a session issued before the user's last password
// change (SCALE-H) or since logged out (BUG-7), see
// src/lib/session-revocation.ts. That's the one DB read this function does —
// a JWT alone can't know either.
export const requireUserId = cache(async () => {
  // MCP-1: an AI assistant's request carries a verified token, not a cookie.
  const agent = getAgentPrincipal();
  if (agent) return (await requireAgentMembership(agent)).userId;

  // PERF-31: say "per request" before auth(), which can reach
  // crypto.getRandomValues() for a visitor with no session cookie. Next logs
  // that as an unstable value read while prerendering (Cache Components).
  await connection();
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/login");
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: revocationSelect(session.user.sid),
  });
  if (isSessionRevoked(user, session.user.pwdChangedAt)) {
    redirect(SESSION_EXPIRED_PATH);
  }

  return session.user.id;
});

// For the few places that serve signed-in and signed-out visitors alike, and
// so can't use the guards above (they redirect). Same rule: null for a
// revoked session, never the bare auth(), or on a shared device the next
// person would still be treated as the one who logged out (BUG-7).
export const getSignedInUserId = cache(async () => {
  await connection();
  const session = await auth();
  if (!session?.user?.id) return null;

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: revocationSelect(session.user.sid),
  });
  return isSessionRevoked(user, session.user.pwdChangedAt) ? null : session.user.id;
});

// Guard for the NO_HOUSEHOLD_PATH page itself: signed-out visitors go to
// /login as usual, and anyone who does have a household (e.g. they just
// accepted an invite in another tab, or typed the URL) goes back to the
// dashboard instead of seeing a "you have no household" message that isn't
// true.
export async function requireUserWithoutHousehold() {
  const userId = await requireUserId();
  const membershipCount = await prisma.householdMember.count({ where: { userId } });
  if (membershipCount > 0) {
    redirect("/dashboard");
  }
  return userId;
}

export const requireHousehold = cache(async () => {
  const agent = getAgentPrincipal();
  if (agent) return requireAgentMembership(agent);

  // PERF-31: say "per request" before auth(), which can reach
  // crypto.getRandomValues() for a visitor with no session cookie. Next logs
  // that as an unstable value read while prerendering (Cache Components).
  await connection();
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/login");
  }

  // One query for both the revocation check and the memberships, via the
  // User row, so SCALE-H adds no extra round trip to every dashboard
  // request.
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: {
      ...revocationSelect(session.user.sid),
      memberships: {
        include: { household: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (!user || isSessionRevoked(user, session.user.pwdChangedAt)) {
    redirect(SESSION_EXPIRED_PATH);
  }

  const { memberships } = user;
  // Reachable in normal use: removeMemberAction doesn't (and can't
  // sensibly) check whether the removed contributor has another household.
  if (memberships.length === 0) {
    redirect(NO_HOUSEHOLD_PATH);
  }

  const cookieStore = await cookies();
  const activeId = cookieStore.get(ACTIVE_HOUSEHOLD_COOKIE)?.value;
  const active = memberships.find((m) => m.householdId === activeId) ?? memberships[0];

  return {
    userId: session.user.id,
    household: active.household,
    role: active.role,
    households: memberships.map((m) => ({
      id: m.household.id,
      name: m.household.name,
      role: m.role,
      // GAP-13: the Budget page can show a household other than the active
      // one (F1's read-only view), whose amounts must carry *that*
      // household's currency label. Already loaded by the include above.
      currencyCode: m.household.currencyCode,
      // UX-134: likewise, the budget page's month boundaries are the viewed
      // household's own.
      budgetMonthStartDay: m.household.budgetMonthStartDay,
    })),
  };
});

/**
 * MCP-1: requireHousehold() for an AI assistant's request (see
 * src/lib/agent-context.ts). Re-checks on every request what the token was
 * made under, so revoking access anywhere else also ends the token: a
 * password change since it was made ends it (as for a browser session,
 * SCALE-H), and so does leaving or being removed from its household. The
 * household is always the token's own; there's no active-household cookie
 * to switch it, and nothing from the request can pick another.
 *
 * Throws AgentAccessError rather than redirecting: /api/mcp turns that into
 * an error the assistant can show.
 */
async function requireAgentMembership(agent: AgentPrincipal) {
  const user = await prisma.user.findUnique({
    where: { id: agent.userId },
    select: {
      passwordChangedAt: true,
      memberships: {
        include: { household: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!user || (user.passwordChangedAt && user.passwordChangedAt > agent.createdAt)) {
    throw new AgentAccessError("This access token is no longer valid. Create a new one on your Squirrel profile page.");
  }
  const active = user.memberships.find((m) => m.householdId === agent.householdId);
  if (!active) {
    throw new AgentAccessError("You're no longer a member of the household this access token was made for.");
  }
  return {
    userId: agent.userId,
    household: active.household,
    role: active.role,
    households: user.memberships.map((m) => ({
      id: m.household.id,
      name: m.household.name,
      role: m.role,
      currencyCode: m.household.currencyCode,
      budgetMonthStartDay: m.household.budgetMonthStartDay,
    })),
  };
}
