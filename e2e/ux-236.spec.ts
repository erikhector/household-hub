import { expect, test, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format } from "@/lib/i18n/format";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import {
  clickListSetting,
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  gotoRevealed,
  LOCALES,
  setLocaleCookie,
  waitForDialogHistory,
} from "./ui";

// UX-236: the list row wrote "× 1,5 kg" to a Swedish user while the dock,
// the share page, the put-away sheet and every pre-filled field said "1.5".
// Every shopping amount and price now follows the viewer's language, and a
// field saved as it opened leaves the stored number alone. The receipt
// dialogs' review steps are in receipt-scan-dropped.spec.ts, which can hold
// a scan. Lists are written straight to Postgres, in this worker's
// household, and removed again.

const DICTS = { en, sv };
const PREFIX = "e2e-ux236";
const ID_LIKE = `${PREFIX}-%`;

type Row = { name: string; quantity: number; unit: string; price?: number; bought?: "waiting" | "putAway"; itemId?: string };
type StoredRow = { quantity: number; estimatedPrice: number | null; putAwayAt: Date | null };

async function seedItem(name: string, unit: string, category = "Uncategorized") {
  const id = uniqueId(`${PREFIX}-inv`);
  await withDb((client) =>
    client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, $4, 0, $5, now())`,
      [id, E2E_HOUSEHOLD.id, name, category, unit],
    ),
  );
  return id;
}

async function seedList(rows: Row[], shareToken?: string) {
  const listId = uniqueId(`${PREFIX}-list`);
  const name = unique("Decimals");
  await withDb(async (client) => {
    await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      listId,
      E2E_HOUSEHOLD.id,
      name,
    ]);
    for (const row of rows) {
      await client.query(
        `INSERT INTO "ShoppingListItem"
           (id, "shoppingListId", name, quantity, unit, "estimatedPrice", purchased, "checkedOffAt", "putAwayAt", "inventoryItemId")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          uniqueId(`${PREFIX}-row`),
          listId,
          row.name,
          row.quantity,
          row.unit,
          row.price ?? null,
          row.bought !== undefined,
          row.bought ? new Date() : null,
          row.bought === "putAway" ? new Date() : null,
          row.itemId ?? null,
        ],
      );
    }
    if (shareToken) {
      await client.query(`INSERT INTO "ShoppingListShareLink" (id, "shoppingListId", token) VALUES ($1, $2, $3)`, [
        uniqueId(`${PREFIX}-link`),
        listId,
        shareToken,
      ]);
    }
  });
  return { listId, name, path: `/dashboard/shopping-list/${listId}` };
}

async function stored(listId: string, name: string): Promise<StoredRow> {
  return withDb(async (client) => {
    const { rows } = await client.query<StoredRow>(
      `SELECT quantity, "estimatedPrice", "putAwayAt" FROM "ShoppingListItem" WHERE "shoppingListId" = $1 AND name = $2`,
      [listId, name],
    );
    return rows[0];
  });
}

test.afterAll(async () => {
  await withDb(async (client) => {
    for (const table of ["ShoppingList", "InventoryItem"]) {
      await client.query(`DELETE FROM "${table}" WHERE id LIKE $1 AND "householdId" = $2`, [ID_LIKE, E2E_HOUSEHOLD.id]);
    }
    await client.query(`DELETE FROM "Transaction" WHERE "householdId" = $1 AND description LIKE '%Decimals %'`, [
      E2E_HOUSEHOLD.id,
    ]);
  });
});

