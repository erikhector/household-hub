import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format } from "@/lib/i18n/format";
import { hashToken } from "@/lib/token-hash";
import { withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_USER, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  dropServerActions,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  expectTouchTargets,
  gotoRevealed,
  holdServerActions,
  saveScreenshot,
  waitForSheetClosed,
  waitForSheetSettled,
} from "./ui";

// No service worker: a fresh page's Server Action can slip past page.route()
// while the app's worker is around (MAINT-138, budget-hide-amounts.spec.ts).
test.use({ serviceWorkers: "block" });

// UX-241: an invite link lets one person in, so the dialog must never offer
// one that has been used, closed or emailed to somebody.
const t = en.household.invite;
const PATH = "/dashboard/household";

// Invites this worker's household had before the test: the ones made here are
// every other one, whichever way the dialog created them.
let before: string[] = [];

async function pendingIds(): Promise<string[]> {
  const { rows } = await withDb((c) =>
    c.query<{ id: string }>(
      `SELECT id FROM "Invitation" WHERE "householdId" = $1 AND "acceptedAt" IS NULL AND "expiresAt" > now()`,
      [E2E_HOUSEHOLD.id],
    ),
  );
  return rows.map((r) => r.id);
}

/** How many pending invites the test has added so far. */
const added = async () => (await pendingIds()).filter((id) => !before.includes(id)).length;

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  before = await pendingIds();
});

test.afterEach(async () => {
  await withDb((c) =>
    c.query(`DELETE FROM "Invitation" WHERE "householdId" = $1 AND "acceptedAt" IS NULL AND NOT (id = ANY($2))`, [
      E2E_HOUSEHOLD.id,
      before,
    ]),
  );
});

async function gotoHousehold(page: Page, dict: typeof t = t) {
  await gotoRevealed(page, PATH);
  await expectHydrated(page.getByRole("button", { name: dict.button }));
  await expectRouterPatched(page);
}

async function openInvite(page: Page, dict: typeof t = t) {
  await page.getByRole("button", { name: dict.button }).click();
  const dialog = page.getByRole("dialog", { name: dict.dialogTitle });
  const link = dialog.getByLabel(dict.linkAriaLabel);
  await expect(link).toHaveValue(/\/join\/[^/]+$/);
  return { dialog, link, email: dialog.getByRole("textbox", { name: dict.emailPlaceholder }) };
}

async function closeInvite(page: Page) {
  await page.keyboard.press("Escape");
  await waitForSheetClosed(page);
}

/** Opens each link as the invitee would: logged out, in a browser of its own. */
async function expectJoinForms(browser: Browser, baseURL: string, links: string[]) {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, baseURL });
  try {
    const invitee = await context.newPage();
    for (const link of links) {
      await invitee.goto(new URL(link).pathname);
      await expect(invitee.getByRole("button", { name: en.auth.join.submit })).toBeVisible();
    }
  } finally {
    await context.close();
  }
}

test("reopening keeps an unused link, and replaces a closed or used one", async ({ page, browser, baseURL }) => {
  await gotoHousehold(page);
  let { link } = await openInvite(page);
  const first = await link.inputValue();
  await expect.poll(added).toBe(1);

  await closeInvite(page);
  ({ link } = await openInvite(page));
  await expect(link).toHaveValue(first);
  expect(await added()).toBe(1);
  await closeInvite(page);

  // Closed under "Pending invites". Ours is the newest, so it's listed first.
  const { rows } = await withDb((c) => c.query(`SELECT "displayName" FROM "User" WHERE id = $1`, [E2E_USER.id]));
  const revoke = en.household.pendingInvites;
  await page
    .getByRole("button", { name: format(revoke.revokeAriaLabel, { name: rows[0].displayName }) })
    .first()
    .click();
  const confirm = page.getByRole("alertdialog");
  await waitForSheetSettled(confirm);
  await confirm.getByRole("button", { name: revoke.revoke }).click();
  await expect(page.getByText(revoke.revoked)).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await waitForSheetClosed(page);
  expect(await added()).toBe(0);

  ({ link } = await openInvite(page));
  const second = await link.inputValue();
  expect(second).not.toBe(first);
  await closeInvite(page);

  // Used by someone while this page stayed open.
  await withDb((c) =>
    c.query(`UPDATE "Invitation" SET "acceptedAt" = now() WHERE token = $1 AND "householdId" = $2`, [
      hashToken(second.split("/").pop()!),
      E2E_HOUSEHOLD.id,
    ]),
  );
  try {
    ({ link } = await openInvite(page));
    const third = await link.inputValue();
    expect(third).not.toBe(second);
    await expectJoinForms(browser, baseURL!, [third]);
  } finally {
    await withDb((c) =>
      c.query(`DELETE FROM "Invitation" WHERE token = $1 AND "householdId" = $2`, [
        hashToken(second.split("/").pop()!),
        E2E_HOUSEHOLD.id,
      ]),
    );
  }
});

