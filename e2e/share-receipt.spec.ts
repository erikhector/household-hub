import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";
import bcrypt from "bcryptjs";
import { SHARED_RECEIPT_CACHE_NAME, SHOPPING_LIST_CACHE_NAME } from "@/lib/cookie-inventory";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { SHARE_FILE_FIELD, SHARE_POST_PATH } from "@/lib/share-target";
import { unique, uniqueId, withDb } from "./db";
import { E2E_PASSWORD } from "./seed-data";
import { STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { startOwnSession } from "./session";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  expectTouchTargets,
  LOCALES,
  waitForDialogHistory,
  waitForSheetSettled,
} from "./ui";

// GAP-117: the phone's share sheet POSTs a link, text or receipt photo to
// SHARE_POST_PATH. The sheet itself needs a real Android device, so these
// submit the same multipart form from a page. With the service worker running
// it answers the POST and keeps a photo; blocked, the route handler does.

const DICTS = { en, sv };

// A valid 1x1 PNG: the photo is shown, then resized before the scan.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

/** Submits what the share sheet would, as a navigation. */
async function share(page: Page, fields: { text?: string; url?: string; photo?: boolean }) {
  await page.evaluate(
    ({ action, fileField, png, fields: { photo, ...texts } }) => {
      const form = document.createElement("form");
      form.method = "POST";
      form.enctype = "multipart/form-data";
      form.action = action;
      for (const [name, value] of Object.entries(texts)) {
        const input = document.createElement("textarea");
        input.name = name;
        input.value = value;
        form.append(input);
      }
      if (photo) {
        const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
        const files = new DataTransfer();
        files.items.add(new File([bytes], "receipt.png", { type: "image/png" }));
        const input = document.createElement("input");
        input.type = "file";
        input.name = fileField;
        input.files = files.files;
        form.append(input);
      }
      document.body.append(form);
      // Not inside evaluate's own turn, which the navigation would cut off.
      setTimeout(() => form.submit());
    },
    { action: SHARE_POST_PATH, fileField: SHARE_FILE_FIELD, png: PNG, fields },
  );
}

/** Opens a page the service worker controls, so it answers the next share. */
async function openWithWorker(page: Page, path: string) {
  await page.goto(path);
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), { timeout: 20_000 })
    .toBe(true);
}

const photoKept = (page: Page) => page.evaluate((name) => caches.has(name), SHARED_RECEIPT_CACHE_NAME);

const isScan = (route: Route) =>
  route.request().method() === "POST" &&
  "next-action" in route.request().headers() &&
  (route.request().postData() ?? "").includes("data:image");

/** Answers the scan instead of the server. */
const answerScan = (route: Route, result: object) =>
  route.fulfill({
    status: 200,
    contentType: "text/x-component",
    body: `0:{"a":"$@1","f":"","b":"e2e"}\n1:${JSON.stringify(result)}\n`,
  });

/** An action can slip past page.route() while the worker is around
 * (MAINT-138), so once it has kept the photo the scan goes around it. */
async function bypassWorker(page: Page, context: BrowserContext) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setBypassServiceWorker", { bypass: true });
}

