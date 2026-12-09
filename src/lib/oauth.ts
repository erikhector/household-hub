import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { absoluteAppUrl, configuredAppUrl } from "@/lib/app-url";
import { hashAgentToken } from "@/lib/agent-tokens";

// MCP-2: OAuth 2.1 for remote MCP connectors (claude.ai's and ChatGPT's
// custom connectors), which can't be given a bearer header to paste. Squirrel
// is both the protected resource (/api/mcp) and its own authorization
// server, following the MCP authorization spec the installed SDK targets
// (2025-11-25): protected resource metadata (RFC 9728), authorization server
// metadata (RFC 8414), dynamic client registration (RFC 7591), the
// authorization code grant with PKCE S256 only, and refresh tokens with
// rotation. See REQUIREMENTS.md's "MCP server", "OAuth for connectors".
//
// The pieces:
// - /.well-known/oauth-protected-resource[/api/mcp] and
//   /.well-known/oauth-authorization-server: the metadata below.
// - POST /api/oauth/register: a public client (no secret) registers its
//   name and redirect URIs.
// - /oauth/authorize: the consent page, where a signed-in member allows the
//   client to act as them in their active household. Allow stores a
//   one-time code (hashed) and sends the browser back with it.
// - POST /api/oauth/token: trades the code (with its PKCE verifier) for an
//   access token that is an AgentToken row, so the Profile page lists it
//   and revoking it there ends it, and everything MCP-1 checks per request
//   (membership, password change, rate limit) applies unchanged.
// - POST /api/oauth/revoke: lets a client end its own grant (RFC 7009).

/** How long an OAuth access token lives; the client refreshes it after. */
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
/**
 * A connector that hasn't refreshed for this long has to be connected again.
 * Each refresh restarts the clock, so one in regular use never lapses.
 */
export const OAUTH_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** An authorization code must be traded within this long (RFC 6749 says ≤ 10 min). */
export const OAUTH_CODE_TTL_MS = 10 * 60 * 1000;
/**
 * A replayed old refresh token normally ends the grant (it means the token
 * was copied). Within this long of the refresh that replaced it, it's only
 * refused: a client that sent the same refresh twice at once, or retried
 * after losing the answer, mustn't lose its connection over it.
 */
export const REFRESH_REUSE_GRACE_MS = 60 * 1000;

// Secrets are "<prefix>" + 32 random bytes in base64url, like MCP-1's
// tokens, so each kind is recognisable in a log and checked for shape
// before any lookup. Access tokens use MCP-1's own generator ("sqr_").
const SECRET_BODY = "[A-Za-z0-9_-]{43}";
const CODE_PREFIX = "sqc_";
const REFRESH_PREFIX = "sqrr_";
const CODE_PATTERN = new RegExp(`^${CODE_PREFIX}${SECRET_BODY}$`);
const REFRESH_PATTERN = new RegExp(`^${REFRESH_PREFIX}${SECRET_BODY}$`);

function generateSecret(prefix: string): { value: string; hash: string } {
  const value = prefix + randomBytes(32).toString("base64url");
  return { value, hash: hashAgentToken(value) };
}

export function generateAuthorizationCode() {
  return generateSecret(CODE_PREFIX);
}

export function generateRefreshToken() {
  return generateSecret(REFRESH_PREFIX);
}

export function isWellFormedCode(value: string): boolean {
  return CODE_PATTERN.test(value);
}

export function isWellFormedRefreshToken(value: string): boolean {
  return REFRESH_PATTERN.test(value);
}

export function generateClientId(): string {
  return randomUUID();
}

// ---------------------------------------------------------------------------
// URLs and metadata

/**
 * The app's own origin, which is the OAuth issuer, or null when OAuth can't
 * be offered. In production it must be the deployer's APP_URL: every URL in
 * the metadata, and the `iss` sent back with a code, would otherwise come
 * from the request's Host header, which any caller can set (see
 * absoluteAppUrl). Outside production the header guess keeps `npm run dev`
 * working with no setup.
 */
