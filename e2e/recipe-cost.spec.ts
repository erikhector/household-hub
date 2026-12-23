import { expect, test } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { dismissCookieNotice, openRecipesTab, openRowSheet } from "./ui";

// GAP-15/PERF-43: a recipe's sheet on the Recipes tab says roughly what it
// costs, from the purchased shopping-list line that set each linked item's
// price. That line needn't be the newest one, so it has to be found however
// many lines were added after it.

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

// The bag that set the price: 500 g for 24, so 0.048 per g. It was added to
// its list before the six others, three of which repeat an earlier one exactly.
const PRICE_SETTER = { quantity: 500, price: 24, daysAgo: 70 };
const NEWER_LINES = [
  { quantity: 500, price: 30, daysAgo: 60 },
  { quantity: 500, price: 30, daysAgo: 50 },
  { quantity: 500, price: 30, daysAgo: 40 },
  { quantity: 1000, price: 55, daysAgo: 30 },
  { quantity: 1000, price: 55, daysAgo: 20 },
  { quantity: 750, price: 41, daysAgo: 10 },
];

async function seed(id: string, recipeName: string, itemName: string) {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "lastKnownPrice", "updatedAt")
       VALUES ($1, $2, $3, 'Pantry', 500, 'g', $4, now())`,
      [id, E2E_HOUSEHOLD.id, itemName, PRICE_SETTER.price / PRICE_SETTER.quantity],
    );
    await client.query(
      `INSERT INTO "ShoppingList" (id, "householdId", name, status, "completedAt")
       VALUES ($1, $2, $3, 'COMPLETED', now() - interval '5 days')`,
      [id, E2E_HOUSEHOLD.id, `Shop for ${itemName}`],
    );
    for (const [i, line] of [PRICE_SETTER, ...NEWER_LINES].entries()) {
      await client.query(
        `INSERT INTO "ShoppingListItem"
           (id, "shoppingListId", "inventoryItemId", name, quantity, unit, "estimatedPrice", purchased, "putAwayAt", "createdAt")
         VALUES ($1, $2, $2, $3, $4, 'g', $5, true, now() - interval '5 days', now() - $6 * interval '1 day')`,
        [`${id}-${i}`, id, itemName, line.quantity, line.price, line.daysAgo],
      );
    }
    await client.query(`INSERT INTO "Recipe" (id, "householdId", name, servings) VALUES ($1, $2, $3, 2)`, [
      id,
      E2E_HOUSEHOLD.id,
      recipeName,
    ]);
    await client.query(
      `INSERT INTO "RecipeIngredient" (id, "recipeId", "inventoryItemId", name, quantity, unit)
       VALUES ($1, $1, $1, $2, 200, 'g')`,
      [id, itemName],
    );
  });
}

// The list's lines and the recipe's ingredient go with their parents. Both
// parents before the item, which would only unlink them.
async function cleanUp(id: string) {
  await withDb(async (client) => {
    for (const table of ["Recipe", "ShoppingList", "InventoryItem"]) {
      await client.query(`DELETE FROM "${table}" WHERE id = $1 AND "householdId" = $2`, [id, E2E_HOUSEHOLD.id]);
    }
  });
}

test("a recipe's cost comes from the purchase that set the price, however many were added after it", async ({
  page,
}) => {
  const id = uniqueId("e2e-recipe-cost");
  const recipeName = unique("Flatbread");
  try {
    await seed(id, recipeName, unique("Rye flour"));
    await page.goto("/dashboard/meal-planning");
    await openRecipesTab(page);
    await page.getByPlaceholder("Search recipes…").filter({ visible: true }).fill(recipeName);
    const sheet = await openRowSheet(page, recipeName);
    // 200 g at 0.048 per g, for two.
    await expect(sheet.getByText("~9.60 total · ~4.80/portion")).toBeVisible();
    await expect(sheet.getByText(/not priced/)).toHaveCount(0);
  } finally {
    await cleanUp(id);
  }
});
