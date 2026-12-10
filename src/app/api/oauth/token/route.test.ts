// MCP-2: the token endpoint (POST /api/oauth/token): the authorization code
// grant with PKCE, single-use codes and the household re-check, and refresh
// token rotation with replay detection. Prisma is mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  codeFindUnique: vi.fn(),
  codeUpdateMany: vi.fn(),
  clientUpdateMany: vi.fn(),
  codeUpdate: vi.fn(),
  queryRaw: vi.fn(),
  clientFindUnique: vi.fn(),
  userFindUnique: vi.fn(),
  tokenFindUnique: vi.fn(),
  tokenDeleteMany: vi.fn(),
  tokenUpdateMany: vi.fn(),
  tokenCount: vi.fn(),
  tokenCreate: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const oAuthAuthorizationCode = () => ({
    findUnique: mocks.codeFindUnique,
    updateMany: mocks.codeUpdateMany,
    update: mocks.codeUpdate,
  });
  const agentToken = {
    findUnique: mocks.tokenFindUnique,
    deleteMany: mocks.tokenDeleteMany,
    updateMany: mocks.tokenUpdateMany,
    count: mocks.tokenCount,
    create: mocks.tokenCreate,
  };
  return {
    prisma: {
      oAuthAuthorizationCode: oAuthAuthorizationCode(),
      oAuthClient: { findUnique: mocks.clientFindUnique },
      user: { findUnique: mocks.userFindUnique },
      agentToken,
      $transaction: async (fn: (tx: object) => unknown) =>
        fn({
          agentToken,
          oAuthAuthorizationCode: oAuthAuthorizationCode(),
          oAuthClient: { updateMany: mocks.clientUpdateMany },
          $queryRaw: mocks.queryRaw,
        }),
    },
  };
});
vi.mock("@/lib/report-error", () => ({ reportError: vi.fn() }));

const { POST } = await import("@/app/api/oauth/token/route");
const { _resetRateLimitsForTests } = await import("@/lib/rate-limit");
const { hashAgentToken, isWellFormedAgentToken, MAX_AGENT_TOKENS_PER_USER } = await import("@/lib/agent-tokens");
const { generateAuthorizationCode, generateRefreshToken, OAUTH_ACCESS_TOKEN_TTL_SECONDS } = await import("@/lib/oauth");

const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const REDIRECT = "https://claude.ai/cb";
const NOW = new Date("2026-06-01T12:00:00Z");

function token(params: Record<string, string>, extra = "") {
  return POST(
    new Request("https://squirrel.example/api/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString() + extra,
    }),
  );
}

const code = generateAuthorizationCode();
const codeRow = {
  id: "code1",
  codeHash: code.hash,
  clientId: "client1",
  userId: "user1",
  householdId: "h1",
  redirectUri: REDIRECT,
  codeChallenge: CHALLENGE,
  resource: "https://squirrel.example/api/mcp",
  timeZone: "Europe/Stockholm",
  expiresAt: new Date(NOW.getTime() + 5 * 60 * 1000),
  createdAt: new Date(NOW.getTime() - 60 * 1000),
  usedAt: null as Date | null,
  agentTokenId: null as string | null,
};
const exchange = {
  grant_type: "authorization_code",
  client_id: "client1",
  code: code.value,
  code_verifier: VERIFIER,
  redirect_uri: REDIRECT,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("APP_URL", "https://squirrel.example");
  mocks.codeFindUnique.mockResolvedValue(codeRow);
  mocks.codeUpdateMany.mockResolvedValue({ count: 1 });
  mocks.codeUpdate.mockResolvedValue({});
  mocks.queryRaw.mockResolvedValue([]);
  mocks.clientUpdateMany.mockResolvedValue({ count: 1 });
  mocks.clientFindUnique.mockResolvedValue({ name: "Claude" });
  mocks.userFindUnique.mockResolvedValue({ passwordChangedAt: null, memberships: [{ id: "m1" }] });
  mocks.tokenCount.mockResolvedValue(0);
  mocks.tokenCreate.mockResolvedValue({ id: "grant1" });
  mocks.tokenDeleteMany.mockResolvedValue({ count: 0 });
  mocks.tokenUpdateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  _resetRateLimitsForTests();
});

async function expectError(response: Response, error: string, status = 400) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect((await response.json()).error).toBe(error);
}

