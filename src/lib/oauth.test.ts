// MCP-2: the OAuth helpers in src/lib/oauth.ts: redirect URI and
// registration rules, PKCE, the authorization request's validation and the
// URLs every endpoint is built from. Prisma is mocked.
import { afterEach, describe, expect, it, vi } from "vitest";

const { clientFindUniqueMock, tokenCountMock } = vi.hoisted(() => ({
  clientFindUniqueMock: vi.fn(),
  tokenCountMock: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { oAuthClient: { findUnique: clientFindUniqueMock }, agentToken: { count: tokenCountMock } },
}));
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ host: "evil.example" })),
}));

const {
  authorizationRedirect,
  authorizationServerMetadata,
  clientRegistrationSchema,
  generateAuthorizationCode,
  generateRefreshToken,
  isAllowedRedirectUri,
  isWellFormedCode,
  isWellFormedRefreshToken,
  oauthIssuer,
  oauthUrls,
  pkceChallengeFor,
  protectedResourceMetadata,
  readFormParams,
  resourceMatches,
  tokensCountingTowardLimit,
  validateAuthorizeRequest,
  verifyPkce,
} = await import("@/lib/oauth");
const { isWellFormedAgentToken } = await import("@/lib/agent-tokens");

const urls = {
  issuer: "https://squirrel.example",
  resource: "https://squirrel.example/api/mcp",
  resourceMetadata: "https://squirrel.example/.well-known/oauth-protected-resource/api/mcp",
  authorize: "https://squirrel.example/oauth/authorize",
  token: "https://squirrel.example/api/oauth/token",
  register: "https://squirrel.example/api/oauth/register",
  revoke: "https://squirrel.example/api/oauth/revoke",
};

// RFC 7636 appendix B's example pair.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("oauthIssuer / oauthUrls", () => {
  it("uses APP_URL, without a trailing slash, over the Host header", async () => {
    vi.stubEnv("APP_URL", "https://squirrel.example/");
    expect(await oauthUrls()).toEqual(urls);
  });

  it("is off in production without APP_URL, never trusting the Host header", async () => {
    vi.stubEnv("APP_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    expect(await oauthIssuer()).toBeNull();
    expect(await oauthUrls()).toBeNull();
  });

  it("guesses from the Host header only outside production", async () => {
    vi.stubEnv("APP_URL", "");
    expect(await oauthIssuer()).toBe("https://evil.example");
  });
});

describe("metadata", () => {
  it("describes /api/mcp and points at this server", () => {
    expect(protectedResourceMetadata(urls)).toEqual({
      resource: urls.resource,
      authorization_servers: [urls.issuer],
      bearer_methods_supported: ["header"],
      resource_name: "Squirrel",
    });
  });

  it("offers only the code flow, PKCE S256 and public clients", () => {
    const metadata = authorizationServerMetadata(urls);
    expect(metadata.issuer).toBe(urls.issuer);
    expect(metadata.response_types_supported).toEqual(["code"]);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.token_endpoint_auth_methods_supported).toEqual(["none"]);
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(metadata.registration_endpoint).toBe(urls.register);
  });
});

describe("isAllowedRedirectUri", () => {
  it.each([
    "https://claude.ai/api/mcp/auth_callback",
    "https://chatgpt.com/connector_platform_oauth_redirect?x=1",
    "http://localhost:6274/oauth/callback",
    "http://127.0.0.1:33418/callback",
    "http://[::1]:8080/cb",
  ])("allows %s", (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(true);
  });

  it.each([
    "http://claude.ai/callback",
    "http://localhost.evil.example/cb",
    "javascript:alert(1)",
    "cursor://callback",
    "https://example.com/cb#frag",
    "https://user:pass@example.com/cb",
    "not a url",
    `https://example.com/${"a".repeat(600)}`,
  ])("refuses %s", (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(false);
  });
});

