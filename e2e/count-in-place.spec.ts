import { expect, test } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  openRowSheet,
  pickComboboxOption,
} from "./ui";

// Count in place: a row the app can't count is fixed in the dialog the user
// is already in, never on a separate cleanup pass. Put away lists an
// unlinked row as "Not counted" with "Add to pantry" and "Same as…"; Mark as
// cooked lists an unlinked ingredient the same way, with "Same as…" and
// "Don't track", and offers to remember an amount typed for units that
// don't convert. Each test seeds its own rows in this worker's household
// and removes them afterwards.

const LIST = "e2e-cip-list";
const INV = "e2e-cip-inv";
const RECIPE = "e2e-cip-recipe";

async function seedItem(name: string, quantity: number, unit: string): Promise<string> {
  const id = uniqueId(INV);
  await withDb((client) =>
    client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Pantry', $4, $5, now())`,
      [id, E2E_HOUSEHOLD.id, name, quantity, unit],
    ),
  );
  return id;
}

/** A list whose only row is unlinked, ticked in the store and not yet put away. */
async function seedUnlinkedTrip(name: string, quantity: number, unit: string): Promise<string> {
  const listId = uniqueId(LIST);
  await withDb(async (client) => {
    await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      listId,
      E2E_HOUSEHOLD.id,
      unique("Trip"),
    ]);
    await client.query(
      `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, quantity, unit, purchased, "checkedOffAt")
       VALUES ($1, $2, $3, $4, $5, true, now())`,
      [uniqueId("e2e-cip-item"), listId, name, quantity, unit],
    );
  });
  return `/dashboard/shopping-list/${listId}`;
}

