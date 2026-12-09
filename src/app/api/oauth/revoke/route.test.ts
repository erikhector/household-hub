// MCP-2: token revocation (POST /api/oauth/revoke). Prisma is mocked.
import { afterEach, describe, expect, it, vi } from "vitest";

const { deleteManyMock } = vi.hoisted(() => ({ deleteManyMock: vi.fn(async () => ({ count: 1 })) }));

vi.mock("@/lib/prisma", () => ({ prisma: { agentToken: { deleteMany: deleteManyMock } } }));
vi.mock("@/lib/report-error", () => ({ reportError: vi.fn() }));

const { POST } = await import("@/app/api/oauth/revoke/route");
const { _resetRateLimitsForTests } = await import("@/lib/rate-limit");
const { hashAgentToken } = await import("@/lib/agent-tokens");

function revoke(params: Record<string, string>) {
  return POST(
    new Request("https://squirrel.example/api/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    }),
  );
}

afterEach(() => {
  vi.clearAllMocks();
  _resetRateLimitsForTests();
});

describe("POST /api/oauth/revoke", () => {
  it("ends the grant either token belongs to, only for the client it was issued to", async () => {
    const response = await revoke({ token: "sqr_whatever", client_id: "client1" });
    expect(response.status).toBe(200);
    const hash = hashAgentToken("sqr_whatever");
    expect(deleteManyMock).toHaveBeenCalledWith({
      where: { clientId: "client1", OR: [{ tokenHash: hash }, { refreshTokenHash: hash }] },
    });
  });

  it("answers 200 even when nothing matched", async () => {
    deleteManyMock.mockResolvedValueOnce({ count: 0 });
    expect((await revoke({ token: "unknown", client_id: "client1" })).status).toBe(200);
  });

  it("needs the token and the client id", async () => {
    expect((await revoke({ client_id: "client1" })).status).toBe(400);
    expect((await revoke({ token: "t" })).status).toBe(401);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });
});