test("New link gives the next person their own, and the copied one keeps working", async ({
  page,
  browser,
  baseURL,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: () => Promise.resolve() },
      configurable: true,
    });
  });
  await gotoHousehold(page);
  const { dialog, link } = await openInvite(page);
  const first = await link.inputValue();
  await dialog.getByRole("button", { name: t.copy, exact: true }).click();
  await expect(page.getByText(t.copiedToast)).toBeVisible();

  const held = await holdServerActions(page, PATH);
  await dialog.getByRole("button", { name: t.newLink, exact: true }).click();
  await expect(dialog.getByRole("button", { name: t.newLinkPending })).toBeDisabled();
  await expect(link).toHaveValue(first);
  held.release();

  await expect(page.getByText(t.newLinkReady)).toBeVisible();
  await expect(link).not.toHaveValue(first);
  expect(await added()).toBe(2);
  await expectJoinForms(browser, baseURL!, [first, await link.inputValue()]);
});

test("a New link that fails says so and keeps the link shown", async ({ page }) => {
  await gotoHousehold(page);
  const { dialog, link } = await openInvite(page);
  const first = await link.inputValue();

  const drop = await dropServerActions(page);
  const newLink = dialog.getByRole("button", { name: t.newLink, exact: true });
  await newLink.click();
  await expect(dialog.getByRole("alert")).toHaveText(t.newLinkFailed);
  await expect(link).toHaveValue(first);
  await expect(newLink).toBeEnabled();

  await drop.restore();
  await newLink.click();
  await expect(link).not.toHaveValue(first);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

// The real action refuses the send before any email is attempted, because the
// invite is gone.
test("New link clears the old link's refusal from the email field", async ({ page }) => {
  await gotoHousehold(page);
  const { dialog, link, email } = await openInvite(page);
  const first = await link.inputValue();
  // Another member closes the invite while the dialog is open.
  await withDb((c) =>
    c.query(`DELETE FROM "Invitation" WHERE token = $1 AND "householdId" = $2`, [
      hashToken(first.split("/").pop()!),
      E2E_HOUSEHOLD.id,
    ]),
  );

  await send(dialog, email, "anna@squirrel.test");
  await expect(dialog.getByRole("alert")).toHaveText(en.errors.inviteLinkInvalid);
  await expect(email).toHaveAttribute("aria-invalid", "true");

  await dialog.getByRole("button", { name: t.newLink, exact: true }).click();
  await expect(link).not.toHaveValue(first);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(email).not.toHaveAttribute("aria-invalid", "true");
  await expect(email).toHaveValue("anna@squirrel.test");
});

// The e2e server has no Resend key, and the send is answered here at the
// Server Action POST (as in recipe-photo-import.spec.ts), so no email is ever
// sent. Creating a link still reaches the server.
async function stubInviteEmails(page: Page) {
  const sent: { token: string; email: string }[] = [];
  let loseNext = false;
  await page.route(
    (url) => url.pathname === PATH,
    async (route) => {
      const request = route.request();
      const [token, email] =
        request.method() === "POST" && "next-action" in request.headers()
          ? (JSON.parse(request.postData() ?? "[]") as string[])
          : [];
      if (!email) return route.fallback();
      sent.push({ token, email });
      if (loseNext) {
        loseNext = false;
        return route.abort("connectionreset");
      }
      return route.fulfill({
        status: 200,
        contentType: "text/x-component",
        body: `0:{"a":"$@1","f":"","b":"e2e"}\n1:{}\n`,
      });
    },
  );
  return { sent, loseNextAnswer: () => (loseNext = true) };
}

async function send(dialog: Locator, email: Locator, address: string) {
  await email.fill(address);
  await dialog.getByRole("button", { name: t.send, exact: true }).click();
}

test("two emails in one visit carry different links, and an emailed link isn't offered again", async ({ page }) => {
  await gotoHousehold(page);
  const { sent } = await stubInviteEmails(page);
  let { dialog, link, email } = await openInvite(page);
  const first = await link.inputValue();

  await send(dialog, email, "anna@squirrel.test");
  await expect(page.getByText(format(t.sent, { email: "anna@squirrel.test" }))).toBeVisible();
  await expect(email).toHaveValue("");
  // The emailed link is Anna's, so it is no longer there to copy.
  await expect(link).toHaveCount(0);
  await expect(dialog.getByText(t.linkEmailed)).toBeVisible();
  await expect(dialog.getByRole("button", { name: t.newLink, exact: true })).toBeVisible();

  await send(dialog, email, "bo@squirrel.test");
  await expect(page.getByText(format(t.sent, { email: "bo@squirrel.test" }))).toBeVisible();
  expect(sent.map((s) => s.email)).toEqual(["anna@squirrel.test", "bo@squirrel.test"]);
  expect(first.endsWith(`/join/${sent[0].token}`)).toBe(true);
  expect(sent[1].token).not.toBe(sent[0].token);
  expect(await added()).toBe(2);

  await closeInvite(page);
  ({ dialog, link, email } = await openInvite(page));
  const reopened = (await link.inputValue()).split("/").pop();
  expect(sent.map((s) => s.token)).not.toContain(reopened);
});

// MAINT-147. Creating a link revalidates the page, and the refreshed page
// streams in after the action's own answer, in the same response. This keeps
// back everything after the first action's answer, so the answer is in and the
// refresh isn't: what a slow server does for a moment, held open.
async function holdPageRefresh(page: Page) {
  await page.addInitScript(() => {
    const realFetch = window.fetch;
    const released = new Promise<void>((resolve) => window.addEventListener("e2e-release-refresh", () => resolve()));
    let first = true;
    window.fetch = async (input, init) => {
      const response = await realFetch(input, init);
      if (!first || !new Headers(init?.headers).has("next-action")) return response;
      first = false;
      const text = await response.text();
      // Row 0 names the row the answer is in: 0:{"a":"$@1",…} … 1:{"url":…}
      const answerRow = text.match(/^0:\{"a":"\$@(\w+)"/m)?.[1];
      const answerEnd = text.indexOf("\n", text.indexOf(`\n${answerRow}:`) + 1) + 1;
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode(text.slice(0, answerEnd)));
          await released;
          controller.enqueue(encoder.encode(text.slice(answerEnd)));
          controller.close();
        },
      });
      return new Response(body, { status: response.status, headers: response.headers });
    };
  });
  return { release: () => page.evaluate(() => window.dispatchEvent(new Event("e2e-release-refresh"))) };
}

