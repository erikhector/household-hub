// MCP-1: making and revoking AI-assistant tokens on the Profile page
// (agent-token-actions.ts). Prisma, the session and next/cache are mocked.
import { afterEach, describe, expect, it, vi } from "vitest";

const { requireHouseholdMock, countMock, createMock, deleteManyMock, queryRawMock, revalidatePathMock } = vi.hoisted(
  () => ({
    requireHouseholdMock: vi.fn(async () => ({ userId: "user1", household: { id: "h1" } })),
    countMock: vi.fn(async () => 0),
    createMock: vi.fn(async () => ({})),
    deleteManyMock: vi.fn(async () => ({ count: 1 })),
    queryRawMock: vi.fn(async () => []),
    revalidatePathMock: vi.fn(),
  }),
);

vi.mock("@/lib/session", () => ({ requireHousehold: requireHouseholdMock }));
vi.mock("@/lib/prisma", () => {
  const agentToken = { count: countMock, create: createMock, deleteMany: deleteManyMock };
  return {
    prisma: {
      agentToken,
      $transaction: async (fn: (tx: object) => unknown) => fn({ agentToken, $queryRaw: queryRawMock }),
    },
  };
});
vi.mock("next/cache", () => ({ revalidatePath: revalidatePathMock }));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: async () => "Europe/Stockholm" }));
vi.mock("@/lib/i18n/get-dictionary", async () => {
  const { en } = await import("@/lib/i18n/dictionaries/en");
  return { getDictionary: async () => en };
});

const { createAgentTokenAction, revokeAgentTokenAction } = await import("@/app/dashboard/profile/agent-token-actions");
const { runAsAgent } = await import("@/lib/agent-context");
const { hashAgentToken, MAX_AGENT_TOKENS_PER_USER } = await import("@/lib/agent-tokens");

function form(name: string) {
  const data = new FormData();
  data.set("name", name);
  return data;
}

const agent = { tokenId: "t", userId: "user1", householdId: "h1", timeZone: "UTC", createdAt: new Date() };

afterEach(() => vi.clearAllMocks());

describe("createAgentTokenAction", () => {
  it("stores only the hash, for the session's user and active household, and returns the token once", async () => {
    const result = await createAgentTokenAction({}, form("  Claude on my laptop "));
    expect(result.error).toBeUndefined();
    expect(result.token).toMatch(/^sqr_/);
    expect(createMock).toHaveBeenCalledWith({
      data: {
        userId: "user1",
        householdId: "h1",
        name: "Claude on my laptop",
        tokenHash: hashAgentToken(result.token!),
        prefix: result.token!.slice(0, 8),
        timeZone: "Europe/Stockholm",
      },
    });
    expect(JSON.stringify(createMock.mock.calls)).not.toContain(result.token);
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/profile");
  });

  it("requires a name", async () => {
    const result = await createAgentTokenAction({}, form("   "));
    expect(result.error).toBeTruthy();
    expect(result.token).toBeUndefined();
    expect(createMock).not.toHaveBeenCalled();
  });

  it("refuses past the per-user limit", async () => {
    countMock.mockResolvedValueOnce(MAX_AGENT_TOKENS_PER_USER);
    const result = await createAgentTokenAction({}, form("One more"));
    expect(result.error).toContain(String(MAX_AGENT_TOKENS_PER_USER));
    expect(createMock).not.toHaveBeenCalled();
  });

  it("counts and creates under the per-user lock the OAuth code exchange takes", async () => {
    const order: string[] = [];
    queryRawMock.mockImplementationOnce(async (...args: unknown[]) => {
      order.push("lock");
      // A tagged template: the SQL text, then the userId bound to it.
      expect((args[0] as string[]).join("?")).toContain("pg_advisory_xact_lock(hashtext(?))");
      expect(args[1]).toBe("user1");
      return [];
    });
    countMock.mockImplementationOnce(async () => {
      order.push("count");
      return 0;
    });
    createMock.mockImplementationOnce(async () => {
      order.push("create");
      return {};
    });
    await createAgentTokenAction({}, form("Locked"));
    expect(order).toEqual(["lock", "count", "create"]);
  });

  it("can't be used by an assistant to mint more tokens", async () => {
    const result = await runAsAgent(agent, () => createAgentTokenAction({}, form("Sneaky")));
    expect(result.error).toBeTruthy();
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe("revokeAgentTokenAction", () => {
  it("deletes only the caller's own token", async () => {
    expect(await revokeAgentTokenAction("tok1")).toEqual({});
    expect(deleteManyMock).toHaveBeenCalledWith({ where: { id: "tok1", userId: "user1" } });
  });

  it("says so when there's no such token of theirs", async () => {
    deleteManyMock.mockResolvedValueOnce({ count: 0 });
    expect((await revokeAgentTokenAction("someone-elses")).error).toBeTruthy();
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("can't be used by an assistant", async () => {
    const result = await runAsAgent(agent, () => revokeAgentTokenAction("tok1"));
    expect(result.error).toBeTruthy();
    expect(deleteManyMock).not.toHaveBeenCalled();
  });
});