export async function oauthIssuer(): Promise<string | null> {
  const configured = configuredAppUrl();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") return null;
  return absoluteAppUrl("");
}

export type OAuthUrls = {
  issuer: string;
  resource: string;
  resourceMetadata: string;
  authorize: string;
  token: string;
  register: string;
  revoke: string;
};

export async function oauthUrls(): Promise<OAuthUrls | null> {
  const issuer = await oauthIssuer();
  if (!issuer) return null;
  return {
    issuer,
    resource: `${issuer}/api/mcp`,
    // The path-suffixed form (RFC 9728 §3.1), which names the resource it
    // describes; the bare /.well-known/oauth-protected-resource answers too.
    resourceMetadata: `${issuer}/.well-known/oauth-protected-resource/api/mcp`,
    authorize: `${issuer}/oauth/authorize`,
    token: `${issuer}/api/oauth/token`,
    register: `${issuer}/api/oauth/register`,
    revoke: `${issuer}/api/oauth/revoke`,
  };
}

/** RFC 9728 protected resource metadata for /api/mcp. */
export function protectedResourceMetadata(urls: OAuthUrls) {
  return {
    resource: urls.resource,
    authorization_servers: [urls.issuer],
    bearer_methods_supported: ["header"],
    resource_name: "Squirrel",
  };
}

/** RFC 8414 authorization server metadata. */
export function authorizationServerMetadata(urls: OAuthUrls) {
  return {
    issuer: urls.issuer,
    authorization_endpoint: urls.authorize,
    token_endpoint: urls.token,
    registration_endpoint: urls.register,
    revocation_endpoint: urls.revoke,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    // RFC 9207: the code comes back with `iss`, so a client talking to
    // several servers can tell which one answered.
    authorization_response_iss_parameter_supported: true,
  };
}

/**
 * True when a client's `resource` (RFC 8707) names /api/mcp. Absent is fine:
 * the spec says clients send it, but this server has one resource, so a
 * token can't be meant for anything else. A trailing slash is tolerated.
 */
export function resourceMatches(resource: string | null | undefined, urls: OAuthUrls): boolean {
  if (resource === undefined || resource === null || resource === "") return true;
  return resource.replace(/\/+$/, "") === urls.resource;
}

// ---------------------------------------------------------------------------
// Client registration

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_LENGTH = 512;
const MAX_CLIENT_NAME_LENGTH = 100;

/**
 * A redirect URI a client may register: https anywhere, or http only on
 * this machine (desktop MCP clients listen on a loopback port). No fragment
 * (RFC 6749 §3.1.2) and no user:password part, so the URI the consent page
 * shows is the one the browser goes to.
 */
