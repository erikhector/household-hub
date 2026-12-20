// MCP-1: the /api/mcp endpoint. Covers the bearer-token gate and rate limit,
// and one real round trip through the MCP SDK to check the tools run as the
// token's user and household (the identity must survive the SDK's async
// handling). Prisma and Auth.js are mocked; no database.
import { afterEach, describe, expect, it, vi } from "vitest";

const { agentTokenFindUniqueMock, userFindUniqueMock, memberFindManyMock, shoppingListFindFirstMock, authMock } = vi.hoisted(() => ({
  shoppingListFindFirstMock: vi.fn(),
  agentTokenFindUniqueMock: vi.fn(),
  userFindUniqueMock: vi.fn(),
  memberFindManyMock: vi.fn(),
  authMock: vi.fn(async () => null),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    agentToken: { findUnique: agentTokenFindUniqueMock, update: vi.fn(async () => ({})) },
    user: { findUnique: userFindUniqueMock },
    householdMember: { findMany: memberFindManyMock },
    shoppingList: { findFirst: shoppingListFindFirstMock },
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: authMock, signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: () => undefined })),
  headers: vi.fn(async () => new Headers()),
}));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<object>()), connection: async () => {} }));

const { POST, GET, DELETE } = await import("@/app/api/mcp/route");
const { _resetRateLimitsForTests } = await import("@/lib/rate-limit");
const { generateAgentToken } = await import("@/lib/agent-tokens");

const { token } = generateAgentToken();

function rpc(body: object, auth: string | null = `Bearer ${token}`, extraHeaders: Record<string, string> = {}) {
  return POST(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        ...(auth ? { Authorization: auth } : {}),
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
    }),
  );
}

function knownToken() {
  agentTokenFindUniqueMock.mockResolvedValue({
    id: "tok1",
    userId: "user1",
    householdId: "h2",
    timeZone: "Europe/Stockholm",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    lastUsedAt: new Date(),
  });
}

afterEach(() => {
  vi.clearAllMocks();
  _resetRateLimitsForTests();
});

