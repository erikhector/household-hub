// MCP-2: token revocation (POST /api/oauth/revoke). Prisma is mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { deleteManyMock, clientFindUniqueMock } = vi.hoisted(() => ({
  deleteManyMock: vi.fn(),
  clientFindUniqueMock: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { agentToken: { deleteMany: deleteManyMock }, oAuthClient: { findUnique: clientFindUniqueMock } },
}));
vi.mock("@/lib/report-error", () => ({ reportError: vi.fn() }));

const { POST } = await import("@/app/api/oauth/revoke/route");
const { _resetRateLimitsForTests } = await import("@/lib/rate-limit");
const { hashAgentToken } = await import("@/lib/agent-tokens");

function revoke(params: Record<string, string>, ip = "203.0.113.7") {
  return POST(
    new Request("https://squirrel.example/api/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "x-forwarded-for": ip },
      body: new URLSearchParams(params).toString(),
    }),
  );
}

beforeEach(() => {
  deleteManyMock.mockResolvedValue({ count: 1 });
  clientFindUniqueMock.mockResolvedValue({ id: "client1" });
});

afterEach(() => {
  vi.resetAllMocks();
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

describe("rate limits", () => {
  it("lets a connector disconnect many users from one shared IP", async () => {
    // Well past the old per-IP limit of 60: every one is still revoked.
    for (let i = 0; i < 200; i++) {
      expect((await revoke({ token: `sqr_user${i}`, client_id: "client1" })).status).toBe(200);
    }
    expect(deleteManyMock).toHaveBeenCalledTimes(200);
  });

  it("caps a registered client's flood per IP, without refusing it from another IP", async () => {
    for (let i = 0; i < 3000; i++) await revoke({ token: "t", client_id: "client1" });
    expect((await revoke({ token: "t", client_id: "client1" })).status).toBe(429);
    expect((await revoke({ token: "t", client_id: "client1" }, "198.51.100.2")).status).toBe(200);
  });

  it("refuses an unregistered client_id, and limits those per IP", async () => {
    clientFindUniqueMock.mockResolvedValue(null);
    const first = await revoke({ token: "t", client_id: "nobody" });
    expect(first.status).toBe(401);
    expect((await first.json()).error).toBe("invalid_client");
    for (let i = 0; i < 59; i++) await revoke({ token: "t", client_id: "nobody" });
    expect((await revoke({ token: "t", client_id: "nobody" })).status).toBe(429);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });
});
