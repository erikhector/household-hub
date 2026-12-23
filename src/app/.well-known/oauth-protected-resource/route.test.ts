// MCP-2: the OAuth metadata documents (RFC 9728 and RFC 8414), including the
// path-suffixed protected resource form /api/mcp's 401 points at.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<object>()), connection: async () => {} }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers({ host: "evil.example" })) }));

const resource = await import("@/app/.well-known/oauth-protected-resource/route");
const suffixed = await import("@/app/.well-known/oauth-protected-resource/api/mcp/route");
const server = await import("@/app/.well-known/oauth-authorization-server/route");

afterEach(() => vi.unstubAllEnvs());

describe("OAuth metadata", () => {
  it("serves the protected resource metadata at both paths, built from APP_URL", async () => {
    vi.stubEnv("APP_URL", "https://squirrel.example");
    for (const route of [resource, suffixed]) {
      const response = await route.GET();
      expect(response.status).toBe(200);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(await response.json()).toMatchObject({
        resource: "https://squirrel.example/api/mcp",
        authorization_servers: ["https://squirrel.example"],
      });
    }
  });

  it("serves the authorization server metadata", async () => {
    vi.stubEnv("APP_URL", "https://squirrel.example");
    const body = await (await server.GET()).json();
    expect(body).toMatchObject({
      issuer: "https://squirrel.example",
      authorization_endpoint: "https://squirrel.example/oauth/authorize",
      token_endpoint: "https://squirrel.example/api/oauth/token",
      registration_endpoint: "https://squirrel.example/api/oauth/register",
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("404s in production without APP_URL rather than echo the Host header", async () => {
    vi.stubEnv("APP_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    expect((await resource.GET()).status).toBe(404);
    expect((await server.GET()).status).toBe(404);
  });
});