export function isAllowedRedirectUri(value: string): boolean {
  if (value.length > MAX_REDIRECT_URI_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || value.includes("#") || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * The client's own name, as the consent page and the Profile list show it.
 * Control characters become spaces and runs of whitespace collapse, so a
 * name can't fake extra lines. Format characters (\p{Cf}: right-to-left
 * overrides, zero-width spaces and joiners) are removed outright, so a
 * name can't reorder or hide text on the consent page and the Profile list.
 */
function cleanClientName(value: string): string {
  return value.replace(/\p{Cf}/gu, "").replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
}

/**
 * The RFC 7591 fields this server reads. Anything else a client sends
 * (logo_uri, client_uri, contacts, …) is ignored and not stored, so the
 * consent page never shows or links to something a stranger supplied
 * beyond a short name. `token_endpoint_auth_method` may be anything: every
 * client is registered as public ("none"), and the response says so, which
 * RFC 7591 §3.2.1 lets a server do.
 */
export const clientRegistrationSchema = z.object({
  redirect_uris: z
    .array(z.string())
    .min(1, "redirect_uris is required")
    .max(MAX_REDIRECT_URIS, `At most ${MAX_REDIRECT_URIS} redirect_uris`)
    .refine((uris) => uris.every(isAllowedRedirectUri), {
      message: "Each redirect URI must be https, or http on localhost, with no fragment",
    }),
  client_name: z
    .string()
    .optional()
    .transform((name) => cleanClientName(name ?? ""))
    .refine((name) => name.length <= MAX_CLIENT_NAME_LENGTH, {
      message: `client_name must be at most ${MAX_CLIENT_NAME_LENGTH} characters`,
    }),
  grant_types: z
    .array(z.string())
    .optional()
    .refine((types) => !types || types.every((t) => t === "authorization_code" || t === "refresh_token"), {
      message: "Only the authorization_code and refresh_token grants are supported",
    }),
  response_types: z
    .array(z.string())
    .optional()
    .refine((types) => !types || types.every((t) => t === "code"), {
      message: "Only the code response type is supported",
    }),
});

// ---------------------------------------------------------------------------
// PKCE

// RFC 7636 §4.1: 43–128 characters of the unreserved set.
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
// base64url of a SHA-256 digest, unpadded.
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function isWellFormedChallenge(value: string): boolean {
  return CHALLENGE_PATTERN.test(value);
}

/** S256: base64url(SHA-256(verifier)). */
export function pkceChallengeFor(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** True when `verifier` is well formed and hashes to `challenge` (constant time). */
export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!VERIFIER_PATTERN.test(verifier) || !CHALLENGE_PATTERN.test(challenge)) return false;
  const expected = Buffer.from(pkceChallengeFor(verifier));
  const actual = Buffer.from(challenge);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// ---------------------------------------------------------------------------
// The authorization request

const MAX_STATE_LENGTH = 1024;
const MAX_CLIENT_ID_LENGTH = 100;

export type AuthorizeParams = {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  state?: string;
  resource?: string;
  scope?: string;
};

/** The query parameters the consent page reads, carried through login and the form. */
export const AUTHORIZE_PARAM_NAMES = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "resource",
  "scope",
] as const satisfies readonly (keyof AuthorizeParams)[];

export type AuthorizeValidation =
  // Unknown client or a redirect URI it didn't register: shown on the page,
  // never sent anywhere, since the redirect URI can't be trusted
  // (RFC 6749 §4.1.2.1).
  | { kind: "fatal" }
  // Anything else wrong goes back to the client's (verified) redirect URI.
  | { kind: "redirect"; url: string }
  | {
      kind: "ok";
      client: { id: string; name: string };
      redirectUri: string;
      state: string | undefined;
      codeChallenge: string;
      resource: string | null;
    };

/**
 * Validates an authorization request, from the consent page's query string
 * or from its form when the user answers. A parameter given twice arrives as
 * undefined from the caller (RFC 6749 §3.1 forbids repeats), so it fails
 * like a missing one.
 */
export async function validateAuthorizeRequest(
  params: AuthorizeParams,
  urls: OAuthUrls,
): Promise<AuthorizeValidation> {
  const clientId = params.client_id;
  if (!clientId || clientId.length > MAX_CLIENT_ID_LENGTH) return { kind: "fatal" };
  const client = await prisma.oAuthClient.findUnique({
    where: { id: clientId },
    select: { id: true, name: true, redirectUris: true },
  });
  if (!client) return { kind: "fatal" };

  // Exact string match against what the client registered (OAuth 2.1
  // §4.1.1): no prefix or pattern matching, which is how open redirects
  // creep in.
  const redirectUri = params.redirect_uri;
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) return { kind: "fatal" };

  const state = params.state;
  const fail = (error: string, description: string): AuthorizeValidation => ({
    kind: "redirect",
    url: authorizationRedirect(redirectUri, urls, {
      error,
      error_description: description,
      state: state && state.length <= MAX_STATE_LENGTH ? state : undefined,
    }),
  });

  if (state !== undefined && state.length > MAX_STATE_LENGTH) return fail("invalid_request", "state is too long");
  if (params.response_type !== "code") {
    return fail("unsupported_response_type", "Only response_type=code is supported");
  }
  if (!params.code_challenge || !isWellFormedChallenge(params.code_challenge)) {
    return fail("invalid_request", "A PKCE code_challenge is required");
  }
  if (params.code_challenge_method !== "S256") {
    return fail("invalid_request", "code_challenge_method must be S256");
  }
  if (!resourceMatches(params.resource, urls)) {
    return fail("invalid_target", "This server only issues tokens for its own MCP endpoint");
  }
  // `scope` is accepted and ignored: a token can do what its user can do in
  // the household, as a personal access token can.

  return {
    kind: "ok",
    client: { id: client.id, name: client.name },
    redirectUri,
    state,
    codeChallenge: params.code_challenge,
    resource: params.resource ? urls.resource : null,
  };
}