describe("POST /api/mcp", () => {
  it("401s without a bearer token, even with a browser session", async () => {
    authMock.mockResolvedValueOnce({ user: { id: "user1" } } as never);
    const response = await rpc({ method: "tools/list" }, null);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toMatch(/^Bearer/);
    expect(agentTokenFindUniqueMock).not.toHaveBeenCalled();
  });

  it("401s a malformed token without touching the database", async () => {
    expect((await rpc({ method: "tools/list" }, "Bearer nope")).status).toBe(401);
    expect(agentTokenFindUniqueMock).not.toHaveBeenCalled();
  });

  it("401s an unknown or revoked token", async () => {
    agentTokenFindUniqueMock.mockResolvedValue(null);
    expect((await rpc({ method: "tools/list" })).status).toBe(401);
  });

  it("points a 401 at the OAuth metadata when APP_URL is set (MCP-2)", async () => {
    vi.stubEnv("APP_URL", "https://squirrel.example/");
    try {
      const anonymous = await rpc({ method: "tools/list" }, null);
      expect(anonymous.headers.get("WWW-Authenticate")).toBe(
        'Bearer realm="squirrel", resource_metadata="https://squirrel.example/.well-known/oauth-protected-resource/api/mcp"',
      );
      agentTokenFindUniqueMock.mockResolvedValue(null);
      const rejected = await rpc({ method: "tools/list" });
      expect(rejected.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves resource_metadata out in production without APP_URL (MCP-2)", async () => {
    vi.stubEnv("APP_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    try {
      const response = await rpc({ method: "tools/list" }, null);
      expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="squirrel"');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lists the tools for a valid token", async () => {
    knownToken();
    const response = await rpc({ method: "tools/list" });
    expect(response.status).toBe(200);
    const names = (await response.json()).result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(["get_household", "add_shopping_list_items", "add_transaction"]));
  });

  it("answers a client on a protocol newer than the SDK knows (BUG-6)", async () => {
    knownToken();
    const response = await rpc({ method: "tools/list" }, undefined, { "MCP-Protocol-Version": "2026-07-28" });
    expect(response.status).toBe(200);
    const names = (await response.json()).result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(["get_household", "add_shopping_list_items"]));
  });

  it("still 400s an older or malformed protocol version the SDK doesn't know (BUG-6)", async () => {
    knownToken();
    for (const version of ["1999-01-01", "banana"]) {
      const response = await rpc({ method: "tools/list" }, undefined, { "MCP-Protocol-Version": version });
      expect(response.status).toBe(400);
    }
  });

  it("runs a tool as the token's user, in the token's household", async () => {
    knownToken();
    userFindUniqueMock.mockResolvedValue({
      passwordChangedAt: null,
      memberships: [
        { householdId: "h1", role: "OWNER", household: { id: "h1", name: "Other", currencyCode: "SEK", budgetMonthStartDay: 1 } },
        { householdId: "h2", role: "CONTRIBUTOR", household: { id: "h2", name: "Home", currencyCode: "EUR", budgetMonthStartDay: 1 } },
      ],
    });
    memberFindManyMock.mockResolvedValue([
      { id: "m1", userId: "user1", role: "CONTRIBUTOR", user: { displayName: "Ada" } },
    ]);

    const response = await rpc({ method: "tools/call", params: { name: "get_household", arguments: {} } });
    const body = await response.json();
    expect(body.result.isError).toBeUndefined();
    const data = JSON.parse(body.result.content[0].text);
    expect(data.household).toEqual({ name: "Home", currency: "EUR" });
    expect(data.members).toEqual([{ memberId: "m1", name: "Ada", role: "CONTRIBUTOR", isYou: true }]);
    expect(data.timeZone).toBe("Europe/Stockholm");
    expect(memberFindManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: "h2" } }));
    expect(authMock).not.toHaveBeenCalled();
  });

  it("never reads another household's row, whatever id the assistant sends", async () => {
    knownToken();
    userFindUniqueMock.mockResolvedValue({
      passwordChangedAt: null,
      memberships: [
        { householdId: "h1", role: "OWNER", household: { id: "h1", name: "Other", currencyCode: "SEK", budgetMonthStartDay: 1 } },
        { householdId: "h2", role: "OWNER", household: { id: "h2", name: "Home", currencyCode: "EUR", budgetMonthStartDay: 1 } },
      ],
    });
    shoppingListFindFirstMock.mockResolvedValue(null);
    const body = await (
      await rpc({ method: "tools/call", params: { name: "get_shopping_list", arguments: { listId: "list-of-h1" } } })
    ).json();
    expect(shoppingListFindFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "list-of-h1", householdId: "h2" } }),
    );
    expect(body.result.isError).toBe(true);
  });

  it("answers a tool error once the user has left the token's household", async () => {
    knownToken();
    userFindUniqueMock.mockResolvedValue({ passwordChangedAt: null, memberships: [] });
    const body = await (await rpc({ method: "tools/call", params: { name: "get_household", arguments: {} } })).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/no longer a member/);
  });

  it("refuses a JSON-RPC batch, which would carry many calls past the rate limit", async () => {
    knownToken();
    const response = await POST(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
        ]),
      }),
    );
    expect(response.status).toBe(400);
  });

  it("rate-limits a token", async () => {
    knownToken();
    // Every request counts, a refused one too. Batches are refused before a
    // server is built, which keeps 300 of them fast however many tools
    // there are.
    const batch = () =>
      POST(
        new Request("http://localhost/api/mcp", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: "[]",
        }),
      );
    for (let i = 0; i < 300; i++) expect((await batch()).status).toBe(400);
    expect((await rpc({ method: "tools/list" })).status).toBe(429);
  });
});

describe("GET and DELETE /api/mcp", () => {
  it("405: the server is stateless, with no event stream or session to end", async () => {
    expect((await GET()).status).toBe(405);
    expect((await DELETE()).status).toBe(405);
  });
});