for (const locale of LOCALES) {
  const dict = DICTS[locale];
  const t = dict.shoppingList.registerReceipt;

  test.describe(locale, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });

    test("a shared photo waits in the receipt dialog until Read receipt is tapped", async ({
      page,
      context,
      isMobile,
    }) => {
      const line = unique("Shared milk");
      let scans = 0;
      await page.route("**/*", (route) => {
        if (!isScan(route)) return route.fallback();
        scans += 1;
        return answerScan(route, { lines: [{ name: line, quantity: 1, price: 20 }], currency: "SEK" });
      });
      await openWithWorker(page, "/dashboard/tasks");
      await share(page, { photo: true, text: "My receipt" });

      const dialog = page.getByRole("dialog", { name: t.dialogTitle });
      await expect(dialog).toBeVisible({ timeout: 20_000 });
      await expect(page).toHaveURL(/\/dashboard\/shopping-list$/);
      const photo = dialog.getByRole("img", { name: t.sharedPhotoAlt });
      await expect(photo).toBeVisible();
      await expect.poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
      expect(await photoKept(page)).toBe(true);

      // A reload in between loses nothing (M8).
      await page.reload();
      await expect(photo).toBeVisible({ timeout: 20_000 });
      const read = dialog.getByRole("button", { name: t.readReceipt, exact: true });
      await expect(read).toBeInViewport();
      if (isMobile) {
        await expectTouchTargets(page);
        await expectTargetsApart(dialog);
      }
      await expectNoHorizontalOverflow(page);
      expect(scans).toBe(0);

      await bypassWorker(page, context);
      await expectHydrated(read);
      await expectRouterPatched(page);
      await read.click();
      await expect(dialog.getByRole("combobox", { name: t.itemNameLabel, exact: true })).toHaveValue(line, {
        timeout: 20_000,
      });
      expect(scans).toBe(1);

      await dialog.getByRole("button", { name: t.cancel, exact: true }).click();
      const discard = page.getByRole("dialog", { name: t.discard.title });
      await waitForSheetSettled(discard);
      await discard.getByRole("button", { name: t.discard.discard, exact: true }).click();
      await expect(dialog).toHaveCount(0);
      expect(await photoKept(page)).toBe(false);
    });

    test("a shared photo can be read again after a failed read", async ({ page, context, isMobile }) => {
      const line = unique("Retried milk");
      let scans = 0;
      await page.route("**/*", (route) => {
        if (!isScan(route)) return route.fallback();
        scans += 1;
        return answerScan(
          route,
          scans === 1
            ? { error: "provider_busy" }
            : { lines: [{ name: line, quantity: 1, price: 20 }], currency: "SEK" },
        );
      });
      await openWithWorker(page, "/dashboard/tasks");
      await share(page, { photo: true });
      const dialog = page.getByRole("dialog", { name: t.dialogTitle });
      const read = dialog.getByRole("button", { name: t.readReceipt, exact: true });
      await expect(read).toBeVisible({ timeout: 20_000 });
      await bypassWorker(page, context);
      await expectHydrated(read);
      await expectRouterPatched(page);
      await read.click();

      await expect(dialog.getByRole("alert")).toHaveText(t.providerBusyError, { timeout: 20_000 });
      expect(await photoKept(page)).toBe(true);
      await expect(read).toBeInViewport();
      if (isMobile) {
        await expectTouchTargets(page);
        await expectTargetsApart(dialog);
      }
      await expectNoHorizontalOverflow(page);

      await read.click();
      await expect(dialog.getByRole("combobox", { name: t.itemNameLabel, exact: true })).toHaveValue(line, {
        timeout: 20_000,
      });
      expect(scans).toBe(2);
      await expect.poll(() => photoKept(page)).toBe(false);
    });

    test.describe("without the service worker", () => {
      test.use({ serviceWorkers: "block" });

      test("a shared photo is asked for on the shopping lists page, once", async ({ page }) => {
        await page.goto("/dashboard/tasks");
        await share(page, { photo: true });
        await expect(page.getByText(t.sharedPhotoLost)).toBeVisible({ timeout: 20_000 });
        await expect(page).toHaveURL(/\/dashboard\/shopping-list$/);
        await expect(page.getByRole("main").getByRole("button", { name: t.button, exact: true })).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCount(0);
      });
    });
  });
}

