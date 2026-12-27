import type { Client } from "pg";
import { expect, test, type Page } from "@playwright/test";
import { createDigestUnsubscribeToken } from "@/lib/digest-unsubscribe-token";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { hashToken } from "@/lib/token-hash";
import { unique, uniqueId, withDb } from "./db";
import { STORAGE_STATE } from "./seed";
import {
  dismissCookieNotice,
  dropServerActions,
  expectNoHorizontalOverflow,
  expectTouchTargets,
  saveScreenshot,
  setLocaleCookie,
} from "./ui";

// UX-228: the links in the verification mail and the weekly digest submit
// themselves on load. With the connection down that used to put the crash
// page in front of someone who can't log in until the link works. Now the
// page stays, says so, and offers the same token again.
//
// No service worker: a fresh page's Server Action can slip past page.route()
// while the app's worker is around (MAINT-138).
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

// Fresh per test: both projects can run on one worker, and a verified
// account can't be verified again.
let userId = "";
let householdId = "";
let rawToken = "";

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  userId = uniqueId("ux228-user");
  householdId = uniqueId("ux228-house");
  rawToken = uniqueId("ux228-token");
  await withDb(async (c) => {
    // No password hash that could match: only the links let this user in.
    await c.query(
      `INSERT INTO "User" ("id", "email", "passwordHash", "displayName", "weeklyDigestEnabled")
       VALUES ($1, $2, 'none', 'Linker', true)`,
      [userId, `${userId}@squirrel.test`],
    );
    await c.query(`INSERT INTO "Household" ("id", "name") VALUES ($1, $2)`, [householdId, unique("Dropped link")]);
    await c.query(`INSERT INTO "HouseholdMember" ("id", "householdId", "userId", "role") VALUES ($1, $2, $3, 'OWNER')`, [
      uniqueId("ux228-member"),
      householdId,
      userId,
    ]);
    await c.query(
      `INSERT INTO "EmailVerificationToken" ("id", "userId", "token", "expiresAt")
       VALUES ($1, $2, $3, now() + interval '1 day')`,
      [uniqueId("ux228-verify"), userId, hashToken(rawToken)],
    );
  });
});
test.afterEach(() =>
  withDb(async (c) => {
    await c.query(`DELETE FROM "Household" WHERE "id" = $1`, [householdId]);
    await c.query(`DELETE FROM "User" WHERE "id" = $1`, [userId]);
  }),
);

// The root boundary's heading, in either language.
const crashHeading = (page: Page) => page.getByRole("heading", { name: /something went wrong|något gick fel/i });
const alertWith = (page: Page, text: string) => page.getByRole("alert").filter({ hasText: text });
// Every result here waits for hydration (the page submits itself in an
// effect) or a server round trip, so give it as long as expectHydrated does.
const SLOW = { timeout: 20_000 };

async function userRow() {
  const { rows } = await withDb((c) =>
    c.query<{ emailVerifiedAt: Date | null; weeklyDigestEnabled: boolean }>(
      `SELECT "emailVerifiedAt", "weeklyDigestEnabled" FROM "User" WHERE "id" = $1`,
      [userId],
    ),
  );
  return rows[0];
}

/** Makes the server's next write to this test's user fail, as a database
 * hiccup would: holds the row's lock while `act` runs, then cancels the
 * query that is waiting for it. */
