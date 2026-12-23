import { createHash, randomBytes } from "node:crypto";
import { prisma } from "@/lib/prisma";
import type { AgentPrincipal } from "@/lib/agent-context";

// MCP-1: personal access tokens for AI assistants (see AgentToken in
// prisma/schema.prisma and REQUIREMENTS.md's "MCP server").
//
// A token is "sqr_" plus 32 random bytes in base64url: 256 bits, so guessing
// one is hopeless and a fast hash is enough to store it (a slow hash like
// bcrypt protects low-entropy passwords, which these aren't). The prefix
// makes a leaked token easy to recognise in a log or a secret scanner.
const AGENT_TOKEN_PREFIX = "sqr_";
const TOKEN_BYTES = 32;
// How much of the token the profile page shows to tell tokens apart: the
// "sqr_" marker plus 4 random characters. Far too little to help a guess.
const DISPLAY_PREFIX_LENGTH = AGENT_TOKEN_PREFIX.length + 4;
// base64url of 32 bytes is 43 characters.
const TOKEN_PATTERN = /^sqr_[A-Za-z0-9_-]{43}$/;

// A household member can make this many tokens (one per assistant or device
// is the expected use). Caps the rows a compromised session could create.
export const MAX_AGENT_TOKENS_PER_USER = 10;

// "Last used" is a hint for the profile page, not an audit log: writing it on
// every tool call would add a DB write to each one, so it's only refreshed
// when the stored value is older than this.
const LAST_USED_REFRESH_MS = 5 * 60 * 1000;

export function generateAgentToken(): { token: string; tokenHash: string; prefix: string } {
  const token = AGENT_TOKEN_PREFIX + randomBytes(TOKEN_BYTES).toString("base64url");
  return { token, tokenHash: hashAgentToken(token), prefix: token.slice(0, DISPLAY_PREFIX_LENGTH) };
}

export function hashAgentToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** True when `value` has a token's shape: checked before any DB lookup. */
export function isWellFormedAgentToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

/**
 * The bearer token from an Authorization header, or null when the header is
 * missing, isn't "Bearer <token>", or the token isn't well formed.
 */
export function bearerTokenFrom(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match || !isWellFormedAgentToken(match[1])) return null;
  return match[1];
}

/**
 * Looks a token up and returns who it acts as, or null for an unknown token.
 * Whether that user may still act in its household (membership, password
 * change) is checked on every request by requireHousehold()
 * (src/lib/session.ts), not here, so this stays one indexed lookup.
 */
export async function findAgentPrincipal(token: string): Promise<AgentPrincipal | null> {
  const row = await prisma.agentToken.findUnique({
    where: { tokenHash: hashAgentToken(token) },
    select: {
      id: true,
      userId: true,
      householdId: true,
      timeZone: true,
      createdAt: true,
      lastUsedAt: true,
      expiresAt: true,
    },
  });
  if (!row) return null;

  const now = new Date();
  // MCP-2: an OAuth access token lasts an hour, after which the client
  // refreshes it. A personal access token has no expiry.
  if (row.expiresAt && row.expiresAt <= now) return null;
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > LAST_USED_REFRESH_MS) {
    // Best effort: a failed stamp must never fail the request.
    await prisma.agentToken.update({ where: { id: row.id }, data: { lastUsedAt: now } }).catch(() => undefined);
  }

  return {
    tokenId: row.id,
    userId: row.userId,
    householdId: row.householdId,
    timeZone: row.timeZone,
    createdAt: row.createdAt,
  };
}
