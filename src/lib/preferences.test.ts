// getUserPreferences (src/lib/preferences.ts) decides the language and theme
// of every page, the login page included, so it must not follow a session
// that was logged out or outlived a password change (BUG-7, SCALE-H).
import { beforeEach, describe, expect, it, vi } from "vitest";

const { authMock, findUniqueMock, agentMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  findUniqueMock: vi.fn(),
  agentMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique: findUniqueMock } } }));
vi.mock("@/lib/agent-context", () => ({ getAgentPrincipal: agentMock }));

import { getUserPreferences } from "./preferences";

const prefs = { theme: "dark", locale: "sv", inventoryViewPrefs: null };
const row = { ...prefs, passwordChangedAt: null as Date | null, revokedSessions: [] as { id: string }[] };

describe("getUserPreferences", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentMock.mockReturnValue(undefined);
    authMock.mockResolvedValue({ user: { id: "u1", sid: "s1", pwdChangedAt: null } });
  });

  it("returns only the preferences of a live session's user", async () => {
    findUniqueMock.mockResolvedValue(row);
    expect(await getUserPreferences()).toEqual(prefs);
  });

  it("is null without a session", async () => {
    authMock.mockResolvedValue(null);
    expect(await getUserPreferences()).toBeNull();
    expect(findUniqueMock).not.toHaveBeenCalled();
  });

  it.each([
    ["was logged out", { ...row, revokedSessions: [{ id: "s1" }] }],
    ["predates a password change", { ...row, passwordChangedAt: new Date() }],
  ])("is null for a session that %s", async (_label, user) => {
    findUniqueMock.mockResolvedValue(user);
    expect(await getUserPreferences()).toBeNull();
  });

  // Its token is checked by requireAgentMembership; it has no session.
  it("uses an AI assistant's user without a session check", async () => {
    agentMock.mockReturnValue({ userId: "u2" });
    findUniqueMock.mockResolvedValue({ ...row, passwordChangedAt: new Date() });
    expect(await getUserPreferences()).toEqual(prefs);
    expect(authMock).not.toHaveBeenCalled();
  });
});