async function failUserWrite(act: () => Promise<unknown>) {
  await withDb(async (c: Client) => {
    await c.query("BEGIN");
    await c.query(`SELECT 1 FROM "User" WHERE "id" = $1 FOR UPDATE`, [userId]);
    await act();
    await expect
      .poll(
        async () => {
          // Postgres keeps one snapshot of pg_stat_activity per transaction,
          // so without this a server connection opened after the first look
          // is never seen.
          await c.query("SELECT pg_stat_clear_snapshot()");
          const { rowCount } = await c.query(
            `SELECT pg_cancel_backend(pid) FROM pg_stat_activity
             WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
          );
          return rowCount;
        },
        SLOW,
      )
      .toBeGreaterThan(0);
    await c.query("ROLLBACK");
  });
}

test("a dropped verify link stays on its page, and Try again signs the user in", async ({ page }) => {
  const connection = await dropServerActions(page);
  await page.goto(`/verify-email/${rawToken}`);

  const retry = page.getByRole("button", { name: en.auth.verifyEmail.tryAgain });
  await expect(alertWith(page, en.errors.requestFailed)).toBeVisible(SLOW);
  await expect(retry).toBeEnabled();
  await expect(crashHeading(page)).toHaveCount(0);

  // Still offline: the second drop lands on the same message.
  const before = connection.dropped();
  await retry.click();
  await expect.poll(() => connection.dropped(), SLOW).toBeGreaterThan(before);
  await expect(alertWith(page, en.errors.requestFailed)).toBeVisible(SLOW);
  await expect(retry).toBeEnabled();
  await expect(crashHeading(page)).toHaveCount(0);
  expect((await userRow()).emailVerifiedAt).toBeNull();

  await connection.restore();
  await retry.click();
  await expect(page).toHaveURL(/\/dashboard/, SLOW);
  expect((await userRow()).emailVerifiedAt).not.toBeNull();
});

test("a dropped unsubscribe link stays on its page, and Try again unsubscribes", async ({ page }) => {
  const connection = await dropServerActions(page);
  await page.goto(`/unsubscribe/${createDigestUnsubscribeToken(userId, process.env.AUTH_SECRET!)}`);

  const retry = page.getByRole("button", { name: en.digestUnsubscribe.tryAgain });
  await expect(alertWith(page, en.errors.requestFailed)).toBeVisible(SLOW);
  await expect(crashHeading(page)).toHaveCount(0);

  const before = connection.dropped();
  await retry.click();
  await expect.poll(() => connection.dropped(), SLOW).toBeGreaterThan(before);
  await expect(alertWith(page, en.errors.requestFailed)).toBeVisible(SLOW);
  await expect(crashHeading(page)).toHaveCount(0);
  expect((await userRow()).weeklyDigestEnabled).toBe(true);

  await connection.restore();
  await retry.click();
  await expect(page.getByText(en.digestUnsubscribe.done)).toBeVisible(SLOW);
  expect((await userRow()).weeklyDigestEnabled).toBe(false);
});

test("both messages fit the smallest phone in Swedish", async ({ page, context, baseURL }, testInfo) => {
  await setLocaleCookie(context, baseURL!, "sv");
  await page.setViewportSize({ width: 320, height: 568 });
  await dropServerActions(page);
  for (const [pattern, path, label] of [
    ["/verify-email/ux-228", `/verify-email/${rawToken}`, sv.auth.verifyEmail.tryAgain],
    ["/unsubscribe/ux-228", "/unsubscribe/ux228-any-token", sv.digestUnsubscribe.tryAgain],
  ]) {
    await page.goto(path);
    await expect(alertWith(page, sv.errors.requestFailed)).toBeVisible(SLOW);
    await expect(page.getByRole("button", { name: label })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    // 44 px is for touch (M3); desktop's buttons are smaller.
    if (testInfo.project.use.hasTouch) await expectTouchTargets(page);
    await saveScreenshot(page, testInfo, "sv", { pattern, path });
  }
});

test("a failed unsubscribe on the server offers Try again too", async ({ page }) => {
  const token = createDigestUnsubscribeToken(userId, process.env.AUTH_SECRET!);
  await failUserWrite(() => page.goto(`/unsubscribe/${token}`));
  await expect(alertWith(page, en.digestUnsubscribe.error)).toBeVisible(SLOW);
  await page.getByRole("button", { name: en.digestUnsubscribe.tryAgain }).click();
  await expect(page.getByText(en.digestUnsubscribe.done)).toBeVisible(SLOW);
});

// Only a signed-in visitor gets the plain verify, whose save can fail with
// the "generic" code; its text said "try again" with nothing to try.
test.describe("signed in", () => {
  test.use({ storageState: STORAGE_STATE });

  test("a failed verify on the server offers Try again too", async ({ page }) => {
    await failUserWrite(() => page.goto(`/verify-email/${rawToken}`));
    await expect(page.getByRole("heading", { name: en.auth.verifyEmail.genericTitle })).toBeVisible(SLOW);
    await expect(alertWith(page, en.auth.verifyEmail.genericDescription)).toBeVisible(SLOW);
    await page.getByRole("button", { name: en.auth.verifyEmail.tryAgain }).click();
    await expect(page.getByRole("heading", { name: en.auth.verifyEmail.verifiedTitle })).toBeVisible(SLOW);
  });
});
