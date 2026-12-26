import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { unique, uniqueId, withDb } from "./db";
import { SESSION_COOKIE, startOwnSession } from "./session";
import { dismissCookieNotice, expectHydrated, expectRouterPatched } from "./ui";

// BUG-7: every response renews the session cookie, so one to a request sent
// just before a logout can land after it and set the cookie again. Logging
// out revokes the session on the server, so that cookie opens nothing.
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
       VALUES ($1, $2, 'never-used', 'Ada', now(), 'en')`,
      [userId, `${userId}@squirrel.test`],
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

test("an active session is still renewed", async ({ page, context, baseURL }) => {
  await startOwnSession(context, baseURL!, userId, { maxAge: DAY });
  const before = await sessionCookie(context);

  await page.goto("/dashboard/profile");
  await expect(page).toHaveURL(/\/dashboard\/profile$/);

  const after = await sessionCookie(context);
  expect(after!.value).not.toBe(before!.value);
  expect(after!.expires).toBeGreaterThan(Date.now() / 1000 + 29 * DAY);
});
