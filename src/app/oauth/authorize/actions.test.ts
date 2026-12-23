// MCP-2: Allow / Deny on the OAuth consent page (decideOAuthConsentAction).
// Everything the page showed is re-checked; the session, Prisma and
// next/navigation are mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireHousehold: vi.fn(),
  clientFindUnique: vi.fn(),
  tokenCount: vi.fn(),
  codeCreate: vi.fn(),
  codeDeleteMany: vi.fn(),
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT ${url}`);
  }),
}));

vi.mock("@/lib/session", () => ({ requireHousehold: mocks.requireHousehold }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    oAuthClient: { findUnique: mocks.clientFindUnique },
    agentToken: { count: mocks.tokenCount },
    oAuthAuthorizationCode: { create: mocks.codeCreate, deleteMany: mocks.codeDeleteMany },
  },
}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: async () => "Europe/Stockholm" }));
vi.mock("@/lib/i18n/get-dictionary", async () => {
  const { en } = await import("@/lib/i18n/dictionaries/en");
  return { getDictionary: async () => en };
});

const { decideOAuthConsentAction } = await import("@/app/oauth/authorize/actions");
const { runAsAgent } = await import("@/lib/agent-context");
const { hashAgentToken, MAX_AGENT_TOKENS_PER_USER } = await import("@/lib/agent-tokens");
const { en } = await import("@/lib/i18n/dictionaries/en");

const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const REDIRECT = "https://claude.ai/cb";

function form(overrides: Record<string, string | null> = {}) {
  const values: Record<string, string | null> = {
    response_type: "code",
    client_id: "client1",
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "xyz",
    resource: "https://squirrel.example/api/mcp",
    household_id: "h1",
    decision: "allow",
    ...overrides,
  };
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) if (value !== null) data.set(key, value);
  return data;
}

/** The URL the action redirected to (redirect() throws, as Next's does). */
async function redirectedTo(formData: FormData): Promise<URL> {
  await expect(decideOAuthConsentAction({}, formData)).rejects.toThrow(/^REDIRECT /);
  return new URL(mocks.redirect.mock.calls.at(-1)![0]);
}

beforeEach(() => {
  vi.stubEnv("APP_URL", "https://squirrel.example");
  mocks.requireHousehold.mockResolvedValue({ userId: "user1", household: { id: "h1", name: "Home" } });
  mocks.clientFindUnique.mockResolvedValue({ id: "client1", name: "Claude", redirectUris: [REDIRECT] });
  mocks.tokenCount.mockResolvedValue(0);
  mocks.codeCreate.mockResolvedValue({});
  mocks.codeDeleteMany.mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("decideOAuthConsentAction", () => {
  it("on Allow, stores a hashed one-time code for the session's household and sends it back with state and iss", async () => {
    const url = await redirectedTo(form());
    expect(url.origin + url.pathname).toBe(REDIRECT);
    expect(url.searchParams.get("state")).toBe("xyz");
    expect(url.searchParams.get("iss")).toBe("https://squirrel.example");
    const code = url.searchParams.get("code")!;
    expect(code).toMatch(/^sqc_/);
    expect(mocks.codeCreate).toHaveBeenCalledWith({
      data: {
        codeHash: hashAgentToken(code),
        clientId: "client1",
        userId: "user1",
        householdId: "h1",
        redirectUri: REDIRECT,
        codeChallenge: CHALLENGE,
        resource: "https://squirrel.example/api/mcp",
        timeZone: "Europe/Stockholm",
        expiresAt: expect.any(Date),
      },
    });
    // Expired codes are swept as new ones are made.
    expect(mocks.codeDeleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: expect.any(Date) } } });
  });

  it("on Deny, sends access_denied back and stores nothing", async () => {
    const url = await redirectedTo(form({ decision: "deny" }));
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("state")).toBe("xyz");
    expect(url.searchParams.has("code")).toBe(false);
    expect(mocks.codeCreate).not.toHaveBeenCalled();
  });

  it("never redirects to a URI the client didn't register", async () => {
    const result = await decideOAuthConsentAction({}, form({ redirect_uri: "https://evil.example/cb" }));
    expect(result.error).toBe(en.errors.oauthRequestInvalid);
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.codeCreate).not.toHaveBeenCalled();
  });

  it("re-checks PKCE from the form, not the page", async () => {
    const url = await redirectedTo(form({ code_challenge_method: "plain" }));
    expect(url.searchParams.get("error")).toBe("invalid_request");
    expect(mocks.codeCreate).not.toHaveBeenCalled();
  });

  it("refuses when the active household changed since the page loaded", async () => {
    const result = await decideOAuthConsentAction({}, form({ household_id: "h2" }));
    expect(result.error).toBe(en.errors.oauthHouseholdChanged);
    expect(mocks.codeCreate).not.toHaveBeenCalled();
  });

  it("refuses at the per-user token limit", async () => {
    mocks.tokenCount.mockResolvedValueOnce(MAX_AGENT_TOKENS_PER_USER).mockResolvedValueOnce(0);
    const result = await decideOAuthConsentAction({}, form());
    expect(result.error).toContain(String(MAX_AGENT_TOKENS_PER_USER));
    expect(mocks.codeCreate).not.toHaveBeenCalled();
  });

  it("can't be used by an assistant", async () => {
    const agent = { tokenId: "t", userId: "user1", householdId: "h1", timeZone: "UTC", createdAt: new Date() };
    const result = await runAsAgent(agent, () => decideOAuthConsentAction({}, form()));
    expect(result.error).toBe(en.errors.notForAssistants);
    expect(mocks.codeCreate).not.toHaveBeenCalled();
  });
});
