import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { reportError } from "@/lib/report-error";
import {
  clientIp,
  clientRegistrationSchema,
  corsPreflight,
  generateClientId,
  oauthError,
  oauthJson,
  oauthUrls,
  readCappedBody,
} from "@/lib/oauth";

// MCP-2: dynamic client registration (RFC 7591). A connector registers its
// name and redirect URIs before sending the user to the consent page. Anyone
// can call this, so a registration grants nothing by itself (a user still
// has to allow it on the consent page), every client is public (no secret,
// PKCE instead) and only a name and redirect URIs are kept. See
// src/lib/oauth.ts.

// A connector registers once per server, or once per connect at worst, but
// a hosted one (claude.ai, ChatGPT) does so for all its users from a few
// shared egress IPs, so the per-IP limit leaves room for a few hundred
// connects an hour from one of them.
const PER_IP_LIMIT = 300;
const PER_IP_WINDOW_MS = 60 * 60 * 1000;
// Backstop for a caller who rotates IPs or forges x-forwarded-for: caps how
// many rows a flood can add per hour, whoever sends it. Also the ceiling on
// new connections an hour across all connectors.
const GLOBAL_LIMIT = 2000;
const GLOBAL_WINDOW_MS = 60 * 60 * 1000;
// A registration no one ever connected is deleted after this long, so the
// table can't grow without bound from registrations alone. One a user did
// connect is kept, grant or no grant (see OAuthClient.connectedAt).
const UNUSED_CLIENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function POST(request: Request) {
  const urls = await oauthUrls();
  if (!urls) return oauthError("temporarily_unavailable", "OAuth isn't set up on this server.", 503);

  if (
    !(await checkRateLimit(`oauth-register:${clientIp(request)}`, PER_IP_LIMIT, PER_IP_WINDOW_MS)) ||
    !(await checkRateLimit("oauth-register", GLOBAL_LIMIT, GLOBAL_WINDOW_MS))
  ) {
    return oauthError("too_many_requests", "Too many registrations. Try again later.", 429, { "Retry-After": "3600" });
  }

  const text = await readCappedBody(request);
  if (text === null) return oauthError("invalid_client_metadata", "The request body is too large.", 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return oauthError("invalid_client_metadata", "The request body must be a JSON object.");
  }
  const parsed = clientRegistrationSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const redirectProblem = issue?.path[0] === "redirect_uris";
    return oauthError(
      redirectProblem ? "invalid_redirect_uri" : "invalid_client_metadata",
      issue?.message ?? "Invalid client metadata",
    );
  }

  const { redirect_uris: redirectUris, client_name: name } = parsed.data;
  const id = generateClientId();
  const now = new Date();
  try {
    await prisma.oAuthClient.deleteMany({
      where: { createdAt: { lt: new Date(now.getTime() - UNUSED_CLIENT_TTL_MS) }, connectedAt: null },
    });
    await prisma.oAuthClient.create({ data: { id, name, redirectUris, createdAt: now } });
  } catch (error) {
    reportError("OAuth client registration failed", error);
    return oauthError("server_error", "Couldn't register the client. Try again.", 500);
  }

  return oauthJson(
    {
      client_id: id,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: name || undefined,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
  );
}

export function OPTIONS() {
  return corsPreflight();
}