/** A recipe for 2 with one ingredient, linked to `itemId` or not. */
async function seedRecipe(ingredient: string, quantity: number, unit: string, itemId: string | null) {
  const id = uniqueId(RECIPE);
  const name = unique("Stew");
  await withDb(async (client) => {
    await client.query(`INSERT INTO "Recipe" (id, "householdId", name, servings) VALUES ($1, $2, $3, 2)`, [
      id,
      E2E_HOUSEHOLD.id,
      name,
    ]);
    await client.query(
      `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit, "inventoryItemId")
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [`${id}-a`, id, ingredient, quantity, unit, itemId],
    );
  });
  return { id, name, ingredientId: `${id}-a` };
}

const stockOf = (itemId: string) =>
  withDb(async (client) => {
    const { rows } = await client.query<{ quantity: number }>(`SELECT quantity FROM "InventoryItem" WHERE id = $1`, [
      itemId,
    ]);
    return Number(rows[0].quantity);
  });

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test.afterAll(async () => {
  await withDb(async (client) => {
    // The meals "I cooked this" created, before their recipes.
    await client.query(
      `DELETE FROM "MealPlanEntry" WHERE "recipeId" LIKE $2
         AND "mealPlanId" IN (SELECT id FROM "MealPlan" WHERE "householdId" = $1)`,
      [E2E_HOUSEHOLD.id, `${RECIPE}-%`],
    );
    for (const [table, prefix] of [
      ["Recipe", RECIPE],
      ["ShoppingList", LIST],
      ["InventoryItem", INV],
    ]) {
      await client.query(`DELETE FROM "${table}" WHERE id LIKE $1 AND "householdId" = $2`, [
        `${prefix}-%`,
        E2E_HOUSEHOLD.id,
      ]);
    }
  });
});

async function openPutAway(page: import("@playwright/test").Page, url: string) {
  await page.goto(url);
  const review = page.getByRole("main").getByRole("button", { name: "Review first" });
  await expectHydrated(review);
  await expectRouterPatched(page);
  await review.click();
  return page.getByRole("dialog", { name: "Put away before you finish?" });
}

test("put away: an unlinked row linked with Same as… gets its stock in the same confirm", async ({ page }) => {
  const itemName = unique("Oat drink");
  const itemId = await seedItem(itemName, 1, "l");
  const rowName = unique("Havre");
  const sheet = await openPutAway(page, await seedUnlinkedTrip(rowName, 2, "l"));

  // Said right under the row, collapsed or not.
  await expect(sheet.getByText("Not counted: it isn't in your pantry yet.")).toBeVisible();
  const choices = sheet.getByRole("radiogroup", { name: `How to count ${rowName}` });
  await expect(choices.getByRole("radio", { name: "Don't count" })).toHaveAttribute("aria-checked", "true");
  await choices.getByRole("radio", { name: "Same as…" }).click();
  await sheet.getByRole("combobox", { name: `Which item ${rowName} is` }).fill(itemName);
  await pickComboboxOption(page.getByRole("option", { name: new RegExp(`^${itemName}`) }));
  await expectNoHorizontalOverflow(page);

  await sheet.getByRole("button", { name: "Put away & finish" }).click();
  await expect(page.getByRole("main").getByText("Trip complete")).toBeVisible();
  await expect.poll(() => stockOf(itemId)).toBe(3);
  // Linked for good, and the name learned for next time.
  const linked = await withDb(async (client) => {
    const { rows } = await client.query<{ inventoryItemId: string | null }>(
      `SELECT "inventoryItemId" FROM "ShoppingListItem" WHERE name = $1`,
      [rowName],
    );
    return rows[0].inventoryItemId;
  });
  expect(linked).toBe(itemId);
});

test("put away: Add to pantry creates the item with the row's stock", async ({ page }) => {
  const rowName = unique("Quinoa");
  const sheet = await openPutAway(page, await seedUnlinkedTrip(rowName, 500, "g"));

  await sheet.getByRole("radiogroup", { name: `How to count ${rowName}` }).getByRole("radio", { name: "Add to pantry" }).click();
  await sheet.getByRole("button", { name: "Put away & finish" }).click();
  await expect(page.getByRole("main").getByText("Trip complete")).toBeVisible();

  const created = await withDb(async (client) => {
    const { rows } = await client.query<{ id: string; quantity: number; unit: string }>(
      `SELECT i.id, i.quantity, i.unit FROM "ShoppingListItem" s JOIN "InventoryItem" i ON i.id = s."inventoryItemId"
       WHERE s.name = $1 AND i."householdId" = $2`,
      [rowName, E2E_HOUSEHOLD.id],
    );
    return rows[0];
  });
  expect(created).toMatchObject({ unit: "g" });
  expect(Number(created.quantity)).toBe(500);
  // Not under this spec's id prefix: removed here rather than in afterAll.
  await withDb((client) =>
    client.query(`DELETE FROM "InventoryItem" WHERE id = $1 AND "householdId" = $2`, [created.id, E2E_HOUSEHOLD.id]),
  );
});

// A16: a blank location means "keep the item's own", so "Set for all" only
// fills rows whose item has none, and each row says where it's going.
test("put away: Set for all location leaves an item that already has a place where it is", async ({ page }) => {
  const frozen = unique("Peas");
  const loose = unique("Lentils");
  const frozenId = await seedItem(frozen, 0, "pcs");
  const looseId = await seedItem(loose, 0, "pcs");
  const listId = uniqueId(LIST);
  await withDb(async (client) => {
    await client.query(`UPDATE "InventoryItem" SET location = 'Freezer' WHERE id = $1 AND "householdId" = $2`, [
      frozenId,
      E2E_HOUSEHOLD.id,
    ]);
    await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      listId,
      E2E_HOUSEHOLD.id,
      unique("Trip"),
    ]);
    for (const [name, itemId] of [
      [frozen, frozenId],
      [loose, looseId],
    ]) {
      await client.query(
        `INSERT INTO "ShoppingListItem" (id, "shoppingListId", "inventoryItemId", name, quantity, unit, purchased, "checkedOffAt")
         VALUES ($1, $2, $3, $4, 1, 'pcs', true, now())`,
        [uniqueId("e2e-cip-item"), listId, itemId, name],
      );
    }
  });
  const sheet = await openPutAway(page, `/dashboard/shopping-list/${listId}`);

  await sheet.getByRole("button", { name: "Set for all…" }).click();
  const forAll = sheet.getByRole("combobox", { name: "Location for all" });
  await forAll.fill("Pantry");
  await forAll.press("Escape");
  // Said on the collapsed row it filled, and not on the other.
  await expect(sheet.getByText(loose).locator("..")).toContainText("to Pantry");
  await expect(sheet.getByText(frozen).locator("..")).not.toContainText("to Pantry");
  await expectNoHorizontalOverflow(page);

  await sheet.getByRole("button", { name: "Put away & finish" }).click();
  await expect(page.getByRole("main").getByText("Trip complete")).toBeVisible();
  const locations = await withDb(async (client) => {
    const { rows } = await client.query<{ id: string; location: string | null }>(
      `SELECT id, location FROM "InventoryItem" WHERE id = ANY($1) AND "householdId" = $2`,
      [[frozenId, looseId], E2E_HOUSEHOLD.id],
    );
    return Object.fromEntries(rows.map((row) => [row.id, row.location]));
  });
  expect(locations).toEqual({ [frozenId]: "Freezer", [looseId]: "Pantry" });
});

test("put away: Set for all fills the best-before date of rows without one", async ({ page }) => {
  const first = unique("Yoghurt");
  const second = unique("Kefir");
  const url = await seedUnlinkedTrip(first, 1, "pcs");
  // A second row on the same list.
  await withDb((client) =>
    client.query(
      `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, quantity, unit, purchased, "checkedOffAt")
       VALUES ($1, $2, $3, 1, 'pcs', true, now())`,
      [uniqueId("e2e-cip-item"), url.split("/").pop(), second],
    ),
  );
  const sheet = await openPutAway(page, url);
  for (const name of [first, second]) {
    await sheet.getByRole("radiogroup", { name: `How to count ${name}` }).getByRole("radio", { name: "Add to pantry" }).click();
  }

  // One typed per row wins over the "for all" value.
  await sheet.getByRole("button", { name: `Edit ${first}` }).click();
  await sheet.getByLabel(`Best-before date for ${first}`).fill("2030-01-01");
  await sheet.getByRole("button", { name: "Set for all…" }).click();
  await sheet.getByLabel("Best-before date for all").fill("2031-06-30");
  await expect(sheet.getByLabel(`Best-before date for ${first}`)).toHaveValue("2030-01-01");
  await sheet.getByRole("button", { name: `Edit ${second}` }).click();
  await expect(sheet.getByLabel(`Best-before date for ${second}`)).toHaveValue("2031-06-30");
  await expectNoHorizontalOverflow(page);

  await sheet.getByRole("button", { name: "Put away & finish" }).click();
  await expect(page.getByRole("main").getByText("Trip complete")).toBeVisible();
  const dates = await withDb(async (client) => {
    const { rows } = await client.query<{ name: string; id: string; expires: string }>(
      `SELECT s.name, i.id, to_char(i."expiresAt", 'YYYY-MM-DD') AS expires
       FROM "ShoppingListItem" s JOIN "InventoryItem" i ON i.id = s."inventoryItemId"
       WHERE s.name = ANY($1) AND i."householdId" = $2`,
      [[first, second], E2E_HOUSEHOLD.id],
    );
    return rows;
  });
  expect(Object.fromEntries(dates.map((row) => [row.name, row.expires]))).toEqual({
    [first]: "2030-01-01",
    [second]: "2031-06-30",
  });
  await withDb((client) =>
    client.query(`DELETE FROM "InventoryItem" WHERE id = ANY($1) AND "householdId" = $2`, [
      dates.map((row) => row.id),
      E2E_HOUSEHOLD.id,
    ]),
  );
});

test("mark as cooked: a Not counted ingredient linked with Same as… comes off now and stays linked", async ({ page }) => {
  const itemName = unique("Chickpeas");
  const itemId = await seedItem(itemName, 5, "pcs");
  const ingredient = unique("Garbanzo");
  const recipe = await seedRecipe(ingredient, 2, "pcs", null);

  await page.goto("/dashboard/meal-planning?tab=recipes");
  const rowSheet = await openRowSheet(page, recipe.name);
  await rowSheet.getByRole("button", { name: "I cooked this", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `I cooked ${recipe.name}` });
  await expect(dialog.getByText("Not counted", { exact: true })).toBeVisible();

  await dialog.getByRole("radiogroup", { name: `How to count ${ingredient}` }).getByRole("radio", { name: "Same as…" }).click();
  await dialog.getByRole("combobox", { name: `Which item ${ingredient} is` }).fill(itemName);
  await pickComboboxOption(page.getByRole("option", { name: itemName, exact: true }));
  await expect(dialog.getByRole("textbox", { name: `Quantity to use for ${itemName}` })).toHaveValue("2");
  await expectNoHorizontalOverflow(page);

  await dialog.getByRole("button", { name: "Mark as cooked", exact: true }).click();
  await expect(page.getByText(/^Marked as cooked — /)).toBeVisible();
  await expect.poll(() => stockOf(itemId)).toBe(3);
  const linkedTo = await withDb(async (client) => {
    const { rows } = await client.query<{ inventoryItemId: string | null }>(
      `SELECT "inventoryItemId" FROM "RecipeIngredient" WHERE id = $1`,
      [recipe.ingredientId],
    );
    return rows[0].inventoryItemId;
  });
  expect(linkedTo).toBe(itemId);
});

test("mark as cooked: an amount typed for units that don't convert can be remembered", async ({ page }) => {
  const itemName = unique("Garlic");
  const itemId = await seedItem(itemName, 10, "pcs");
  const recipe = await seedRecipe(itemName, 2, "clove", itemId);

  await page.goto("/dashboard/meal-planning?tab=recipes");
  const rowSheet = await openRowSheet(page, recipe.name);
  await rowSheet.getByRole("button", { name: "I cooked this", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `I cooked ${recipe.name}` });
  const quantity = dialog.getByRole("textbox", { name: `Quantity to use for ${itemName}` });
  await expect(quantity).toHaveValue("0");

  await quantity.fill("4");
  const remember = dialog.getByRole("checkbox", { name: /^Remember: 1 \S+ = 2 / });
  await remember.check();
  await dialog.getByRole("button", { name: "Mark as cooked", exact: true }).click();
  await expect(page.getByText(/^Marked as cooked — /)).toBeVisible();
  await expect.poll(() => stockOf(itemId)).toBe(6);
  const factor = await withDb(async (client) => {
    const { rows } = await client.query<{ factor: number }>(
      `SELECT factor FROM "ItemUnitConversion" WHERE "inventoryItemId" = $1`,
      [itemId],
    );
    return rows.map((row) => Number(row.factor));
  });
  expect(factor).toEqual([2]);
});