describe("authorization_code", () => {
  it("issues an access and refresh token pair stored as an AgentToken for the consenting user", async () => {
    const response = await token(exchange);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: OAUTH_ACCESS_TOKEN_TTL_SECONDS });
    expect(isWellFormedAgentToken(body.access_token)).toBe(true);
    expect(body.refresh_token).toMatch(/^sqrr_/);

    // Single use: the code is marked used before the token exists, and
    // remembers the grant it became.
    expect(mocks.codeUpdateMany).toHaveBeenCalledWith({
      where: { id: "code1", usedAt: null },
      data: { usedAt: NOW },
    });
    expect(mocks.codeUpdate).toHaveBeenCalledWith({ where: { id: "code1" }, data: { agentTokenId: "grant1" } });
    // The per-user limit is counted under a lock on the user.
    expect(mocks.queryRaw).toHaveBeenCalled();
    // The registration is marked connected, so it's never pruned as unused.
    expect(mocks.clientUpdateMany).toHaveBeenCalledWith({
      where: { id: "client1", connectedAt: null },
      data: { connectedAt: NOW },
    });
    // A reconnect replaces the same client's grant in that household.
    expect(mocks.tokenDeleteMany).toHaveBeenCalledWith({
      where: { userId: "user1", householdId: "h1", clientId: "client1" },
    });
    expect(mocks.tokenCreate).toHaveBeenCalledWith({
      data: {
        userId: "user1",
        householdId: "h1",
        clientId: "client1",
        name: "Claude",
        timeZone: "Europe/Stockholm",
        tokenHash: hashAgentToken(body.access_token),
        prefix: body.access_token.slice(0, 8),
        expiresAt: new Date(NOW.getTime() + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000),
        refreshTokenHash: hashAgentToken(body.refresh_token),
        refreshExpiresAt: expect.any(Date),
      },
      select: { id: true },
    });
  });

  it("refuses the loser of two racing exchanges", async () => {
    mocks.codeUpdateMany.mockResolvedValue({ count: 0 });
    await expectError(await token(exchange), "invalid_grant");
    expect(mocks.tokenCreate).not.toHaveBeenCalled();
  });

  it("ends the grant a code became when the code is traded again", async () => {
    mocks.codeFindUnique.mockResolvedValue({ ...codeRow, usedAt: NOW, agentTokenId: "grant1" });
    await expectError(await token(exchange), "invalid_grant");
    expect(mocks.tokenDeleteMany).toHaveBeenCalledWith({ where: { id: "grant1" } });
    expect(mocks.codeUpdateMany).not.toHaveBeenCalled();
    expect(mocks.tokenCreate).not.toHaveBeenCalled();
  });

  it("refuses a used code that became no grant without deleting anything", async () => {
    mocks.codeFindUnique.mockResolvedValue({ ...codeRow, usedAt: NOW, agentTokenId: null });
    await expectError(await token(exchange), "invalid_grant");
    expect(mocks.tokenDeleteMany).not.toHaveBeenCalled();
  });

  it("refuses an unknown or malformed code without a lookup for the malformed one", async () => {
    mocks.codeFindUnique.mockResolvedValue(null);
    await expectError(await token(exchange), "invalid_grant");
    mocks.codeFindUnique.mockClear();
    await expectError(await token({ ...exchange, code: "nope" }), "invalid_grant");
    expect(mocks.codeFindUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["a wrong PKCE verifier", { code_verifier: VERIFIER.replace("d", "e") }],
    ["another client", { client_id: "client2" }],
    ["another redirect URI", { redirect_uri: "https://claude.ai/other" }],
  ])("refuses %s, burning the code", async (_label, change) => {
    await expectError(await token({ ...exchange, ...change }), "invalid_grant");
    expect(mocks.codeUpdateMany).toHaveBeenCalled();
    expect(mocks.tokenCreate).not.toHaveBeenCalled();
  });

  it("refuses an expired code", async () => {
    mocks.codeFindUnique.mockResolvedValue({ ...codeRow, expiresAt: new Date(NOW.getTime() - 1) });
    await expectError(await token(exchange), "invalid_grant");
  });

  it("refuses when the user left the household or changed password since consenting", async () => {
    mocks.userFindUnique.mockResolvedValue({ passwordChangedAt: null, memberships: [] });
    await expectError(await token(exchange), "invalid_grant");
    mocks.userFindUnique.mockResolvedValue({ passwordChangedAt: NOW, memberships: [{ id: "m1" }] });
    await expectError(await token(exchange), "invalid_grant");
    expect(mocks.tokenCreate).not.toHaveBeenCalled();
  });

  it("refuses past the per-user token limit", async () => {
    mocks.tokenCount.mockResolvedValue(MAX_AGENT_TOKENS_PER_USER);
    await expectError(await token(exchange), "invalid_grant");
    expect(mocks.tokenCreate).not.toHaveBeenCalled();
  });

  it("refuses missing parameters, repeated ones, another resource and other grant types", async () => {
    await expectError(await token({ ...exchange, code_verifier: "" }), "invalid_request");
    await expectError(await token(exchange, `&code=${code.value}`), "invalid_request");
    await expectError(await token({ ...exchange, resource: "https://evil.example/api/mcp" }), "invalid_target");
    await expectError(await token({ ...exchange, grant_type: "client_credentials" }), "unsupported_grant_type");
    await expectError(await token({ ...exchange, client_id: "" }), "invalid_client", 401);
    expect(mocks.tokenCreate).not.toHaveBeenCalled();
  });
});

