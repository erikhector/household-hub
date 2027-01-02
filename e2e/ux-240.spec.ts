import { expect, test, type Locator, type Page } from "@playwright/test";
import { uniqueId, withDb } from "./db";
import { startOwnSession } from "./session";
import {
  clickRowAction,
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTouchTargets,
  pickComboboxOption,
  waitForDialogHistory,
} from "./ui";

// UX-240: the edit sheet preselected the first pantry item by name, so saving
// any edit to an unlinked row linked it to that item (and with an empty
// pantry created one). Save now links or creates only what was picked.
//
// Each test has its own user and household, since what's in the pantry
// (exactly one unrelated item, or none) is the point.
test.use({ storageState: { cookies: [], origins: [] } });

const PANTRY_NAME = "Crème fraiche";

let userId = "";
let homeId = "";
let listId = "";
let rowId = "";
let pantryId = "";

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  userId = uniqueId("e2e-ux240-user");
  homeId = uniqueId("e2e-ux240-home");
  listId = uniqueId("e2e-ux240-list");
  rowId = uniqueId("e2e-ux240-row");
  pantryId = uniqueId("e2e-ux240-pantry");
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale)
       VALUES ($1, $2, 'unused', 'Ada', now(), 'en')`,
      [userId, `${userId}@squirrel.test`],
    );
    await client.query(`INSERT INTO "Household" (id, name) VALUES ($1, 'UX-240 home')`, [homeId]);
    await client.query(
      `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'OWNER')`,
      [`${homeId}-owner`, homeId, userId],
    );
    await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, 'Groceries')`, [
      listId,
      homeId,
    ]);
    await client.query(
      `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, quantity, unit, purchased)
       VALUES ($1, $2, 'Apples', 6, 'pcs', false)`,
      [rowId, listId],
    );
  });
  await startOwnSession(context, baseURL!, userId);
});

test.afterEach(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "Household" WHERE id = $1`, [homeId]);
    await client.query(`DELETE FROM "User" WHERE id = $1`, [userId]);
  });
});

/** Puts one item in the pantry that has nothing to do with apples. */
async function stockPantry({ linked = false } = {}) {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Dairy & eggs', 1, 'pcs', now())`,
      [pantryId, homeId, PANTRY_NAME],
    );
    if (linked) {
      await client.query(`UPDATE "ShoppingListItem" SET "inventoryItemId" = $1 WHERE id = $2`, [pantryId, rowId]);
    }
  });
}

async function saved() {
  return withDb(async (client) => {
    const row = await client.query(`SELECT "inventoryItemId" FROM "ShoppingListItem" WHERE id = $1`, [rowId]);
    const pantry = await client.query(`SELECT name FROM "InventoryItem" WHERE "householdId" = $1`, [homeId]);
    const aliases = await client.query(`SELECT id FROM "ItemAlias" WHERE "householdId" = $1`, [homeId]);
    return {
      link: row.rows[0].inventoryItemId as string | null,
      pantry: pantry.rows.map((item) => item.name as string),
      aliases: aliases.rowCount,
    };
  });
}

