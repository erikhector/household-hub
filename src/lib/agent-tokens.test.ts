// MCP-1: the AI-assistant access tokens (src/lib/agent-tokens.ts): their
// shape, that only a hash is ever looked up, and the throttled "last used"
// stamp. Prisma is mocked (REQUIREMENTS.md, "Testing").
import { afterEach, describe, expect, it, vi } from "vitest";

const { findUniqueMock, updateMock } = vi.hoisted(() => ({
  findUniqueMock: vi.fn(),
  updateMock: vi.fn(async () => ({})),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { agentToken: { findUnique: findUniqueMock, update: updateMock } } }));

const { bearerTokenFrom, findAgentPrincipal, generateAgentToken, hashAgentToken, isWellFormedAgentToken } = await import(
  "@/lib/agent-tokens"
);

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("generateAgentToken", () => {
  it("makes a well-formed, unique token whose hash and prefix match it", () => {
    const a = generateAgentToken();
    const b = generateAgentToken();
    expect(a.token).not.toBe(b.token);
    expect(isWellFormedAgentToken(a.token)).toBe(true);
    expect(a.tokenHash).toBe(hashAgentToken(a.token));
    expect(a.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.tokenHash).not.toContain(a.token);
    expect(a.prefix).toBe(a.token.slice(0, 8));
  });
});

describe("bearerTokenFrom", () => {
  const { token } = generateAgentToken();

  it("reads a well-formed bearer token", () => {
    expect(bearerTokenFrom(`Bearer ${token}`)).toBe(token);
    expect(bearerTokenFrom(`bearer ${token}`)).toBe(token);
  });

  it("rejects a missing header, another scheme or a malformed token", () => {
    expect(bearerTokenFrom(null)).toBeNull();
    expect(bearerTokenFrom(`Basic ${token}`)).toBeNull();
    expect(bearerTokenFrom("Bearer sqr_short")).toBeNull();
    expect(bearerTokenFrom(`Bearer ${token} extra`)).toBeNull();
  });
});

describe("findAgentPrincipal", () => {
  const row = {
    id: "tok1",
    userId: "user1",
    householdId: "h1",
    timeZone: "Europe/Stockholm",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    lastUsedAt: null as Date | null,
  };

  it("looks the token up by its hash only", async () => {
    findUniqueMock.mockResolvedValue(null);
    const { token, tokenHash } = generateAgentToken();
    expect(await findAgentPrincipal(token)).toBeNull();
    expect(findUniqueMock).toHaveBeenCalledWith(expect.objectContaining({ where: { tokenHash } }));
  });

  it("returns who the token acts as and stamps a first use", async () => {
    findUniqueMock.mockResolvedValue(row);
    const principal = await findAgentPrincipal(generateAgentToken().token);
    expect(principal).toEqual({
      tokenId: "tok1",
      userId: "user1",
      householdId: "h1",
      timeZone: "Europe/Stockholm",
      createdAt: row.createdAt,
    });
    expect(updateMock).toHaveBeenCalledWith({ where: { id: "tok1" }, data: { lastUsedAt: expect.any(Date) } });
  });

  it("doesn't rewrite a recent last-used stamp", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    findUniqueMock.mockResolvedValue({ ...row, lastUsedAt: new Date("2026-06-01T11:58:00Z") });
    await findAgentPrincipal(generateAgentToken().token);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("refuses an expired OAuth access token, but not a PAT with no expiry (MCP-2)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    findUniqueMock.mockResolvedValue({ ...row, expiresAt: new Date("2026-06-01T11:59:59Z") });
    expect(await findAgentPrincipal(generateAgentToken().token)).toBeNull();
    expect(updateMock).not.toHaveBeenCalled();

    findUniqueMock.mockResolvedValue({ ...row, expiresAt: new Date("2026-06-01T12:30:00Z") });
    expect(await findAgentPrincipal(generateAgentToken().token)).not.toBeNull();
    findUniqueMock.mockResolvedValue({ ...row, expiresAt: null });
    expect(await findAgentPrincipal(generateAgentToken().token)).not.toBeNull();
  });

  it("still answers when the stamp fails", async () => {
    findUniqueMock.mockResolvedValue(row);
    updateMock.mockRejectedValueOnce(new Error("db down"));
    expect(await findAgentPrincipal(generateAgentToken().token)).not.toBeNull();
  });
});