describe("clientRegistrationSchema", () => {
  it("keeps a cleaned name and the redirect URIs", () => {
    const parsed = clientRegistrationSchema.parse({
      client_name: "  Claude\n\tconnector\u0000 ",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      token_endpoint_auth_method: "client_secret_post",
      logo_uri: "https://evil.example/logo.png",
    });
    expect(parsed).toEqual({
      client_name: "Claude connector",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
    });
  });

  it("removes format characters that could reorder or hide text", () => {
    const parsed = clientRegistrationSchema.parse({
      client_name: "Squirrel‮ tneitciLi​‍﻿",
      redirect_uris: ["https://a.example/cb"],
    });
    expect(parsed.client_name).toBe("Squirrel tneitciLi");
  });

  it("allows a missing name", () => {
    expect(clientRegistrationSchema.parse({ redirect_uris: ["https://a.example/cb"] }).client_name).toBe("");
  });

  it.each([
    [{}],
    [{ redirect_uris: [] }],
    [{ redirect_uris: ["http://evil.example/cb"] }],
    [{ redirect_uris: Array.from({ length: 6 }, (_, i) => `https://a.example/${i}`) }],
    [{ redirect_uris: ["https://a.example/cb"], client_name: "x".repeat(101) }],
    [{ redirect_uris: ["https://a.example/cb"], grant_types: ["client_credentials"] }],
    [{ redirect_uris: ["https://a.example/cb"], response_types: ["token"] }],
  ])("refuses %j", (body) => {
    expect(clientRegistrationSchema.safeParse(body).success).toBe(false);
  });
});

describe("PKCE", () => {
  it("computes S256 as RFC 7636's example does", () => {
    expect(pkceChallengeFor(VERIFIER)).toBe(CHALLENGE);
    expect(verifyPkce(VERIFIER, CHALLENGE)).toBe(true);
  });

  it("refuses a wrong, short or malformed verifier", () => {
    expect(verifyPkce(VERIFIER.replace("d", "e"), CHALLENGE)).toBe(false);
    expect(verifyPkce("short", pkceChallengeFor("short"))).toBe(false);
    expect(verifyPkce(`${VERIFIER}!`, pkceChallengeFor(`${VERIFIER}!`))).toBe(false);
    expect(verifyPkce(VERIFIER, "not-a-challenge")).toBe(false);
  });
});

