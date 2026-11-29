import { expect, test } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { dismissCookieNotice, expectNoHorizontalOverflow, openRowSheet } from "./ui";

// Kitchen loop: a household that cooks without planning closes the loop from
// the recipe's own sheet. "Add missing to list" reviews what this one recipe
// still needs and puts it on a list; "I cooked this" records today's meal and
// takes what it used out of the pantry, and its Undo puts both back. Each
// test seeds its own recipe (2 servings) with one ingredient linked to an
// inventory item, and removes everything it made, the meal "I cooked this"
// creates included.

let recipeId: string;
let itemId: string;
let recipeName: string;
let itemName: string;

async function seed(onHand: number) {
  recipeId = uniqueId("e2e-recipe-loop");
  itemId = uniqueId("e2e-item-loop");
  recipeName = unique("Lentil soup");
  itemName = unique("Red lentils");
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Pantry', $4, 'pcs', now())`,
      [itemId, E2E_HOUSEHOLD.id, itemName, onHand],
    );
    await client.query(`INSERT INTO "Recipe" (id, "householdId", name, servings) VALUES ($1, $2, $3, 2)`, [
      recipeId,
      E2E_HOUSEHOLD.id,
      recipeName,
    ]);
    await client.query(
      `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit, "inventoryItemId")
       VALUES ($1, $2, $3, 3, 'pcs', $4)`,
      [`${recipeId}-a`, recipeId, itemName, itemId],
    );
  });
}

const onHand = () =>
  withDb(async (client) => {
    const { rows } = await client.query<{ quantity: number }>(`SELECT quantity FROM "InventoryItem" WHERE id = $1`, [
      itemId,
    ]);
    return Number(rows[0].quantity);
  });

const mealsOfRecipe = () =>
  withDb(async (client) => {
    const { rows } = await client.query<{ count: string }>(
      `SELECT count(*) FROM "MealPlanEntry" e JOIN "MealPlan" p ON p.id = e."mealPlanId"
       WHERE p."householdId" = $1 AND e."recipeId" = $2`,
      [E2E_HOUSEHOLD.id, recipeId],
    );
    return Number(rows[0].count);
  });

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test.afterEach(async () => {
  await withDb(async (client) => {
    // The meal first: deleting the recipe would only unlink it (SetNull).
    await client.query(
      `DELETE FROM "MealPlanEntry" WHERE "recipeId" = $2
         AND "mealPlanId" IN (SELECT id FROM "MealPlan" WHERE "householdId" = $1)`,
      [E2E_HOUSEHOLD.id, recipeId],
    );
    await client.query(`DELETE FROM "Recipe" WHERE "householdId" = $1 AND id = $2`, [E2E_HOUSEHOLD.id, recipeId]);
    await client.query(
      `DELETE FROM "ShoppingListItem" WHERE name = $2
         AND "shoppingListId" IN (SELECT id FROM "ShoppingList" WHERE "householdId" = $1)`,
      [E2E_HOUSEHOLD.id, itemName],
    );
    await client.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND id = $2`, [E2E_HOUSEHOLD.id, itemId]);
  });
});

test("Add missing to list on the recipe sheet puts what the recipe still needs on a list", async ({ page }) => {
  await seed(1);
  await page.goto("/dashboard/meal-planning?tab=recipes");
  const sheet = await openRowSheet(page, recipeName);
  await sheet.getByRole("button", { name: "Add missing to list", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: `Add missing for ${recipeName}` });
  await expect(dialog).toBeVisible();
  await expect(sheet).toBeHidden();
  // The recipe's own 2 servings by default: needs 3, has 1, so 2 are missing.
  await expect(dialog.getByRole("textbox", { name: `Amount of ${itemName}` })).toHaveValue("2");
  // Twice the portions, twice the recipe: needs 6, so 5 are missing.
  await dialog.getByRole("button", { name: `More portions of ${recipeName}` }).click();
  await dialog.getByRole("button", { name: `More portions of ${recipeName}` }).click();
  await expect(dialog.getByRole("textbox", { name: `Amount of ${itemName}` })).toHaveValue("5");
  await expectNoHorizontalOverflow(page);

  await dialog.getByRole("button", { name: "Add to list", exact: true }).click();
  await expect(page.getByText(/^Added 1 item to ".+"$/)).toBeVisible();
  await page.getByRole("button", { name: "Open list", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/shopping-list\/[^/]+$/);
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${itemName}`) })).toBeVisible();
});

test("I cooked this on the recipe sheet takes what it used out of the pantry, and Undo puts it back", async ({
  page,
}) => {
  await seed(5);
  await page.goto("/dashboard/meal-planning?tab=recipes");
  const sheet = await openRowSheet(page, recipeName);
  await sheet.getByRole("button", { name: "I cooked this", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: `I cooked ${recipeName}` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/^Will be saved on today's plan as (breakfast|lunch|dinner)\./)).toBeVisible();
  // The preview has loaded: the linked item, at the recipe's own 3 for 2 servings.
  await expect(dialog.getByRole("textbox", { name: `Quantity to use for ${itemName}` })).toHaveValue("3");
  await expectNoHorizontalOverflow(page);
  await dialog.getByRole("button", { name: "Mark as cooked", exact: true }).click();

  // Either toast: a household-wide low-stock threshold may auto-add the
  // item to "Next shop" (AUTO-8), which the same Undo takes back.
  await expect(page.getByText(/^Marked as cooked — /)).toBeVisible();
  await expect.poll(onHand).toBe(2);
  await expect.poll(mealsOfRecipe).toBe(1);

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByText("Undone — inventory restored")).toBeVisible();
  await expect.poll(onHand).toBe(5);
  // The meal it created is gone again, not left behind as an uncooked one.
  await expect.poll(mealsOfRecipe).toBe(0);
});

// A9: two submits queued back to back (a double tap, a second Enter) cook
// once: the dialog cooks at most once per opening, so no second meal.
test("I cooked this submitted twice in a row records one meal and one decrement", async ({ page }) => {
  await seed(10);
  await page.goto("/dashboard/meal-planning?tab=recipes");
  const sheet = await openRowSheet(page, recipeName);
  await sheet.getByRole("button", { name: "I cooked this", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `I cooked ${recipeName}` });
  await expect(dialog.getByRole("textbox", { name: `Quantity to use for ${itemName}` })).toHaveValue("3");

  // The second once the first is pending (the button is disabled by then,
  // but a queued Enter or a second tap that landed first isn't stopped by it).
  await dialog.locator("form").evaluate(async (form: HTMLFormElement) => {
    form.requestSubmit();
    await new Promise((resolve) => setTimeout(resolve, 50));
    form.requestSubmit();
  });

  await expect(page.getByText(/^Marked as cooked — /)).toBeVisible();
  // Let a second, queued cook (the bug) finish before counting.
  await page.waitForLoadState("networkidle");
  await expect(page.getByText(/^Marked as cooked — /)).toHaveCount(1);
  expect(await mealsOfRecipe()).toBe(1);
  expect(await onHand()).toBe(7);
});
