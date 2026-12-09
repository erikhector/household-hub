import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { reportError } from "@/lib/report-error";
import { generateAgentToken, hashAgentToken, MAX_AGENT_TOKENS_PER_USER } from "@/lib/agent-tokens";
import {
  clientIp,
  corsPreflight,
  generateRefreshToken,
  isWellFormedCode,
  isWellFormedRefreshToken,
  OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  OAUTH_REFRESH_TOKEN_TTL_MS,
  oauthError,
  oauthJson,
  oauthUrls,
  readFormParams,
  REFRESH_REUSE_GRACE_MS,
  resourceMatches,
  verifyPkce,
} from "@/lib/oauth";

// MCP-2: the token endpoint (RFC 6749 §3.2, OAuth 2.1). Public clients
// only: a client identifies itself with client_id and proves it started the
// flow with the PKCE verifier; any client_secret sent is ignored, since
// none was ever issued.
//
// - authorization_code: trades a code from the consent page for a new
//   AgentToken row (the grant) holding a 1-hour access token and a refresh
//   token. The code is marked used before anything else is checked, so it
//   works once even when two requests race, and a wrong verifier burns it.
//   A second attempt to trade a used code ends the grant it became
//   (OAuth 2.1 §4.1.3): whoever is replaying it has a copy.
// - refresh_token: replaces both tokens of the grant (rotation). A replayed
//   refresh token from before the last rotation ends the grant.
//
// Both re-check what a token request mustn't skip: the user is still a
// member of the household and hasn't changed password since consenting.

// Per IP: a client refreshes once an hour, so this only bites a flood.
const TOKEN_RATE_LIMIT = 60;
const TOKEN_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

type Params = Map<string, string | null>;

function invalidGrant(description: string) {
  return oauthError("invalid_grant", description);
}

/** Whether `userId` may still act in `householdId` with a grant consented to at `since`. */
async function stillAllowed(userId: string, householdId: string, since: Date): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordChangedAt: true, memberships: { where: { householdId }, select: { id: true } } },
  });
  if (!user || user.memberships.length === 0) return false;
  return !(user.passwordChangedAt && user.passwordChangedAt > since);
}

function tokenResponse(accessToken: string, refreshToken: string) {
  return oauthJson({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
  });
}

function newTokenPair(now: Date) {
  const access = generateAgentToken();
  const refresh = generateRefreshToken();
  return {
    access,
    refresh,
    data: {
      tokenHash: access.tokenHash,
      prefix: access.prefix,
      expiresAt: new Date(now.getTime() + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000),
      refreshTokenHash: refresh.hash,
      refreshExpiresAt: new Date(now.getTime() + OAUTH_REFRESH_TOKEN_TTL_MS),
    },
  };
}