async function openEdit(page: Page): Promise<Locator> {
  await page.goto(`/dashboard/shopping-list/${listId}`);
  await expectHydrated(page.getByRole("checkbox", { name: /^Apples × 6\b/ }));
  await expectRouterPatched(page);
  await clickRowAction(page, { button: "Edit Apples", menu: "More actions for Apples", item: "Edit" });
  const dialog = page.getByRole("dialog", { name: 'Edit "Apples"' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function saveAndReload(page: Page, dialog: Locator) {
  await dialog.getByLabel("Quantity").fill("7");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await waitForDialogHistory(page);
  await page.reload();
  await expect(page.getByRole("checkbox", { name: /^Apples × 7\b/ })).toBeVisible();
}

const matchItem = (page: Page) => page.getByRole("main").getByRole("button", { name: "Match item", exact: true });
const picker = (dialog: Locator) => dialog.getByPlaceholder("Pick an item to link");

test("changing the amount of an unlinked item leaves it unlinked", async ({ page, isMobile }) => {
  await stockPantry();
  const dialog = await openEdit(page);
  await expect(picker(dialog)).toHaveValue("");
  await expectNoHorizontalOverflow(page);
  if (isMobile) await expectTouchTargets(page);

  await saveAndReload(page, dialog);
  await expect(matchItem(page)).toBeVisible();
  expect(await saved()).toEqual({ link: null, pantry: [PANTRY_NAME], aliases: 0 });
});

test("Unlink, then Save, leaves the item unlinked", async ({ page }) => {
  // Linked to an item with a category, so unlinking moves the row to "Other".
  // That remounts the row, so it must not happen while the sheet is open.
  await stockPantry({ linked: true });
  const dialog = await openEdit(page);
  await dialog.getByLabel("Note").fill("Green ones");
  await expect(dialog.getByText(`Linked to ${PANTRY_NAME}`)).toBeVisible();
  await dialog.getByRole("button", { name: "Unlink" }).click();
  await expect(picker(dialog)).toHaveValue("");
  await expect(dialog.getByText(/^Not linked yet/)).toBeVisible();
  await expect(dialog.getByLabel("Note")).toHaveValue("Green ones");

  await saveAndReload(page, dialog);
  await expect(matchItem(page)).toBeVisible();
  await expect(page.getByRole("main").getByText("Green ones")).toBeVisible();
  expect(await saved()).toEqual({ link: null, pantry: [PANTRY_NAME], aliases: 0 });
});

test("Unlink, then Cancel, keeps the link", async ({ page }) => {
  await stockPantry({ linked: true });
  const dialog = await openEdit(page);
  await dialog.getByRole("button", { name: "Unlink" }).click();
  await expect(picker(dialog)).toHaveValue("");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await waitForDialogHistory(page);

  await page.reload();
  await expect(page.getByRole("checkbox", { name: /^Apples × 6\b/ })).toBeVisible();
  await expect(matchItem(page)).toHaveCount(0);
  expect((await saved()).link).toBe(pantryId);
});

test("picking an item and saving links it", async ({ page }) => {
  await stockPantry();
  const dialog = await openEdit(page);
  await picker(dialog).click();
  await pickComboboxOption(page.getByRole("option", { name: `${PANTRY_NAME} · Dairy & eggs` }));

  await saveAndReload(page, dialog);
  await expect(matchItem(page)).toHaveCount(0);
  expect((await saved()).link).toBe(pantryId);
});

test("Change keeps the link until another item is picked", async ({ page }) => {
  await stockPantry({ linked: true });
  const dialog = await openEdit(page);
  await dialog.getByRole("button", { name: "Change" }).click();
  await expect(dialog.getByText(`Linked to ${PANTRY_NAME}`)).toBeVisible();
  await picker(dialog).fill("");

  await saveAndReload(page, dialog);
  await expect(matchItem(page)).toHaveCount(0);
  expect((await saved()).link).toBe(pantryId);
});

test("with an empty pantry, changing the amount adds no pantry item", async ({ page, isMobile }) => {
  const dialog = await openEdit(page);
  await expect(dialog.getByRole("checkbox", { name: "Create an inventory item when I save" })).not.toBeChecked();
  if (isMobile) await expectTouchTargets(page);

  await saveAndReload(page, dialog);
  await expect(matchItem(page)).toBeVisible();
  expect(await saved()).toEqual({ link: null, pantry: [], aliases: 0 });
});

test("with an empty pantry, ticking the box creates and links the item", async ({ page }) => {
  const dialog = await openEdit(page);
  await dialog.getByRole("checkbox", { name: "Create an inventory item when I save" }).check();
  await dialog.getByRole("combobox", { name: "Category", exact: true }).fill("Produce");

  await saveAndReload(page, dialog);
  await expect(matchItem(page)).toHaveCount(0);
  const after = await saved();
  expect(after.pantry).toEqual(["Apples"]);
  expect(after.link).not.toBeNull();
});
