// MCP-2: dynamic client registration (POST /api/oauth/register). Prisma is
// mocked; the in-memory rate limiter is real and reset between tests.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createMock, deleteManyMock } = vi.hoisted(() => ({
  createMock: vi.fn(async () => ({})),
  deleteManyMock: vi.fn(async () => ({ count: 0 })),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { oAuthClient: { create: createMock, deleteMany: deleteManyMock } },
}));
vi.mock("@/lib/report-error", () => ({ reportError: vi.fn() }));

const { POST, OPTIONS } = await import("@/app/api/oauth/register/route");
const { _resetRateLimitsForTests } = await import("@/lib/rate-limit");

function register(body: unknown, ip = "203.0.113.1") {
  return POST(
    new Request("https://squirrel.example/api/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": `${ip}, 10.0.0.1` },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

beforeEach(() => vi.stubEnv("APP_URL", "https://squirrel.example"));
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  _resetRateLimitsForTests();
});

describe("POST /api/oauth/register", () => {
  it("registers a public client and stores only its name and redirect URIs", async () => {
    const response = await register({
      client_name: "Claude",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      token_endpoint_auth_method: "client_secret_post",
      logo_uri: "https://evil.example/logo.png",
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({
      client_name: "Claude",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    });
    expect(body.client_secret).toBeUndefined();
    expect(body.logo_uri).toBeUndefined();
    expect(createMock).toHaveBeenCalledWith({
      data: {
        id: body.client_id,
        name: "Claude",
        redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
        createdAt: expect.any(Date),
      },
    });
    // Old registrations no one ever connected are cleared on the way.
    expect(deleteManyMock).toHaveBeenCalledWith({
      where: { createdAt: { lt: expect.any(Date) }, connectedAt: null },
    });
  });

  it("never prunes a client a user connected, even once its grant is gone", async () => {
    await register({ redirect_uris: ["https://a.example/cb"] });
    const [[{ where }]] = deleteManyMock.mock.calls as unknown as [[{ where: Record<string, unknown> }]];
    // Only "never connected" decides it, not whether a grant still exists:
    // a revoked, replaced or lapsed grant leaves the cached client_id usable.
    expect(where.connectedAt).toBeNull();
    expect(where).not.toHaveProperty("tokens");
  });

  it("refuses a redirect URI that isn't https or local http", async () => {
    const response = await register({ redirect_uris: ["http://evil.example/cb"] });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_redirect_uri");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("refuses bad metadata and a body that isn't JSON", async () => {
    const tooLong = await register({ redirect_uris: ["https://a.example/cb"], client_name: "x".repeat(101) });
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).error).toBe("invalid_client_metadata");
    expect((await register("not json")).status).toBe(400);
    expect(createMock).not.toHaveBeenCalled();
  });

  it("refuses an oversized body unread", async () => {
    const response = await register({ redirect_uris: ["https://a.example/cb"], client_name: "x".repeat(20_000) });
    expect(response.status).toBe(413);
    expect((await response.json()).error).toBe("invalid_client_metadata");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("rate-limits by IP", async () => {
    for (let i = 0; i < 300; i++) {
      expect((await register({ redirect_uris: ["https://a.example/cb"] })).status).toBe(201);
    }
    const limited = await register({ redirect_uris: ["https://a.example/cb"] });
    expect(limited.status).toBe(429);
    expect((await limited.json()).error).toBe("too_many_requests");
    // Another IP is still let through.
    expect((await register({ redirect_uris: ["https://a.example/cb"] }, "198.51.100.7")).status).toBe(201);
  });

  it("is unavailable in production without APP_URL", async () => {
    vi.stubEnv("APP_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    expect((await register({ redirect_uris: ["https://a.example/cb"] })).status).toBe(503);
    expect(createMock).not.toHaveBeenCalled();
  });

  it("answers a CORS preflight", () => {
    const response = OPTIONS();
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});