test("cancelling a shared photo deletes it, and the next visit doesn't show it", async ({ page }) => {
  const t = en.shoppingList.registerReceipt;
  await openWithWorker(page, "/dashboard/tasks");
  await share(page, { photo: true });
  const dialog = page.getByRole("dialog", { name: t.dialogTitle });
  const cancel = dialog.getByRole("button", { name: t.cancel, exact: true });
  await expect(cancel).toBeVisible({ timeout: 20_000 });
  await expectHydrated(cancel);
  await cancel.click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => photoKept(page)).toBe(false);

  await waitForDialogHistory(page);
  await page.reload();
  // The dialog's code loads on a tap here, so its menu opening (and no
  // dialog) shows the page looked and found no photo.
  const opener = page.getByRole("main").getByRole("button", { name: t.button, exact: true });
  await expectHydrated(opener);
  await expectRouterPatched(page);
  await opener.click();
  await expect(page.getByRole("menuitem", { name: t.choosePhoto })).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

for (const serviceWorkers of ["allow", "block"] as const) {
  test.describe(`links and text, service worker: ${serviceWorkers}`, () => {
    test.use({ serviceWorkers });
    const open = (page: Page) =>
      serviceWorkers === "allow" ? openWithWorker(page, "/dashboard/tasks") : page.goto("/dashboard/tasks");

    test("a posted link opens the recipe dialog, posted text the paste dialog", async ({ page }) => {
      const link = "https://example.com/recipes/pasta?a=1&b=2";
      await open(page);
      await share(page, { url: link });
      const recipe = page.getByRole("dialog", { name: en.mealPlanning.newRecipeDialogTitle });
      await expect(recipe.getByLabel(en.mealPlanning.importUrlLabel)).toHaveValue(link, { timeout: 20_000 });

      await open(page);
      await share(page, { text: "Milk 1 l\nEggs x12" });
      const paste = page.getByRole("dialog", { name: en.shoppingList.importList.dialogTitle });
      await expect(paste.getByRole("textbox")).toHaveValue("Milk 1 l\nEggs x12", { timeout: 20_000 });
    });
  });
}

test.describe("logged out", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  // A user of its own: a logout must not end the worker's shared session.
  let userId = "";
  let homeId = "";

  test.beforeEach(async () => {
    userId = uniqueId("e2e-gap117-user");
    homeId = uniqueId("e2e-gap117-home");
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
      // Shared text goes to the active list.
      await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
        uniqueId("e2e-gap117-list"),
        homeId,
        unique("Shared shop"),
      ]);
    });
  });

  test.afterEach(async () => {
    await withDb(async (client) => {
      await client.query(`DELETE FROM "Household" WHERE id = $1`, [homeId]);
      await client.query(`DELETE FROM "User" WHERE id = $1`, [userId]);
    });
  });

  async function logIn(page: Page) {
    await expect(page).toHaveURL(/\/login\?next=/, { timeout: 20_000 });
    const submit = page.getByRole("button", { name: en.auth.login.submit });
    await expectHydrated(submit);
    await page.getByLabel(en.auth.login.email).fill(`${userId}@squirrel.test`);
    await page.getByLabel(en.auth.login.password, { exact: true }).fill(E2E_PASSWORD);
    await submit.click();
  }

  test("a shared photo, link and text each reach their dialog after login", async ({ page, context }) => {
    await openWithWorker(page, "/login");
    await share(page, { photo: true });
    await logIn(page);
    const receipt = page.getByRole("dialog", { name: en.shoppingList.registerReceipt.dialogTitle });
    await expect(receipt.getByRole("img", { name: en.shoppingList.registerReceipt.sharedPhotoAlt })).toBeVisible({
      timeout: 20_000,
    });

    await forgetSession(context);
    await openWithWorker(page, "/login");
    const link = "https://example.com/recipes/soup";
    await share(page, { url: link });
    await logIn(page);
    const recipe = page.getByRole("dialog", { name: en.mealPlanning.newRecipeDialogTitle });
    await expect(recipe.getByLabel(en.mealPlanning.importUrlLabel)).toHaveValue(link, { timeout: 20_000 });

    await forgetSession(context);
    await openWithWorker(page, "/login");
    await share(page, { text: "Milk 1 l\nEggs x12" });
    await logIn(page);
    const paste = page.getByRole("dialog", { name: en.shoppingList.importList.dialogTitle });
    await expect(paste.getByRole("textbox")).toHaveValue("Milk 1 l\nEggs x12", { timeout: 20_000 });
  });

  /** The profile with a shared photo waiting, put there directly since
   * sharing would open the dialog over the page. The offline list's cache
   * goes with it. */
  async function openProfileWithPhoto(page: Page, query = "") {
    await openWithWorker(page, `/dashboard/profile${query}`);
    await page.evaluate(
      async ([receipt, list]) => {
        const cache = await caches.open(receipt);
        await cache.put("/~shared-receipt", new Response("photo", { headers: { "Content-Type": "image/png" } }));
        await caches.open(list);
      },
      [SHARED_RECEIPT_CACHE_NAME, SHOPPING_LIST_CACHE_NAME],
    );
  }

  const listKept = (page: Page) => page.evaluate((name) => caches.has(name), SHOPPING_LIST_CACHE_NAME);

  test("changing the password deletes a photo nobody has read, a wrong password keeps it", async ({
    page,
    context,
    baseURL,
  }) => {
    const t = en.profile.passwordForm;
    await startOwnSession(context, baseURL!, userId);
    await openProfileWithPhoto(page);
    const form = page.locator("form").filter({ has: page.getByLabel(t.newPasswordLabel, { exact: true }) });
    const save = form.getByRole("button", { name: t.save });
    await expectHydrated(save);
    await expectRouterPatched(page);
    const submitWith = async (current: string) => {
      await form.getByLabel(t.currentPasswordLabel, { exact: true }).fill(current);
      await form.getByLabel(t.newPasswordLabel, { exact: true }).fill("another-password-1");
      await form.getByLabel(t.confirmPasswordLabel, { exact: true }).fill("another-password-1");
      await save.click();
    };
    await submitWith("not-the-password");
    await expect(form.getByRole("alert")).toBeVisible({ timeout: 20_000 });
    expect(await photoKept(page)).toBe(true);
    expect(await listKept(page)).toBe(true);

    await submitWith(E2E_PASSWORD);
    await expect(page).toHaveURL(/\/login/, { timeout: 20_000 });
    await expect.poll(() => photoKept(page)).toBe(false);
    await expect.poll(() => listKept(page)).toBe(false);
  });

  test("deleting the account deletes a photo nobody has read, a wrong password keeps it", async ({
    page,
    context,
    baseURL,
  }) => {
    const t = en.profile.deleteAccount;
    await startOwnSession(context, baseURL!, userId);
    // The danger zone is collapsed without this.
    await openProfileWithPhoto(page, "?open=danger");
    const open = page.getByRole("button", { name: t.trigger });
    await expectHydrated(open);
    await expectRouterPatched(page);
    await open.click();
    const dialog = page.getByRole("dialog", { name: t.title });
    const password = dialog.getByLabel(t.confirmLabel);
    const confirm = dialog.getByRole("button", { name: t.confirmButton });
    await password.fill("not-the-password");
    await confirm.click();
    await expect(dialog.getByRole("alert")).toBeVisible({ timeout: 20_000 });
    expect(await photoKept(page)).toBe(true);
    expect(await listKept(page)).toBe(true);

    await password.fill(E2E_PASSWORD);
    await confirm.click();
    await expect(page).toHaveURL(/\/login\?deleted=success/, { timeout: 20_000 });
    await expect.poll(() => photoKept(page)).toBe(false);
    await expect.poll(() => listKept(page)).toBe(false);
  });

  test("logging out deletes a photo nobody has read", async ({ page, context, baseURL }) => {
    await startOwnSession(context, baseURL!, userId);
    await openProfileWithPhoto(page);
    const logOut = page.getByRole("main").getByRole("button", { name: en.nav.logOut });
    await expectHydrated(logOut);
    await expectRouterPatched(page);
    await logOut.click();
    await expect(page).toHaveURL(/\/login$/, { timeout: 20_000 });
    expect(await photoKept(page)).toBe(false);
  });
});

/** Signed out without the app's logout, which would clear the device too. */
async function forgetSession(context: BrowserContext) {
  await context.clearCookies({ name: /session-token/ });
}
