import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { format } from "@/lib/i18n/format";
import { withDb, unique, uniqueId, uniqueTag } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { E2E_WORKER } from "./seed-data";
import {
  dismissCookieNotice,
  dropServerActions,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  expectTouchTargets,
  LOCALES,
  waitForDialogHistory,
  waitForSheetSettled,
} from "./ui";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";

// MAINT-142: a receipt photo is scanned, and its review saved, in the shop,
// where the signal comes and goes. A dropped scan used to spin for good, a
// dropped Apply stuck on "Applying…" and lost the rows on Escape, and a
// cancelled scan's late lines opened as the next photo's review.

// No service worker: an action can slip past page.route() while the app's
// worker is around (MAINT-138).
test.use({ serviceWorkers: "block" });

const DICTS = { en, sv };
const LIST_PREFIX = "e2e-maint142";
const ID_LIKE = `${LIST_PREFIX}-w${E2E_WORKER}-%`;
/** Registered receipts and the items they create get ids from the app, so
 * they're cleaned up by this word in their names. */
const REGISTERED = "Dropped receipt";

// A valid 1x1 PNG: fileToResizedDataUrl needs a decodable image.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test.afterAll(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "ShoppingList" WHERE "householdId" = $1 AND (id LIKE $2 OR name LIKE $3)`, [
      E2E_HOUSEHOLD.id,
      ID_LIKE,
      `${REGISTERED}%`,
    ]);
    await client.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND name LIKE $2`, [
      E2E_HOUSEHOLD.id,
      `${REGISTERED}%`,
    ]);
  });
});

/** A list with one unticked row, or more; `itemName` is the first. */
async function seedList(rows = 1) {
  const listId = uniqueId(LIST_PREFIX);
  const itemName = unique("Dropped milk");
  await withDb(async (client) => {
    await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      listId,
      E2E_HOUSEHOLD.id,
      unique("Dropped scan"),
    ]);
    for (let i = 0; i < rows; i++) {
      await client.query(
        `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, quantity, unit) VALUES ($1, $2, $3, 1, 'pcs')`,
        [uniqueId(`${LIST_PREFIX}-item`), listId, i === 0 ? itemName : unique("Dropped filler")],
      );
    }
  });
  return { listId, itemName };
}

const isAction = (route: Route) => route.request().method() === "POST" && "next-action" in route.request().headers();
const isScan = (route: Route) => isAction(route) && (route.request().postData() ?? "").includes("data:image");

async function setPhoto(page: Page) {
  await page
    .locator('input[type="file"]:not([capture])')
    .first()
    .setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: PNG });
}

/** The first photo goes through the button: tapping it is what loads the
 * dialog's code, file inputs included. */
async function pickPhoto(page: Page, button: string, choosePhoto: string) {
  const opener = page.getByRole("main").getByRole("button", { name: button, exact: true });
  await expectHydrated(opener);
  await expectRouterPatched(page);
  await opener.click();
  await page.getByRole("menuitem", { name: choosePhoto }).click();
  await setPhoto(page);
}

/** Holds every scan until its turn: `arrived(n)` waits for the nth one to
 * reach the server's door, `answer(n, lines)` lets it come back. */
async function holdScans(page: Page) {
  const scans: Route[] = [];
  await page.route("**/*", (route) => {
    if (!isScan(route)) return route.fallback();
    scans.push(route);
  });
  return {
    arrived: (n: number) => expect.poll(() => scans.length, { timeout: 20_000 }).toBe(n),
    answer: (n: number, lines: { name: string; quantity: number; price: number }[]) =>
      scans[n - 1].fulfill({
        status: 200,
        contentType: "text/x-component",
        body: `0:{"a":"$@1","f":"","b":"e2e"}\n1:${JSON.stringify({ lines, currency: "SEK" })}\n`,
      }),
  };
}

/** Taps Apply on a request that hangs, then never arrives. Escape in between
 * must not throw the review away. */
async function dropApply(page: Page, dialog: Locator, t: { apply: string; applying: string; discard: { title: string } }) {
  let drop!: () => void;
  const gate = new Promise<void>((resolve) => (drop = resolve));
  const handler = async (route: Route) => {
    if (!isAction(route)) return route.fallback();
    await gate;
    return route.abort("connectionfailed");
  };
  await page.route("**/*", handler);
  await dialog.getByRole("button", { name: t.apply, exact: true }).click();
  await expect(dialog.getByRole("button", { name: t.applying, exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: t.discard.title })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: t.applying, exact: true })).toBeVisible();
  drop();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await page.unroute("**/*", handler);
}

for (const locale of LOCALES) {
  const dict = DICTS[locale].shoppingList;

  test.describe(locale, () => {
    // Signed-in pages follow the account's language, not the cookie.
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });

    test("list receipt: a dropped scan offers typing, a dropped Apply keeps the prices", async ({ page, isMobile }) => {
      const t = dict.receiptScan;
      const { listId, itemName } = await seedList();
      await page.goto(`/dashboard/shopping-list/${listId}`);
      const connection = await dropServerActions(page);
      await pickPhoto(page, t.scanButton, t.choosePhoto);

      const dialog = page.getByRole("dialog", { name: t.dialogTitle });
      await expect(dialog.getByRole("alert")).toHaveText(t.analysisFailedError);
      await connection.restore();
      if (isMobile) await expectTargetsApart(dialog);
      await dialog.getByRole("button", { name: t.enterByHand }).click();
      const price = dialog.getByRole("textbox", { name: t.priceLabel });
      await price.fill("45");

      await dropApply(page, dialog, t);
      await expect(dialog.getByRole("alert")).toHaveText(t.unconfirmedError);
      await expect(dialog.getByRole("alert")).toBeInViewport();
      await expect(price).toHaveValue("45");
      await expect(dialog.getByRole("button", { name: t.cancel, exact: true })).toBeEnabled();
      if (isMobile) await expectTouchTargets(page);
      await expectNoHorizontalOverflow(page);

      await dialog.getByRole("button", { name: t.apply, exact: true }).click();
      await expect(dialog).toHaveCount(0);
      const [row] = await withDb(
        async (client) =>
          (await client.query(`SELECT "estimatedPrice" FROM "ShoppingListItem" WHERE "shoppingListId" = $1 AND name = $2`, [listId, itemName])).rows,
      );
      expect(row.estimatedPrice).toBe(45);
    });

    test("Register receipt: a dropped scan offers typing, a dropped Apply keeps the lines", async ({ page, isMobile }) => {
      const t = dict.registerReceipt;
      const name = `${REGISTERED} ${uniqueTag()}`;
      await page.goto("/dashboard/shopping-list");
      let connection = await dropServerActions(page);
      await pickPhoto(page, t.button, t.choosePhoto);

      const dialog = page.getByRole("dialog", { name: t.dialogTitle });
      await expect(dialog.getByRole("alert")).toHaveText(t.analysisFailedError);
      await connection.restore();
      await dialog.getByRole("button", { name: t.enterByHand }).click();
      await dialog.locator("#register-receipt-name").fill(name);
      const price = dialog.getByRole("textbox", { name: t.priceLabel, exact: true });
      await price.fill("30");
      const createNew = dialog.getByRole("button", { name: t.createNew, exact: true });
      await createNew.click();
      await expect(createNew).toHaveAttribute("aria-pressed", "true");
      // Last, and left with Tab: an open suggestion list hides the rest.
      const itemName = dialog.getByRole("combobox", { name: t.itemNameLabel, exact: true });
      await itemName.fill(name);
      await page.keyboard.press("Tab");

      await dropApply(page, dialog, t);
      await expect(dialog.getByRole("alert")).toHaveText(t.unconfirmedError);
      await expect(dialog.getByRole("alert")).toBeInViewport();
      await expect(price).toHaveValue("30");
      await expect(itemName).toHaveValue(name);
      const cancel = dialog.getByRole("button", { name: t.cancel, exact: true });
      await expect(cancel).toBeEnabled();
      if (isMobile) {
        await expectTouchTargets(page);
        await expectTargetsApart(createNew.locator(".."));
      }
      await expectNoHorizontalOverflow(page);

      // Only the answer is lost this time: the same message, and it's true,
      // since the list is there after a reload.
      connection = await dropServerActions(page, "response");
      await dialog.getByRole("button", { name: t.apply, exact: true }).click();
      await expect.poll(connection.dropped).toBe(1);
      await expect(dialog.getByRole("alert")).toHaveText(t.unconfirmedError);
      await expect(price).toHaveValue("30");
      await connection.restore();
      await cancel.click();
      const discard = page.getByRole("dialog", { name: t.discard.title });
      await waitForSheetSettled(discard);
      await discard.getByRole("button", { name: t.discard.discard, exact: true }).click();
      await waitForDialogHistory(page);
      await page.reload();
      await expect(page.getByRole("main").getByText(name).first()).toBeVisible();
    });

    test("list receipt: a dropped 'add as new item' keeps the draft and can be sent again", async ({ page }) => {
      const t = dict.receiptScan;
      const { listId } = await seedList();
      const line = unique("Zucchini");
      const scans = await holdScans(page);
      await page.goto(`/dashboard/shopping-list/${listId}`);
      await pickPhoto(page, t.scanButton, t.choosePhoto);
      await scans.arrived(1);
      await scans.answer(1, [{ name: line, quantity: 2, price: 30 }]);

      const dialog = page.getByRole("dialog", { name: t.dialogTitle });
      await dialog.getByTitle(format(t.addAsNewItem, { name: line })).click();
      const draftName = dialog.getByRole("combobox", { name: t.newItemNameLabel, exact: true });
      const edited = `${line} edited`;
      await draftName.fill(edited);
      await page.keyboard.press("Tab");
      const add = dialog.getByRole("button", { name: t.confirmAddItem, exact: true });

      const connection = await dropServerActions(page);
      await add.click();
      await expect(dialog.getByRole("alert")).toHaveText(t.unconfirmedError);
      expect(connection.dropped()).toBe(1);
      await expect(draftName).toHaveValue(edited);
      await expect(add).toBeEnabled();
      await connection.restore();

      await add.click();
      await expect(draftName).toHaveCount(0);
      await expect(dialog.getByRole("combobox", { name: t.matchLabel })).toHaveValue(edited);
    });

    for (const receipt of ["list", "register"] as const) {
      test(`${receipt} receipt: a cancelled scan never opens as the next photo's review`, async ({ page }) => {
        const t = receipt === "list" ? dict.receiptScan : dict.registerReceipt;
        const button = receipt === "list" ? dict.receiptScan.scanButton : dict.registerReceipt.button;
        const url = receipt === "list" ? `/dashboard/shopping-list/${(await seedList()).listId}` : "/dashboard/shopping-list";
        const [first, second] = [unique("First photo"), unique("Second photo")];
        const scans = await holdScans(page);
        await page.goto(url);
        await pickPhoto(page, button, t.choosePhoto);
        await scans.arrived(1);

        const dialog = page.getByRole("dialog", { name: t.dialogTitle });
        await dialog.getByRole("button", { name: t.cancel, exact: true }).click();
        await waitForDialogHistory(page);
        await setPhoto(page);
        await expect(dialog.getByText(t.analyzing)).toBeVisible();

        // Next sends one action at a time, so the second scan going out means
        // the page has already dealt with the first one's answer.
        await scans.answer(1, [{ name: first, quantity: 1, price: 10 }]);
        await scans.arrived(2);
        await expect(dialog.getByText(t.analyzing)).toBeVisible();
        await expect(dialog.getByRole("button", { name: t.apply, exact: true })).toHaveCount(0);

        await scans.answer(2, [{ name: second, quantity: 1.5, price: 24.5 }]);
        // The amounts are in the viewer's language (UX-236).
        const n = (value: string) => (locale === "sv" ? value.replace(".", ",") : value);
        await expect(dialog.getByRole("textbox", { name: t.priceLabel, exact: true })).toHaveValue(n("24.5"));
        if (receipt === "list") {
          await expect(dialog.getByText(second)).toBeVisible();
          await expect(dialog.getByText(`${n("1.5")} × ${n("16.33")}`, { exact: true })).toBeVisible();
          await dialog.getByTitle(format(dict.receiptScan.addAsNewItem, { name: second })).click();
          await expect(
            dialog.getByRole("textbox", { name: dict.receiptScan.newItemQuantityLabel, exact: true }),
          ).toHaveValue(n("1.5"));
        } else {
          await expect(
            dialog.getByRole("textbox", { name: dict.registerReceipt.quantityLabel, exact: true }),
          ).toHaveValue(n("1.5"));
          await expect(
            dialog.getByRole("combobox", { name: dict.registerReceipt.itemNameLabel, exact: true }),
          ).toHaveValue(second);
        }
      });

      test(`${receipt} receipt: a second Apply that fails for the same reason shows it again`, async ({ page }) => {
        const t = receipt === "list" ? dict.receiptScan : dict.registerReceipt;
        const button = receipt === "list" ? dict.receiptScan.scanButton : dict.registerReceipt.button;
        const reason = receipt === "list" ? dict.receiptScan.noMatchesError : dict.registerReceipt.noItemsError;
        const url = receipt === "list" ? `/dashboard/shopping-list/${(await seedList(12)).listId}` : "/dashboard/shopping-list";
        await page.goto(url);
        const connection = await dropServerActions(page);
        await pickPhoto(page, button, t.choosePhoto);
        const dialog = page.getByRole("dialog", { name: t.dialogTitle });
        await dialog.getByRole("button", { name: t.enterByHand }).click();
        await connection.restore();
        // Enough blank lines that the top and the error never show together.
        if (receipt === "register") {
          const addLine = dialog.getByRole("button", { name: dict.registerReceipt.addLine, exact: true });
          for (let i = 0; i < 7; i++) await addLine.click();
        }

        const apply = dialog.getByRole("button", { name: t.apply, exact: true });
        const error = dialog.getByRole("alert");
        const top = dialog.getByText(t.manualSubtitle);
        await apply.click();
        await expect(error).toHaveText(reason);
        await expect(error).toBeInViewport();

        await top.scrollIntoViewIfNeeded();
        await expect(top).toBeInViewport();
        await expect(error).not.toBeInViewport();
        await apply.click();
        await expect(error).toHaveText(reason);
        await expect(error).toBeInViewport();
      });
    }
  });
}
