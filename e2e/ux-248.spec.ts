import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { unique, uniqueId, withDb } from "./db";
import { startOwnSession } from "./session";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectTargetsApart,
  expectTouchTargets,
  gotoRevealed,
  LOCALES,
  type Locale,
  saveScreenshot,
} from "./ui";

// UX-248: the verify-email banner on a small phone and at 200% text. The
// seeded users are verified, so no other spec renders it, and this one signs
// in as an unverified user of its own rather than touching a shared one.
test.use({ storageState: { cookies: [], origins: [] } });

let userId = "";
let householdId = "";

/** Signs in as this test's user, in `locale` (a signed-in page follows the
 * account's language, not the cookie). */
async function signIn(context: BrowserContext, baseURL: string, locale: Locale) {
  await withDb((c) => c.query(`UPDATE "User" SET "locale" = $2 WHERE "id" = $1`, [userId, locale]));
  await startOwnSession(context, baseURL, userId);
  await dismissCookieNotice(context, baseURL);
}

test.beforeEach(async () => {
  userId = uniqueId("ux248-user");
  householdId = uniqueId("ux248-house");
  await withDb(async (c) => {
    await c.query(
      `INSERT INTO "User" ("id", "email", "passwordHash", "displayName") VALUES ($1, $2, 'none', 'Newcomer')`,
      [userId, `${userId}@squirrel.test`],
    );
    await c.query(`INSERT INTO "Household" ("id", "name") VALUES ($1, $2)`, [householdId, unique("Unverified")]);
    await c.query(`INSERT INTO "HouseholdMember" ("id", "householdId", "userId", "role") VALUES ($1, $2, $3, 'OWNER')`, [
      uniqueId("ux248-member"),
      householdId,
      userId,
    ]);
  });
});
test.afterEach(() =>
  withDb(async (c) => {
    await c.query(`DELETE FROM "Household" WHERE "id" = $1`, [householdId]);
    await c.query(`DELETE FROM "User" WHERE "id" = $1`, [userId]);
  }),
);

function bannerParts(page: Page, dict: typeof en.emailVerification) {
  const message = page.getByText(dict.message, { exact: true });
  const dismiss = page.getByRole("button", { name: dict.dismissAriaLabel });
  return {
    message,
    dismiss,
    resend: page.getByRole("button", { name: dict.resend }),
    // The innermost box holding both, which is the banner itself.
    banner: page.locator("div").filter({ has: message }).filter({ has: dismiss }).last(),
  };
}

const box = async (target: ReturnType<Page["getByRole"]>) => (await target.boundingBox())!;

for (const locale of LOCALES) {
  const dict = (locale === "en" ? en : sv).emailVerification;

  for (const { width, height, zoom } of [
    { width: 320, height: 568, zoom: 100 },
    { width: 412, height: 839, zoom: 200 },
  ]) {
    test(`the verify-email banner fits ${width} px at ${zoom}% text (${locale})`, async ({
      page,
      context,
      baseURL,
    }, testInfo) => {
      await signIn(context, baseURL!, locale);
      await page.setViewportSize({ width, height });
      await gotoRevealed(page, "/dashboard");
      if (zoom !== 100) {
        await page.addStyleTag({ content: `html { font-size: ${zoom}% !important; }` });
        // The app's `large-text:` styles follow once React has hydrated.
        await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
      }

      const { banner, message, resend, dismiss } = bannerParts(page, dict);
      await expect(message).toBeVisible();
      const firstLine = await message.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const { top, bottom, right } = range.getClientRects()[0];
        return { middle: (top + bottom) / 2, right };
      });
      const [bannerBox, messageBox, resendBox, dismissBox] = await Promise.all(
        [banner, message, resend, dismiss].map(box),
      );

      // The ✕ sits on the message's first line, to its right.
      expect(dismissBox.y).toBeLessThan(firstLine.middle);
      expect(dismissBox.y + dismissBox.height).toBeGreaterThan(firstLine.middle);
      expect(dismissBox.x).toBeGreaterThanOrEqual(messageBox.x + messageBox.width);
      expect(dismissBox.x).toBeGreaterThanOrEqual(firstLine.right);
      expect(messageBox.width).toBeGreaterThanOrEqual(bannerBox.width / 2);
      // Only the button drops below the text.
      expect(resendBox.y).toBeGreaterThanOrEqual(messageBox.y + messageBox.height);

      // The banner is outside main, which is what expectNoHorizontalOverflow
      // measures on a phone, so its own contents are checked too.
      await expectNoHorizontalOverflow(page);
      for (const part of [banner, message, resend, dismiss]) {
        expect(await part.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      }
      for (const { x, width: w } of [messageBox, resendBox, dismissBox]) {
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x + w).toBeLessThanOrEqual(width);
      }
      // 44 px is for touch (M3); a mouse gets smaller buttons.
      if (testInfo.project.use.hasTouch) await expectTouchTargets(page);
      await expectTargetsApart(banner);
      await saveScreenshot(page, testInfo, locale, {
        pattern: `/ux-248/${width}-${zoom}`,
        path: "/dashboard",
      });
    });
  }

  test(`the verify-email banner stays one row where it fits (${locale})`, async ({
    page,
    context,
    baseURL,
  }, testInfo) => {
    await signIn(context, baseURL!, locale);
    // A desktop browser's scrollbar takes 15 px of a 412 px window, so the
    // phone width is only a phone's 412 px on a touch project.
    const sizes = testInfo.project.use.hasTouch ? [[412, 839], [1280, 800]] : [[1280, 800]];
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await gotoRevealed(page, "/dashboard");
      const { banner, message, resend, dismiss } = bannerParts(page, dict);
      await expect(message).toBeVisible();
      const [bannerBox, messageBox, resendBox, dismissBox] = await Promise.all(
        [banner, message, resend, dismiss].map(box),
      );
      expect(resendBox.x).toBeGreaterThanOrEqual(messageBox.x + messageBox.width);
      expect(dismissBox.x).toBeGreaterThanOrEqual(resendBox.x + resendBox.width);
      // One 44 px row, its padding and the border: what it was before UX-248.
      expect(bannerBox.height).toBeLessThanOrEqual(61);
      await saveScreenshot(page, testInfo, locale, { pattern: `/ux-248/${width}-100`, path: "/dashboard" });
    }

    const { dismiss } = bannerParts(page, dict);
    await expectHydrated(dismiss);
    await dismiss.click();
    await expect(dismiss).toHaveCount(0);
  });
}
