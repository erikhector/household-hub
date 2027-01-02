import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { unique, withDb } from "./db";
import { en } from "@/lib/i18n/dictionaries/en";
import { format } from "@/lib/i18n/format";
import { E2E_HOUSEHOLD, E2E_USER } from "./seed";
import { dismissCookieNotice, expectHydrated, expectRouterPatched, waitForSheetSettled } from "./ui";

// MCP-2: a remote connector (claude.ai's, ChatGPT's) reaches /api/mcp by
// OAuth: it finds the metadata from the 401, registers itself, sends the
// user to the consent page, trades the code for tokens and refreshes them.
// The connector's side is played over HTTP with `page.request`; the user's
// side (consent, revoking on the Profile page) through the browser. The
// redirect URI is a closed loopback port, intercepted to read the code.
const t = en.oauthConsent;
const tokens = en.profile.agentTokens;

let rpcId = 0;
async function rpc(request: APIRequestContext, token: string | null, method: string, params: object = {}) {
  return request.post("/api/mcp", {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    data: { jsonrpc: "2.0", id: ++rpcId, method, params },
  });
}

// Every registration this file made; deleting a client deletes its codes
// and tokens with it. Clients belong to no household, so only these ids.
const registered: string[] = [];
test.afterEach(async () => {
  if (registered.length === 0) return;
  await withDb((db) => db.query(`DELETE FROM "OAuthClient" WHERE id = ANY($1)`, [registered.splice(0)]));
});

async function registerClient(request: APIRequestContext, name: string) {
  // A path of its own, so parallel runs never share a redirect URI.
  const redirectUri = `http://127.0.0.1:9/callback/${randomBytes(6).toString("hex")}`;
  const response = await request.post("/api/oauth/register", {
    data: { client_name: name, redirect_uris: [redirectUri], token_endpoint_auth_method: "none" },
  });
  expect(response.status()).toBe(201);
  const body = await response.json();
  registered.push(body.client_id);
  return { clientId: body.client_id as string, redirectUri };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizePath(clientId: string, redirectUri: string, challenge: string, state: string) {
  return `/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  })}`;
}

/** Answers the consent page and returns the query the client got back. */
async function answerConsent(page: Page, button: string, redirectUri: string) {
  // Nothing listens on the loopback port: answer for it.
  await page.route(`${redirectUri}**`, (route) => route.fulfill({ status: 200, body: "back at the connector" }));
  const allow = page.getByRole("button", { name: button, exact: true });
  await expectHydrated(allow);
  await allow.click();
  await page.waitForURL((url) => url.href.startsWith(redirectUri), { timeout: 20_000 });
  return new URL(page.url()).searchParams;
}

test.describe("signed in", () => {
  test.beforeEach(async ({ context, baseURL }) => {
    await dismissCookieNotice(context, baseURL!);
  });

  test("a connector signs in by OAuth, uses MCP, refreshes, and is revoked on the Profile page", async ({
    page,
    baseURL,
  }) => {
    const request = page.request;

    // Discovery: the 401 points at the protected resource metadata, which
    // names this server as the authorization server.
    const anonymous = await rpc(request, null, "tools/list");
    expect(anonymous.status()).toBe(401);
    const challengeHeader = anonymous.headers()["www-authenticate"];
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challengeHeader)?.[1];
    expect(metadataUrl).toBe(`${baseURL}/.well-known/oauth-protected-resource/api/mcp`);
    const resourceMetadata = await (await request.get(metadataUrl!)).json();
    expect(resourceMetadata.resource).toBe(`${baseURL}/api/mcp`);
    const serverMetadata = await (
      await request.get(`${resourceMetadata.authorization_servers[0]}/.well-known/oauth-authorization-server`)
    ).json();
    expect(serverMetadata.code_challenge_methods_supported).toEqual(["S256"]);

    const clientName = unique("Connector");
    const { clientId, redirectUri } = await registerClient(request, clientName);
    const { verifier, challenge } = pkce();

    // Consent, in the browser, as the seeded user.
    await page.goto(authorizePath(clientId, redirectUri, challenge, "state-123"));
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: format(t.title, { client: clientName }) })).toBeVisible();
    await expect(
      main.getByText(format(t.intro, { client: clientName, household: E2E_HOUSEHOLD.name })),
    ).toBeVisible();
    await expect(main.getByText(format(t.redirectNote, { host: "127.0.0.1:9" }))).toBeVisible();
    const answer = await answerConsent(page, t.allow, redirectUri);
    expect(answer.get("state")).toBe("state-123");
    expect(answer.get("iss")).toBe(baseURL);
    const code = answer.get("code")!;
    expect(code).toMatch(/^sqc_/);

    // The code (its replay is the next test).
    const exchange = {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    };
    const tokenResponse = await request.post("/api/oauth/token", { form: exchange });
    expect(tokenResponse.status()).toBe(200);
    expect(tokenResponse.headers()["cache-control"]).toBe("no-store");
    const first = await tokenResponse.json();
    expect(first.token_type).toBe("Bearer");

    // The access token works like a personal one, in the consenting
    // user's household.
    const call = await rpc(request, first.access_token, "tools/call", { name: "get_household", arguments: {} });
    expect(call.status()).toBe(200);
    const household = JSON.parse((await call.json()).result.content[0].text);
    expect(household.household.name).toBe(E2E_HOUSEHOLD.name);

    // Refresh rotates both tokens; the new access token works.
    const refreshed = await request.post("/api/oauth/token", {
      form: { grant_type: "refresh_token", client_id: clientId, refresh_token: first.refresh_token },
    });
    expect(refreshed.status()).toBe(200);
    const second = await refreshed.json();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await rpc(request, second.access_token, "tools/list")).status()).toBe(200);

    // Stored as one AgentToken for the user, tied to the client, hashes only.
    const stored = await withDb((db) =>
      db.query(`SELECT "tokenHash", "householdId", name FROM "AgentToken" WHERE "clientId" = $1`, [clientId]),
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]).toMatchObject({ householdId: E2E_HOUSEHOLD.id, name: clientName });
    expect(stored.rows[0].tokenHash).not.toContain(second.access_token);

    // Listed on the Profile page as a connected app, and revoked there.
    await page.goto("/dashboard/profile");
    await page.getByRole("main").getByText(tokens.title, { exact: true }).click();
    const list = page.getByRole("list", { name: tokens.listLabel });
    await expect(list.getByText(clientName)).toBeVisible();
    await expect(list.getByText(/^Connected app · /)).toBeVisible();
    const revoke = page.getByRole("button", { name: format(tokens.revokeLabel, { name: clientName }) });
    await expectHydrated(revoke);
    await expectRouterPatched(page);
    await revoke.click();
    const confirm = page.getByRole("dialog");
    await waitForSheetSettled(confirm);
    await confirm.getByRole("button", { name: tokens.revokeConfirm.confirm }).click();
    await expect(page.getByText(tokens.revokedToast)).toBeVisible({ timeout: 20_000 });
    await expect(list.getByText(clientName)).toHaveCount(0);

    expect((await rpc(request, second.access_token, "tools/list")).status()).toBe(401);
    const afterRevoke = await request.post("/api/oauth/token", {
      form: { grant_type: "refresh_token", client_id: clientId, refresh_token: second.refresh_token },
    });
    expect(afterRevoke.status()).toBe(400);
  });

  test("trading a code a second time ends the grant it became", async ({ page }) => {
    const request = page.request;
    const { clientId, redirectUri } = await registerClient(request, unique("Connector"));
    const { verifier, challenge } = pkce();
    await page.goto(authorizePath(clientId, redirectUri, challenge, "s"));
    const answer = await answerConsent(page, t.allow, redirectUri);
    const exchange = {
      grant_type: "authorization_code",
      client_id: clientId,
      code: answer.get("code")!,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    };
    const first = await (await request.post("/api/oauth/token", { form: exchange })).json();
    expect((await rpc(request, first.access_token, "tools/list")).status()).toBe(200);

    expect((await request.post("/api/oauth/token", { form: exchange })).status()).toBe(400);
    expect((await rpc(request, first.access_token, "tools/list")).status()).toBe(401);
    const refreshed = await request.post("/api/oauth/token", {
      form: { grant_type: "refresh_token", client_id: clientId, refresh_token: first.refresh_token },
    });
    expect(refreshed.status()).toBe(400);
  });

  test("Deny sends the connector access_denied and makes no token", async ({ page }) => {
    const { clientId, redirectUri } = await registerClient(page.request, unique("Connector"));
    await page.goto(authorizePath(clientId, redirectUri, pkce().challenge, "s"));
    const answer = await answerConsent(page, t.deny, redirectUri);
    expect(answer.get("error")).toBe("access_denied");
    expect(answer.get("state")).toBe("s");
    expect(answer.has("code")).toBe(false);
    const stored = await withDb((db) =>
      db.query(`SELECT 1 FROM "AgentToken" WHERE "userId" = $1 AND "clientId" = $2`, [E2E_USER.id, clientId]),
    );
    expect(stored.rows).toHaveLength(0);
  });

  test("a request for an unregistered redirect URI is refused on the page", async ({ page }) => {
    const { clientId } = await registerClient(page.request, unique("Connector"));
    await page.goto(authorizePath(clientId, "https://evil.example/cb", pkce().challenge, "s"));
    await expect(page.getByRole("main").getByRole("heading", { name: t.invalidTitle })).toBeVisible();
    await expect(page).toHaveURL(/\/oauth\/authorize/);
  });
});