test("Enter sends the email while the page behind the dialog is still refreshing", async ({ page }) => {
  const refresh = await holdPageRefresh(page);
  await gotoHousehold(page);
  const { sent } = await stubInviteEmails(page);
  // The page is hidden from the accessibility tree while the dialog is open.
  const pendingRows = page
    .getByRole("main", { includeHidden: true })
    .getByRole("button", { name: /^Close invite created by /, includeHidden: true });
  await expect(pendingRows).toHaveCount(before.length);
  const { dialog, link, email } = await openInvite(page);
  const token = (await link.inputValue()).split("/").pop();

  await email.fill("anna@squirrel.test");
  await email.press("Enter");
  await expect(page.getByText(format(t.sent, { email: "anna@squirrel.test" }))).toBeVisible();
  expect(sent).toEqual([{ token, email: "anna@squirrel.test" }]);
  // Ready for the next person too, not stuck on "Sending…".
  await expect(email).toBeEditable();
  await expect(dialog.getByRole("button", { name: t.newLink, exact: true })).toBeEnabled();
  // All of that happened before the refresh landed.
  await expect(pendingRows).toHaveCount(before.length);

  await refresh.release();
  await expect(pendingRows).toHaveCount(before.length + 1);
});

test("after a lost answer, only a retry to the same address reuses the link", async ({ page }) => {
  await gotoHousehold(page);
  const { sent, loseNextAnswer } = await stubInviteEmails(page);
  const { dialog, email } = await openInvite(page);

  loseNextAnswer();
  await send(dialog, email, "anna@squirrel.test");
  await expect(page.getByText(t.sendFailed)).toBeVisible();
  await expect(email).toHaveValue("anna@squirrel.test");

  loseNextAnswer();
  await send(dialog, email, "anna@squirrel.test");
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1].token).toBe(sent[0].token);

  await send(dialog, email, "bo@squirrel.test");
  await expect(page.getByText(format(t.sent, { email: "bo@squirrel.test" }))).toBeVisible();
  expect(sent[2].token).not.toBe(sent[0].token);
});

for (const [locale, dict, storageState] of [
  ["en", en, STORAGE_STATE],
  ["sv", sv, STORAGE_STATE_SV],
] as const) {
  test.describe(`invite email field (${locale})`, () => {
    test.use({ storageState });

    test("a mistyped address is worded under the field and stays typed", async ({ page, isMobile }, testInfo) => {
      const d = dict.household.invite as typeof t;
      await gotoHousehold(page, d);
      const { dialog, email } = await openInvite(page, d);
      await expect(dialog.getByText(d.description)).toBeVisible();

      await email.fill("anna@");
      await email.press("Enter");
      const alert = dialog.getByRole("alert");
      await expect(alert).toHaveText(d.emailInvalid);
      await expect(email).toHaveAttribute("aria-invalid", "true");
      await expect(email).toHaveAccessibleDescription(d.emailInvalid);
      await expect(email).toHaveValue("anna@");
      await expect(email).toBeFocused();

      await saveScreenshot(page, testInfo, locale, { pattern: "/dashboard/household/invite", path: PATH });
      if (isMobile) {
        // The smallest phone we support (M1/M3).
        await page.setViewportSize({ width: 320, height: 700 });
        await expectNoHorizontalOverflow(page);
        await expectTouchTargets(page);
        await expectTargetsApart(dialog);
      }

      await email.fill("anna@squirrel.test");
      await expect(alert).toHaveCount(0);
      await expect(email).not.toHaveAttribute("aria-invalid", "true");
    });
  });
}
