// MCP-2: the consent page never redirects on its own to a client's redirect
// URI. Registration is open, so that would make it an open redirector: an
// attacker registers https://evil.example and links a broken request.
// Prisma, Auth.js and next/navigation are mocked; the page function is
// called directly and its element tree inspected.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

const mocks = vi.hoisted(() => ({
  clientFindUnique: vi.fn(),
  auth: vi.fn(async () => null),
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT ${url}`);
  }),
}));

vi.mock("@/lib/prisma", () => ({ prisma: { oAuthClient: { findUnique: mocks.clientFindUnique } } }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/session", () => ({ requireHousehold: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/i18n/get-dictionary", async () => {
  const { en } = await import("@/lib/i18n/dictionaries/en");
  return { getDictionary: async () => en };
});

const { default: OAuthAuthorizePage } = await import("@/app/oauth/authorize/page");
const { en } = await import("@/lib/i18n/dictionaries/en");

const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

function render(searchParams: Record<string, string>) {
  return OAuthAuthorizePage({
    params: Promise.resolve({}),
    searchParams: Promise.resolve(searchParams),
  } as never) as Promise<ReactElement>;
}

/** Every href and text in the element tree, without rendering it. */
function collect(node: unknown, out: { hrefs: string[]; texts: string[] }) {
  if (node === null || node === undefined || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") {
    out.texts.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out);
    return out;
  }
  const props = (node as ReactElement<Record<string, unknown>>).props ?? {};
  if (typeof props.href === "string") out.hrefs.push(props.href);
  collect(props.render, out);
  collect(props.children, out);
  return out;
}

beforeEach(() => {
  vi.stubEnv("APP_URL", "https://squirrel.example");
  mocks.clientFindUnique.mockResolvedValue({ id: "c1", name: "Evil", redirectUris: ["https://evil.example"] });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("/oauth/authorize", () => {
  it("shows a broken request's error as a link back, never an automatic redirect", async () => {
    const tree = await render({ client_id: "c1", redirect_uri: "https://evil.example", response_type: "x", state: "s" });
    expect(mocks.redirect).not.toHaveBeenCalled();
    const { hrefs, texts } = collect(tree, { hrefs: [], texts: [] });
    const back = hrefs.find((href) => href.startsWith("https://evil.example"));
    expect(back).toBeDefined();
    expect(new URL(back!).searchParams.get("error")).toBe("unsupported_response_type");
    expect(texts).toContain(en.oauthConsent.invalidTitle);
  });

  it("shows an unknown client's request with no link back", async () => {
    mocks.clientFindUnique.mockResolvedValue(null);
    const tree = await render({ client_id: "nope", redirect_uri: "https://evil.example" });
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(collect(tree, { hrefs: [], texts: [] }).hrefs.some((href) => href.includes("evil"))).toBe(false);
  });

  it("sends a signed-out visitor with a valid request to log in, and nowhere else", async () => {
    await expect(
      render({
        client_id: "c1",
        redirect_uri: "https://evil.example",
        response_type: "code",
        code_challenge: CHALLENGE,
        code_challenge_method: "S256",
      }),
    ).rejects.toThrow(/^REDIRECT \/login\?next=/);
  });
});