test.describe("signed out", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("a broken request from a registered client isn't redirected, only linked back to", async ({ page }) => {
    const { clientId, redirectUri } = await registerClient(page.request, unique("Connector"));
    const path = `/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "x" })}`;
    // Anyone can register any redirect URI, so an automatic redirect here
    // would be an open redirect. Fail loudly if the browser tries one.
    let leftForRedirectUri = false;
    await page.route(`${redirectUri}**`, (route) => {
      leftForRedirectUri = true;
      return route.fulfill({ status: 200, body: "should not get here" });
    });
    const response = await page.goto(path);
    // Never framed (clickjacking the Allow button).
    expect(response!.headers()["x-frame-options"]).toBe("DENY");
    expect(response!.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: t.invalidTitle })).toBeVisible();
    const back = main.getByRole("link", { name: format(t.returnTo, { host: "127.0.0.1:9" }) });
    await expect(back).toBeVisible();
    expect(new URL((await back.getAttribute("href"))!).searchParams.get("error")).toBe("unsupported_response_type");
    await expect(page).toHaveURL(/\/oauth\/authorize\?/);
    expect(leftForRedirectUri).toBe(false);
  });

  test("the consent page goes through login and back", async ({ page }) => {
    const { clientId, redirectUri } = await registerClient(page.request, unique("Connector"));
    const path = authorizePath(clientId, redirectUri, pkce().challenge, "s");
    await page.goto(path);
    await expect(page).toHaveURL(/\/login\?next=/);
    const email = page.getByLabel("Email");
    await expectHydrated(email);
    await email.fill(E2E_USER.email);
    await page.getByLabel("Password", { exact: true }).fill(E2E_USER.password);
    await page.getByRole("button", { name: "Log in" }).click();
    await expect(page).toHaveURL(/\/oauth\/authorize\?/, { timeout: 20_000 });
    await expect(page.getByRole("button", { name: t.allow, exact: true })).toBeVisible();
  });
});