describe("refresh_token", () => {
  const refresh = generateRefreshToken();
  const grant = {
    id: "grant1",
    clientId: "client1",
    userId: "user1",
    householdId: "h1",
    createdAt: new Date(NOW.getTime() - 24 * 60 * 60 * 1000),
    refreshExpiresAt: new Date(NOW.getTime() + 24 * 60 * 60 * 1000),
  };
  const params = { grant_type: "refresh_token", client_id: "client1", refresh_token: refresh.value };

  it("rotates both tokens with a compare-and-swap on the old refresh token", async () => {
    mocks.tokenFindUnique.mockResolvedValueOnce(grant);
    const response = await token(params);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.refresh_token).not.toBe(refresh.value);
    expect(mocks.tokenUpdateMany).toHaveBeenCalledWith({
      where: { id: "grant1", refreshTokenHash: refresh.hash },
      data: {
        tokenHash: hashAgentToken(body.access_token),
        prefix: body.access_token.slice(0, 8),
        expiresAt: new Date(NOW.getTime() + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000),
        refreshTokenHash: hashAgentToken(body.refresh_token),
        refreshExpiresAt: expect.any(Date),
        previousRefreshTokenHash: refresh.hash,
      },
    });
  });

  it("refuses the loser of a concurrent refresh", async () => {
    mocks.tokenFindUnique.mockResolvedValueOnce(grant);
    mocks.tokenUpdateMany.mockResolvedValue({ count: 0 });
    await expectError(await token(params), "invalid_grant");
  });

  it("ends the grant when an old refresh token is replayed", async () => {
    mocks.tokenFindUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "grant1",
      clientId: "client1",
      // Rotated ten minutes ago.
      expiresAt: new Date(NOW.getTime() + (OAUTH_ACCESS_TOKEN_TTL_SECONDS - 600) * 1000),
    });
    await expectError(await token(params), "invalid_grant");
    expect(mocks.tokenDeleteMany).toHaveBeenCalledWith({ where: { id: "grant1" } });
  });

  it("only refuses a replay within moments of the rotation (a client's retry)", async () => {
    mocks.tokenFindUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "grant1",
      clientId: "client1",
      expiresAt: new Date(NOW.getTime() + (OAUTH_ACCESS_TOKEN_TTL_SECONDS - 5) * 1000),
    });
    await expectError(await token(params), "invalid_grant");
    expect(mocks.tokenDeleteMany).not.toHaveBeenCalled();
  });

  it("refuses another client's refresh token without ending the grant", async () => {
    mocks.tokenFindUnique.mockResolvedValueOnce({ ...grant, clientId: "client2" });
    await expectError(await token(params), "invalid_grant");
    expect(mocks.tokenUpdateMany).not.toHaveBeenCalled();
    expect(mocks.tokenDeleteMany).not.toHaveBeenCalled();
  });

  it("ends a lapsed grant, or one whose user changed password or left", async () => {
    mocks.tokenFindUnique.mockResolvedValueOnce({ ...grant, refreshExpiresAt: new Date(NOW.getTime() - 1) });
    await expectError(await token(params), "invalid_grant");
    mocks.tokenFindUnique.mockResolvedValueOnce(grant);
    mocks.userFindUnique.mockResolvedValue({ passwordChangedAt: NOW, memberships: [{ id: "m1" }] });
    await expectError(await token(params), "invalid_grant");
    mocks.tokenFindUnique.mockResolvedValueOnce(grant);
    mocks.userFindUnique.mockResolvedValue({ passwordChangedAt: null, memberships: [] });
    await expectError(await token(params), "invalid_grant");
    expect(mocks.tokenDeleteMany).toHaveBeenCalledTimes(3);
    expect(mocks.tokenUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses a malformed refresh token without a lookup", async () => {
    await expectError(await token({ ...params, refresh_token: "sqr_nope" }), "invalid_grant");
    expect(mocks.tokenFindUnique).not.toHaveBeenCalled();
  });
});

describe("rate limits", () => {
  it("refuses an unregistered client_id, and limits those per IP", async () => {
    mocks.clientFindUnique.mockResolvedValue(null);
    await expectError(await token(exchange), "invalid_client", 401);
    for (let i = 0; i < 59; i++) await token(exchange);
    await expectError(await token(exchange), "too_many_requests", 429);
    expect(mocks.codeFindUnique).not.toHaveBeenCalled();
  });

  it("limits retries of one credential, not a connector's other users behind the same IP", async () => {
    mocks.codeFindUnique.mockResolvedValue(null);
    for (let i = 0; i < 10; i++) await token(exchange);
    await expectError(await token(exchange), "too_many_requests", 429);
    // Another user's code, same client and IP: still answered.
    await expectError(await token({ ...exchange, code: generateAuthorizationCode().value }), "invalid_grant");
  });

  it("counts the credential the grant type uses, so a junk code can't dodge a refresh token's limit", async () => {
    const refresh = generateRefreshToken();
    const params = { grant_type: "refresh_token", client_id: "client1", refresh_token: refresh.value };
    mocks.tokenFindUnique.mockResolvedValue(null);
    for (let i = 0; i < 10; i++) {
      await token({ ...params, code: generateAuthorizationCode().value });
    }
    await expectError(
      await token({ ...params, code: generateAuthorizationCode().value }),
      "too_many_requests",
      429,
    );
  });
});