describe("secrets", () => {
  it("makes codes and refresh tokens that are recognisable and never pass as each other or as an access token", () => {
    const code = generateAuthorizationCode();
    const refresh = generateRefreshToken();
    expect(isWellFormedCode(code.value)).toBe(true);
    expect(isWellFormedRefreshToken(refresh.value)).toBe(true);
    expect(isWellFormedCode(refresh.value)).toBe(false);
    expect(isWellFormedRefreshToken(code.value)).toBe(false);
    expect(isWellFormedAgentToken(code.value)).toBe(false);
    expect(isWellFormedAgentToken(refresh.value)).toBe(false);
    expect(code.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(code.hash).not.toContain(code.value);
  });
});

describe("resourceMatches", () => {
  it("accepts no resource or /api/mcp, with or without a trailing slash", () => {
    expect(resourceMatches(undefined, urls)).toBe(true);
    expect(resourceMatches(null, urls)).toBe(true);
    expect(resourceMatches("https://squirrel.example/api/mcp", urls)).toBe(true);
    expect(resourceMatches("https://squirrel.example/api/mcp/", urls)).toBe(true);
  });

  it("refuses any other resource", () => {
    expect(resourceMatches("https://squirrel.example", urls)).toBe(false);
    expect(resourceMatches("https://evil.example/api/mcp", urls)).toBe(false);
  });
});

describe("validateAuthorizeRequest", () => {
  const client = { id: "client1", name: "Claude", redirectUris: ["https://claude.ai/cb"] };
  const valid = {
    response_type: "code",
    client_id: "client1",
    redirect_uri: "https://claude.ai/cb",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "xyz",
  };

  function errorOf(result: Awaited<ReturnType<typeof validateAuthorizeRequest>>) {
    if (result.kind !== "redirect") throw new Error(`expected a redirect, got ${result.kind}`);
    const url = new URL(result.url);
    expect(url.origin + url.pathname).toBe("https://claude.ai/cb");
    expect(url.searchParams.get("iss")).toBe(urls.issuer);
    return { error: url.searchParams.get("error"), state: url.searchParams.get("state") };
  }

  it("accepts a complete request", async () => {
    clientFindUniqueMock.mockResolvedValue(client);
    expect(await validateAuthorizeRequest({ ...valid, resource: `${urls.resource}/` }, urls)).toEqual({
      kind: "ok",
      client: { id: "client1", name: "Claude" },
      redirectUri: "https://claude.ai/cb",
      state: "xyz",
      codeChallenge: CHALLENGE,
      resource: urls.resource,
    });
  });

  it("never redirects for an unknown client or an unregistered redirect URI", async () => {
    clientFindUniqueMock.mockResolvedValue(null);
    expect(await validateAuthorizeRequest(valid, urls)).toEqual({ kind: "fatal" });
    expect(await validateAuthorizeRequest({ ...valid, client_id: undefined }, urls)).toEqual({ kind: "fatal" });

    clientFindUniqueMock.mockResolvedValue(client);
    for (const redirect_uri of [undefined, "https://evil.example/cb", "https://claude.ai/cb/", "https://claude.ai/cb?x=1"]) {
      expect(await validateAuthorizeRequest({ ...valid, redirect_uri }, urls)).toEqual({ kind: "fatal" });
    }
  });

  it("sends other problems back to the client with its state", async () => {
    clientFindUniqueMock.mockResolvedValue(client);
    expect(errorOf(await validateAuthorizeRequest({ ...valid, response_type: "token" }, urls))).toEqual({
      error: "unsupported_response_type",
      state: "xyz",
    });
    expect(errorOf(await validateAuthorizeRequest({ ...valid, code_challenge: undefined }, urls)).error).toBe(
      "invalid_request",
    );
    expect(errorOf(await validateAuthorizeRequest({ ...valid, code_challenge_method: "plain" }, urls)).error).toBe(
      "invalid_request",
    );
    expect(errorOf(await validateAuthorizeRequest({ ...valid, code_challenge_method: undefined }, urls)).error).toBe(
      "invalid_request",
    );
    expect(errorOf(await validateAuthorizeRequest({ ...valid, resource: "https://evil.example" }, urls)).error).toBe(
      "invalid_target",
    );
    expect(errorOf(await validateAuthorizeRequest({ ...valid, state: "x".repeat(1025) }, urls))).toEqual({
      error: "invalid_request",
      state: null,
    });
  });
});

describe("authorizationRedirect", () => {
  it("adds the answer and iss to the registered URI's own query", () => {
    const url = new URL(authorizationRedirect("https://a.example/cb?keep=1", urls, { code: "c", state: undefined }));
    expect(url.searchParams.get("keep")).toBe("1");
    expect(url.searchParams.get("code")).toBe("c");
    expect(url.searchParams.has("state")).toBe(false);
    expect(url.searchParams.get("iss")).toBe(urls.issuer);
  });
});

describe("tokensCountingTowardLimit", () => {
  it("leaves out the grant a reconnect would replace", async () => {
    tokenCountMock.mockResolvedValueOnce(7).mockResolvedValueOnce(1);
    expect(await tokensCountingTowardLimit("u", "c", "h")).toBe(6);
    expect(tokenCountMock).toHaveBeenCalledWith({ where: { userId: "u" } });
    expect(tokenCountMock).toHaveBeenCalledWith({ where: { userId: "u", clientId: "c", householdId: "h" } });
  });
});

describe("readFormParams", () => {
  const post = (body: string) => new Request("https://x/", { method: "POST", body });

  it("reads single values and marks repeated ones as null", async () => {
    const params = await readFormParams(post("a=1&b=2&b=3&c=x%3Ay"));
    expect(params?.get("a")).toBe("1");
    expect(params?.get("b")).toBeNull();
    expect(params?.get("c")).toBe("x:y");
  });

  it("refuses an oversized body", async () => {
    expect(await readFormParams(post(`a=${"x".repeat(20_000)}`))).toBeNull();
  });
});
