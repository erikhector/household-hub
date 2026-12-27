import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import bcrypt from "bcryptjs";
import { en } from "@/lib/i18n/dictionaries/en";
import { unique, uniqueId, withDb } from "./db";
import { E2E_PASSWORD } from "./seed-data";
import { SESSION_COOKIE, startOwnSession } from "./session";
import { dismissCookieNotice, expectHydrated, expectRouterPatched } from "./ui";

// BUG-7: every response but a prefetch's (BUG-8) renews the session cookie, so
// one to a request sent just before a logout can land after it and set the
// cookie again. Logging out revokes the session on the server, so that cookie
// opens nothing.
//
// Each test has its own user and (empty) household, as the user another spec
// is signed in as must stay signed in. The service worker is blocked so that
// page.route() sees every request.
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

const DAY = 24 * 60 * 60;

let userId = "";
let homeId = "";

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  userId = uniqueId("e2e-bug7-user");
  homeId = uniqueId("e2e-bug7-home");
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale)
       VALUES ($1, $2, $3, 'Ada', now(), 'en')`,
      [userId, `${userId}@squirrel.test`, await bcrypt.hash(E2E_PASSWORD, 10)],
    );
    await client.query(`INSERT INTO "Household" (id, name) VALUES ($1, $2)`, [homeId, unique("Home")]);
    await client.query(
      `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'OWNER')`,
      [`${homeId}-owner`, homeId, userId],
    );
  });
});

test.afterEach(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "Household" WHERE id = $1`, [homeId]);
    await client.query(`DELETE FROM "User" WHERE id = $1`, [userId]);
  });
});

async function sessionCookie(context: BrowserContext) {
  return (await context.cookies()).find((cookie) => cookie.name === SESSION_COOKIE);
}

/** Logs in with the form on the /login page a logout landed on. */
async function logIn(page: Page) {
  const submit = page.getByRole("button", { name: en.auth.login.submit });
  await expectHydrated(submit);
  // The Profile stays mounted, hidden, after the soft navigation here, and it
  // has fields with the same labels.
  const form = page.locator("form").filter({ has: submit });
  await form.getByLabel(en.auth.login.email).fill(`${userId}@squirrel.test`);
  await form.getByLabel(en.auth.login.password, { exact: true }).fill(E2E_PASSWORD);
  await submit.click();
  await expect(page).toHaveURL(/\/dashboard$/, { timeout: 20_000 });
}

async function expectStillSignedIn(page: Page) {
  await page.goto("/dashboard/profile");
  await expect(page).toHaveURL(/\/dashboard\/profile$/);
  await expect(page.getByRole("main").getByRole("button", { name: en.nav.logOut })).toBeVisible();
}

/** Logs out from the Profile while a `/dashboard/tasks` request sent before
 * it is still unanswered, then lets that answer in. */
async function logOutWithLateResponse(page: Page) {
  await page.goto("/dashboard/profile");
  const logOut = page.getByRole("main").getByRole("button", { name: en.nav.logOut });
  await expectHydrated(logOut);
  await expectRouterPatched(page);

  let release!: () => void;
  const loggedOut = new Promise<void>((resolve) => (release = resolve));
  let answered!: () => void;
  const serverAnswered = new Promise<void>((resolve) => (answered = resolve));
  // Its own query, so the page's prefetches of the same path aren't held.
  await page.route("**/dashboard/tasks?late=1", async (route) => {
    const response = await route.fetch();
    answered();
    await loggedOut;
    await route.fulfill({ response });
  });
  // keepalive: the request has to outlive the page it was sent from.
  await page.evaluate(() => void fetch("/dashboard/tasks?late=1", { keepalive: true }).catch(() => {}));
  await serverAnswered;

  await logOut.click();
  await expect(page).toHaveURL(/\/login$/, { timeout: 20_000 });
  release();
  // Proves the race was really lost: the browser holds a session cookie again.
  await expect.poll(async () => Boolean((await sessionCookie(page.context()))?.value), { timeout: 20_000 }).toBe(true);
}

test("a response that lands after the logout doesn't sign you back in, and other devices stay in", async ({
  page,
  context,
  browser,
  baseURL,
}) => {
  const other = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  await dismissCookieNotice(other, baseURL!);
  await startOwnSession(other, baseURL!, userId);
  await startOwnSession(context, baseURL!, userId);

  await logOutWithLateResponse(page);
  await page.goto("/dashboard");
  // Plain /login: nobody's password was changed.
  await expect(page).toHaveURL(/\/login$/, { timeout: 20_000 });
  await expect(page.getByLabel(en.auth.login.email)).toBeVisible();

  const otherPage = await other.newPage();
  await otherPage.goto("/dashboard/profile");
  await expect(otherPage).toHaveURL(/\/dashboard\/profile$/);
  await expect(otherPage.getByRole("main").getByRole("button", { name: en.nav.logOut })).toBeVisible();
  await other.close();
});

test("a session from before sessions had ids stays signed in, and its logout holds too", async ({
  page,
  context,
  baseURL,
}) => {
  await startOwnSession(context, baseURL!, userId, { withId: false });
  await logOutWithLateResponse(page);
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/login$/, { timeout: 20_000 });
});

// The restored cookie still looks signed in to proxy.ts, which used to send the
// form's own POST /login to /dashboard: no login ran, and the form blamed the
// connection.
test("the next person can log in from the page the logout landed on, without a reload", async ({
  page,
  context,
  baseURL,
}) => {
  await startOwnSession(context, baseURL!, userId);
  await logOutWithLateResponse(page);
  await logIn(page);
  await expectStillSignedIn(page);
});

// BUG-8: the login page prefetches its links, and with the restored cookie the
// proxy used to renew it on each answer. One that landed after the login's put
// the logged-out cookie back over the new session.
test("a prefetch from the login page that is answered after the login doesn't undo it", async ({
  page,
  context,
  baseURL,
}) => {
  await startOwnSession(context, baseURL!, userId);

  let restore!: (cookie: string) => void;
  const restored = new Promise<string>((resolve) => (restore = resolve));
  let answered!: () => void;
  const serverAnswered = new Promise<void>((resolve) => (answered = resolve));
  let release!: () => void;
  const loggedIn = new Promise<void>((resolve) => (release = resolve));
  // Only /login links to /signup, so these are its prefetches. They can leave
  // before the late response has restored the cookie, so each is sent on with
  // it, as one that left a moment later would be.
  await page.route(
    (url) => url.pathname === "/signup",
    async (route) => {
      const headers = await route.request().allHeaders();
      if (!headers["next-router-prefetch"]) return route.fallback();
      const cookie = `${SESSION_COOKIE}=${await restored}`;
      const response = await route.fetch({ headers: { ...headers, cookie } });
      answered();
      await loggedIn;
      await route.fulfill({ response });
    },
  );

  await logOutWithLateResponse(page);
  restore((await sessionCookie(context))!.value);
  await serverAnswered;
  await logIn(page);

  const landed = page.waitForResponse((response) => new URL(response.url()).pathname === "/signup");
  release();
  await landed;
  await expectStillSignedIn(page);
});

test("an active session is still renewed", async ({ page, context, baseURL }) => {
  await startOwnSession(context, baseURL!, userId, { maxAge: DAY });
  const before = await sessionCookie(context);

  await page.goto("/dashboard/profile");
  await expect(page).toHaveURL(/\/dashboard\/profile$/);

  const after = await sessionCookie(context);
  expect(after!.value).not.toBe(before!.value);
  expect(after!.expires).toBeGreaterThan(Date.now() / 1000 + 29 * DAY);
});