/** The answer to a Deny on the consent page (RFC 6749 §4.1.2.1). */
export function deniedRedirect(redirectUri: string, urls: OAuthUrls, state: string | undefined): string {
  return authorizationRedirect(redirectUri, urls, {
    error: "access_denied",
    error_description: "The user denied access",
    state,
  });
}

/**
 * How many of the user's tokens count against MAX_AGENT_TOKENS_PER_USER if
 * this client is connected to this household: a reconnect replaces the
 * client's earlier grant there (see /api/oauth/token), so that one doesn't.
 */
export async function tokensCountingTowardLimit(userId: string, clientId: string, householdId: string) {
  const [all, replaced] = await Promise.all([
    prisma.agentToken.count({ where: { userId } }),
    prisma.agentToken.count({ where: { userId, clientId, householdId } }),
  ]);
  return all - replaced;
}

/**
 * The client's redirect URI with the answer added to its query (keeping any
 * query it registered), plus `iss` (RFC 9207). Undefined values are left out.
 */
export function authorizationRedirect(
  redirectUri: string,
  urls: OAuthUrls,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  url.searchParams.set("iss", urls.issuer);
  return url.toString();
}

// ---------------------------------------------------------------------------
// HTTP helpers for the route handlers

/**
 * The calling IP, for rate limits on endpoints anyone can call. On Vercel
 * (this app's host) the platform sets x-forwarded-for itself, so its first
 * entry is the client; elsewhere a caller could forge it, which is why the
 * registration endpoint also has a global limit.
 */
export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip")?.trim() || "unknown";
}

// Connectors in a browser (an MCP inspector, say) read the metadata and call
// these endpoints cross-origin. No cookie is involved anywhere in them, so
// any origin may.
export const OAUTH_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

export function corsPreflight(): Response {
  return new Response(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}

// A token, revocation or registration request is well under 1 KB; reading
// stops at this size and the request is refused, so a huge body can't be
// used to tie up memory on an endpoint anyone can call.
const MAX_BODY_BYTES = 16 * 1024;

/**
 * The request body as text, or null once it passes MAX_BODY_BYTES (read in
 * chunks and abandoned there, not buffered whole first).
 */
export async function readCappedBody(request: Request): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** A JSON answer from a token-handling endpoint: never cached (RFC 6749 §5.1). */
export function oauthJson(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { ...OAUTH_CORS_HEADERS, "Cache-Control": "no-store", Pragma: "no-cache", ...headers },
  });
}

/** An RFC 6749 §5.2 error. */
export function oauthError(error: string, description: string, status = 400, headers: Record<string, string> = {}) {
  return oauthJson({ error, error_description: description }, status, headers);
}

/**
 * The form parameters of a token or revocation request. A parameter sent
 * twice comes back as null, which callers refuse (RFC 6749 §3.2). Null
 * for a body far larger than any real request, which isn't parsed.
 */
export async function readFormParams(request: Request): Promise<Map<string, string | null> | null> {
  const text = await readCappedBody(request);
  if (text === null) return null;
  const params = new URLSearchParams(text);
  const result = new Map<string, string | null>();
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    result.set(key, values.length === 1 ? values[0] : null);
  }
  return result;
}