for (const locale of LOCALES) {
  test.describe(`shopping amounts in the viewer's language (${locale})`, () => {
    // Signed in, the language comes from the account (e2e/seed.ts).
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
    });

    const dict = DICTS[locale].shoppingList;
    /** "1.5" as this viewer writes it. */
    const n = (value: string) => (locale === "sv" ? value.replace(".", ",") : value);

    async function openList(page: Page, path: string) {
      await gotoRevealed(page, path);
      await expectHydrated(page.getByRole("combobox", { name: dict.smartAdd.inputLabel }));
      await expectRouterPatched(page);
    }

    test("the dock, the printed list and the share page", async ({ page, context, baseURL }) => {
      const name = unique("Potatoes");
      const token = `${uniqueId(PREFIX)}-token`;
      const { path } = await seedList([{ name, quantity: 1.5, unit: "kg", price: 24.5 }], token);
      const label = `${name} × ${n("1.5")} kg`;

      await openList(page, path);
      const dockRow = page.getByRole("button", { name: format(dict.shoppingMode.tickAriaLabel, { item: label }), exact: true });
      await expect(dockRow).toBeVisible();
      await expect(dockRow).toHaveText(label);
      await expect(page.locator("[data-print-list]")).toContainText(label);
      await expectNoHorizontalOverflow(page);

      await setLocaleCookie(context, baseURL!, locale);
      await page.goto(`/share/shopping-list/${token}`);
      await expect(page.getByText(label, { exact: true })).toBeVisible();
      await expectNoHorizontalOverflow(page);
    });

    test("the put-away sheet, saved as it opens", async ({ page }) => {
      const name = unique("Flour");
      const itemId = await seedItem(name, "kg");
      const { listId, path } = await seedList([{ name, quantity: 1.5, unit: "kg", price: 24.5, bought: "waiting", itemId }]);
      // The link opens the sheet as the page hydrates, so the sheet itself is
      // the sign that React is up (the page behind it is inert by then).
      await page.goto(`${path}?putAway=1`);

      const sheet = page.getByRole("dialog", { name: dict.putAway.title });
      await expect(sheet.getByText(`× ${n("1.5")} kg`, { exact: true })).toBeVisible();
      await sheet.getByRole("button", { name: format(dict.putAway.editRowAriaLabel, { name }) }).click();
      await expect(sheet.getByRole("textbox", { name: format(dict.putAway.quantityAriaLabel, { name }) })).toHaveValue(n("1.5"));
      await expectNoHorizontalOverflow(page);

      await sheet.getByRole("button", { name: dict.putAway.confirmAll, exact: true }).click();
      await waitForDialogHistory(page);
      await expect.poll(async () => (await stored(listId, name)).putAwayAt).not.toBeNull();
      expect(await stored(listId, name)).toMatchObject({ quantity: 1.5, estimatedPrice: 24.5 });
      const stock = await withDb((client) =>
        client.query<{ quantity: number }>(`SELECT quantity FROM "InventoryItem" WHERE id = $1`, [itemId]),
      );
      expect(stock.rows[0].quantity).toBe(1.5);
    });

    test("the price editor and the edit dialog, saved as they open", async ({ page }) => {
      const potatoes = unique("Potatoes");
      const beef = unique("Beef");
      const { listId, path } = await seedList([
        { name: potatoes, quantity: 1.5, unit: "kg", price: 24.5 },
        { name: beef, quantity: 1250, unit: "g", price: 1249.5 },
      ]);
      await openList(page, path);

      for (const row of [
        { name: potatoes, quantity: "1.5", price: "24.5" },
        { name: beef, quantity: "1250", price: "1249.5" },
      ]) {
        const before = await stored(listId, row.name);

        await page.getByRole("button", { name: format(dict.editPriceAriaLabel, { name: row.name }) }).click();
        const price = page.getByRole("textbox", { name: format(dict.priceInputAriaLabel, { name: row.name }) });
        await expect(price).toHaveValue(n(row.price));
        await page.getByRole("button", { name: dict.savePriceAriaLabel }).click();
        // It only closes once the server took the price.
        await expect(price).toBeHidden();
        expect(await stored(listId, row.name)).toEqual(before);

        if (page.viewportSize()!.width < 640) {
          await page.getByRole("button", { name: format(dict.rowActionsAriaLabel, { name: row.name }) }).click();
          await page.getByRole("menuitem", { name: dict.swipe.edit, exact: true }).click();
        } else {
          await page.getByRole("button", { name: format(dict.editItemAriaLabel, { name: row.name }), exact: true }).click();
        }
        const dialog = page.getByRole("dialog");
        await expect(dialog.getByRole("textbox", { name: dict.editItem.quantityLabel, exact: true })).toHaveValue(n(row.quantity));
        await dialog.getByRole("button", { name: dict.editItem.save, exact: true }).click();
        await waitForDialogHistory(page);
        expect(await stored(listId, row.name)).toEqual(before);
      }
    });

    test("the review of a pasted list", async ({ page }) => {
      const milk = unique("mjölk");
      const { path } = await seedList([]);
      await openList(page, path);
      await page.getByRole("button", { name: dict.moreActions, exact: true }).click();
      await clickListSetting(page, dict.importList.triggerLabel, dict.menuListSettings);
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("textbox").fill(`1,5 l ${milk}`);
      await dialog.getByRole("button", { name: dict.importList.parseButton }).click();
      await expect(dialog.getByRole("textbox", { name: dict.importList.nameLabel, exact: true })).toHaveValue(milk);
      await expect(dialog.getByRole("textbox", { name: dict.importList.quantityLabel, exact: true })).toHaveValue(n("1.5"));
    });

    test("the add line's suggestion and its topped-up toast", async ({ page }) => {
      const listed = unique("Potatoes");
      const other = unique("Butter");
      const { path } = await seedList([{ name: listed, quantity: 1.5, unit: "kg", itemId: await seedItem(listed, "kg") }]);
      await seedItem(other, "kg");
      await openList(page, path);

      const addBox = page.getByRole("combobox", { name: dict.smartAdd.inputLabel });
      await addBox.fill(`1.5 kg ${other}`);
      await expect(page.getByRole("option", { name: other })).toContainText(`${n("1.5")} kg`);
      await addBox.fill(`1.25 kg ${listed}`);
      await addBox.press("Enter");
      await expect(page.locator("[data-sonner-toast]").filter({ hasText: listed })).toContainText(
        `${n("1.5")} kg → ${n("2.75")} kg`,
      );
    });

    test("the amount to log when some bought items have no price", async ({ page }) => {
      const { path } = await seedList([
        { name: unique("Bread"), quantity: 1, unit: "pcs", price: 24.5, bought: "putAway" },
        { name: unique("Jam"), quantity: 1, unit: "pcs", bought: "putAway" },
      ]);
      await openList(page, path);
      await page.getByRole("button", { name: dict.shoppingMode.finishTrip, exact: true }).click();
      await expect(page.getByRole("textbox", { name: dict.partialPrice.amountLabel })).toHaveValue(n("24.5"));
    });

    test("the toast for a row that couldn't be counted", async ({ page }) => {
      const name = unique("Mince");
      const { path } = await seedList([
        { name, quantity: 1.5, unit: "pack", bought: "waiting", itemId: await seedItem(name, "g") },
      ]);
      await openList(page, path);
      await page.getByRole("main").getByRole("button", { name: dict.putAway.everything }).click();
      const toast = page.locator("[data-sonner-toast]").filter({ hasText: name });
      await expect(toast).toContainText(` ${n("1.5")} `);
    });
  });
}
