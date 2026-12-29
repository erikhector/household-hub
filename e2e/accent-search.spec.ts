import { expect, test } from "@playwright/test";
import { uniqueId, uniqueTag, withDb } from "./db";
import { en } from "@/lib/i18n/dictionaries/en";
import { E2E_HOUSEHOLD } from "./seed";
import { dismissCookieNotice, expectHydrated, gotoRevealed } from "./ui";

// GAP-112: typing a name without its dots and accents still finds it, in the
// Inventory list, the item catalog and the Recipes tab. The tag (plain
// letters) keeps other specs' rows out of the results.
const tag = uniqueTag();
const itemName = `Köttfärs ${tag}`;
const otherItemName = `Mjölk ${tag}`;
const recipeName = `Köttfärssås ${tag}`;
const otherRecipeName = `Ärtsoppa ${tag}`;
const itemIds = [uniqueId("e2e-accent-item"), uniqueId("e2e-accent-item")];
const recipeIds = [uniqueId("e2e-accent-recipe"), uniqueId("e2e-accent-recipe")];

test.beforeAll(async () => {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $3, $4, 'Meat', 2, 'pcs', now()), ($2, $3, $5, 'Dairy & eggs', 2, 'pcs', now())`,
      [...itemIds, E2E_HOUSEHOLD.id, itemName, otherItemName],
    );
    await client.query(`INSERT INTO "Recipe" (id, "householdId", name) VALUES ($1, $3, $4), ($2, $3, $5)`, [
      ...recipeIds,
      E2E_HOUSEHOLD.id,
      recipeName,
      otherRecipeName,
    ]);
  });
});

test.afterAll(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND id = ANY($2)`, [E2E_HOUSEHOLD.id, itemIds]);
    await client.query(`DELETE FROM "Recipe" WHERE "householdId" = $1 AND id = ANY($2)`, [E2E_HOUSEHOLD.id, recipeIds]);
  });
});

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

for (const { where, url, placeholder, found, other, typed } of [
  {
    where: "Inventory",
    url: "/dashboard/inventory",
    placeholder: en.inventory.searchPlaceholder,
    found: itemName,
    other: otherItemName,
    typed: "kottfars",
  },
  {
    where: "the item catalog",
    url: "/dashboard/inventory/items?filter=all",
    placeholder: en.inventory.catalog.searchPlaceholder,
    found: itemName,
    other: otherItemName,
    typed: "kottfars",
  },
  {
    where: "the Recipes tab",
    url: "/dashboard/meal-planning?tab=recipes",
    placeholder: en.mealPlanning.searchRecipesPlaceholder,
    found: recipeName,
    other: otherRecipeName,
    typed: "kottfarssas",
  },
]) {
  test(`${where} finds a name typed without its dots`, async ({ page }) => {
    await gotoRevealed(page, url);
    const main = page.getByRole("main");
    const search = main.getByPlaceholder(placeholder).filter({ visible: true });
    await expectHydrated(search);
    const row = (name: string) => main.getByText(name, { exact: true }).filter({ visible: true });

    // Both rows are there to be found, so the next search is what narrows.
    await search.fill(tag);
    await expect(row(found)).toHaveCount(1);
    await expect(row(other)).toHaveCount(1);

    await search.fill(`${typed} ${tag}`);
    await expect(row(other)).toHaveCount(0);
    await expect(row(found)).toHaveCount(1);
  });
}