async function authorizationCodeGrant(params: Params, clientId: string) {
  const code = params.get("code");
  const verifier = params.get("code_verifier");
  const redirectUri = params.get("redirect_uri");
  if (!code || !verifier || !redirectUri) {
    return oauthError("invalid_request", "code, code_verifier and redirect_uri are required");
  }
  if (!isWellFormedCode(code)) return invalidGrant("The authorization code is invalid or has expired");

  const row = await prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash: hashAgentToken(code) } });
  if (!row) return invalidGrant("The authorization code is invalid or has expired");
  if (row.usedAt) {
    if (row.agentTokenId) await prisma.agentToken.deleteMany({ where: { id: row.agentTokenId } });
    return invalidGrant("The authorization code is invalid or has expired");
  }
  const now = new Date();
  // Single use: whoever marks it used gets to use it. The loser of a race
  // between two exchanges is only refused: the winner's grant may not exist
  // yet to end.
  const { count } = await prisma.oAuthAuthorizationCode.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: now },
  });
  if (count === 0) return invalidGrant("The authorization code is invalid or has expired");

  if (row.expiresAt <= now) return invalidGrant("The authorization code is invalid or has expired");
  if (row.clientId !== clientId) return invalidGrant("The authorization code was issued to another client");
  if (row.redirectUri !== redirectUri) return invalidGrant("redirect_uri doesn't match the authorization request");
  if (!verifyPkce(verifier, row.codeChallenge)) return invalidGrant("code_verifier doesn't match the code_challenge");
  if (!(await stillAllowed(row.userId, row.householdId, row.createdAt))) {
    return invalidGrant("You no longer have access to that household");
  }

  const client = await prisma.oAuthClient.findUnique({ where: { id: clientId }, select: { name: true } });
  if (!client) return invalidGrant("Unknown client");

  const pair = newTokenPair(now);
  const created = await prisma.$transaction(async (tx) => {
    // One exchange per user at a time, so two racing ones can't both pass
    // the per-user limit below (read committed lets both count first).
    // Released when the transaction ends.
    await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${row.userId}))) AS locked`;
    // Connecting the same client to the same household again replaces its
    // earlier grant rather than adding one, so reconnecting a connector
    // doesn't eat into the per-user limit.
    await tx.agentToken.deleteMany({
      where: { userId: row.userId, householdId: row.householdId, clientId },
    });
    const count = await tx.agentToken.count({ where: { userId: row.userId } });
    if (count >= MAX_AGENT_TOKENS_PER_USER) return false;
    const grant = await tx.agentToken.create({
      data: {
        userId: row.userId,
        householdId: row.householdId,
        clientId,
        name: client.name,
        timeZone: row.timeZone,
        ...pair.data,
      },
      select: { id: true },
    });
    await tx.oAuthAuthorizationCode.update({ where: { id: row.id }, data: { agentTokenId: grant.id } });
    return true;
  });
  if (!created) {
    return invalidGrant(
      `You already have ${MAX_AGENT_TOKENS_PER_USER} assistant connections. Revoke one on your Squirrel profile page first.`,
    );
  }
  return tokenResponse(pair.access.token, pair.refresh.value);
}

async function refreshTokenGrant(params: Params, clientId: string) {
  const refreshToken = params.get("refresh_token");
  if (!refreshToken) return oauthError("invalid_request", "refresh_token is required");
  const invalid = () => invalidGrant("The refresh token is invalid or has expired");
  if (!isWellFormedRefreshToken(refreshToken)) return invalid();

  const hash = hashAgentToken(refreshToken);
  const now = new Date();
  const row = await prisma.agentToken.findUnique({
    where: { refreshTokenHash: hash },
    select: { id: true, clientId: true, userId: true, householdId: true, createdAt: true, refreshExpiresAt: true },
  });

  if (!row) {
    // An old refresh token, already traded for a newer one. Someone else
    // holds a copy of it (or of the newer one): end the grant, unless the
    // client itself is just repeating a refresh it made a moment ago.
    const replaced = await prisma.agentToken.findUnique({
      where: { previousRefreshTokenHash: hash },
      select: { id: true, clientId: true, expiresAt: true },
    });
    if (replaced && replaced.clientId === clientId) {
      const rotatedAt = (replaced.expiresAt?.getTime() ?? 0) - OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000;
      if (now.getTime() - rotatedAt > REFRESH_REUSE_GRACE_MS) {
        await prisma.agentToken.deleteMany({ where: { id: replaced.id } });
      }
    }
    return invalid();
  }

  if (row.clientId !== clientId) return invalid();
  if (!row.refreshExpiresAt || row.refreshExpiresAt <= now || !(await stillAllowed(row.userId, row.householdId, row.createdAt))) {
    await prisma.agentToken.deleteMany({ where: { id: row.id } });
    return invalid();
  }

  const pair = newTokenPair(now);
  // Compare-and-swap on the refresh token, so two refreshes racing with the
  // same token can't both succeed.
  const { count } = await prisma.agentToken.updateMany({
    where: { id: row.id, refreshTokenHash: hash },
    data: { ...pair.data, previousRefreshTokenHash: hash },
  });
  if (count === 0) return invalid();
  return tokenResponse(pair.access.token, pair.refresh.value);
}

export async function POST(request: Request) {
  const urls = await oauthUrls();
  if (!urls) return oauthError("temporarily_unavailable", "OAuth isn't set up on this server.", 503);

  if (!(await checkRateLimit(`oauth-token:${clientIp(request)}`, TOKEN_RATE_LIMIT, TOKEN_RATE_LIMIT_WINDOW_MS))) {
    return oauthError("too_many_requests", "Too many token requests. Try again later.", 429, { "Retry-After": "600" });
  }

  const params = await readFormParams(request);
  if (!params) return oauthError("invalid_request", "The request is too large");
  if ([...params.values()].some((value) => value === null)) {
    return oauthError("invalid_request", "A parameter was sent more than once");
  }

  const clientId = params.get("client_id");
  if (!clientId) return oauthError("invalid_client", "client_id is required", 401);
  // RFC 8707: the one resource this server issues tokens for.
  if (!resourceMatches(params.get("resource"), urls)) {
    return oauthError("invalid_target", "This server only issues tokens for its own MCP endpoint");
  }

  try {
    switch (params.get("grant_type")) {
      case "authorization_code":
        return await authorizationCodeGrant(params, clientId);
      case "refresh_token":
        return await refreshTokenGrant(params, clientId);
      default:
        return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token");
    }
  } catch (error) {
    reportError("OAuth token request failed", error);
    return oauthError("server_error", "Something went wrong. Try again.", 500);
  }
}

export function OPTIONS() {
  return corsPreflight();
}
