import { expect, test, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format } from "@/lib/i18n/format";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  expectNoHorizontalOverflow,
  expectTargetsApart,
  expectTouchTargets,
  LOCALES,
  openRowSheet,
  waitForDialogHistory,
} from "./ui";

// GAP-115: "Show in metric" on a recipe's sheet and in Cook mode turns cups
// and ounces into dl and g and an oven's °F into °C, for reading only. Rows
// are written straight to Postgres, in this worker's household, and removed
// again.

const DICTS = { en, sv };
const PREFIX = "e2e-gap115";
const RECIPES_TAB = "/dashboard/meal-planning?tab=recipes";

type Ingredient = { name: string; quantity: number; unit: string; linked?: boolean };

async function seedRecipe(ingredients: Ingredient[], instructions: string) {
  const id = uniqueId(`${PREFIX}-recipe`);
  const name = unique("Cornbread");
  await withDb(async (client) => {
    await client.query(`INSERT INTO "Recipe" (id, "householdId", name, servings, instructions) VALUES ($1, $2, $3, 4, $4)`, [
      id,
      E2E_HOUSEHOLD.id,
      name,
      instructions,
    ]);
    for (const [index, ingredient] of ingredients.entries()) {
      const itemId = ingredient.linked ? uniqueId(`${PREFIX}-inv`) : null;
      if (itemId) {
        await client.query(
          `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
           VALUES ($1, $2, $3, 'Pantry', 1, 'pcs', now())`,
          [itemId, E2E_HOUSEHOLD.id, ingredient.name],
        );
      }
      await client.query(
        `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit, "inventoryItemId") VALUES ($1, $2, $3, $4, $5, $6)`,
        [`${id}-${index}`, id, ingredient.name, ingredient.quantity, ingredient.unit, itemId],
      );
    }
  });
  return { id, name };
}

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test.afterAll(async () => {
  await withDb(async (client) => {
    for (const table of ["Recipe", "InventoryItem"]) {
      await client.query(`DELETE FROM "${table}" WHERE id LIKE $1 AND "householdId" = $2`, [`${PREFIX}-%`, E2E_HOUSEHOLD.id]);
    }
  });
});

for (const locale of LOCALES) {
  test.describe(`a recipe in metric (${locale})`, () => {
    // Signed in, the language comes from the account (e2e/seed.ts).
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });

    const t = DICTS[locale].mealPlanning;
    const cups = locale === "sv" ? "koppar" : "cups";
    const spoon = DICTS[locale].units.tbsp;
    const butterGrams = "115 g";
    const milk = locale === "sv" ? "2,5 dl" : "2.5 dl";

    const cookDialog = (page: Page, name: string) =>
      page.getByRole("dialog", { name: format(t.cookModeTitle, { name }), exact: true });

    test("the sheet and Cook mode switch to metric and back", async ({ page, hasTouch }) => {
      const recipe = await seedRecipe(
        [
          { name: "Cornmeal", quantity: 2, unit: "cups", linked: true },
          { name: "Milk", quantity: 1, unit: "cup" },
          { name: "Butter", quantity: 4, unit: "oz" },
          { name: "Sugar", quantity: 2, unit: "tbsp" },
        ],
        "Preheat the oven to 350°F\nStir in 2 cups of cornmeal\nBake at 350 degrees F",
      );
      await page.goto(RECIPES_TAB);
      const sheet = await openRowSheet(page, recipe.name);
      const row = (name: string) => sheet.getByRole("listitem").filter({ hasText: name });
      const toggle = sheet.getByRole("checkbox", { name: t.showInMetric });
      await expect(toggle).not.toBeChecked();
      await expect(row("Cornmeal")).toContainText(`2 ${cups}`);
      await expect(row("Preheat")).toHaveText("Preheat the oven to 350°F");

      await toggle.check();
      await expect(row("Cornmeal")).toContainText("5 dl");
      await expect(row("Milk")).toContainText(milk);
      await expect(row("Butter")).toContainText(butterGrams);
      // Spoons stay, and so does an amount written into a step.
      await expect(row("Sugar")).toContainText(`2 ${spoon}`);
      await expect(row("Preheat")).toHaveText("Preheat the oven to 175°C");
      await expect(row("Bake at")).toHaveText("Bake at 175°C");
      await expect(row("Stir in")).toHaveText("Stir in 2 cups of cornmeal");
      await expectNoHorizontalOverflow(page);
      if (hasTouch) {
        await expectTouchTargets(page);
        // The ingredients, with the switch right above a linked one.
        await expectTargetsApart(toggle.locator("xpath=ancestor::section"));
      }

      await toggle.uncheck();
      await expect(row("Cornmeal")).toContainText(`2 ${cups}`);
      await expect(row("Preheat")).toHaveText("Preheat the oven to 350°F");

      // Cook carries on in the units the sheet was showing.
      await toggle.check();
      await sheet.getByRole("button", { name: t.cookModeButton, exact: true }).click();
      const cook = cookDialog(page, recipe.name);
      const cookToggle = cook.getByRole("checkbox", { name: t.showInMetric });
      const cookRow = (name: string) => cook.getByRole("listitem").filter({ hasText: name });
      await expect(cookToggle).toBeChecked();
      await expect(cookRow("Cornmeal")).toContainText("5 dl");
      await expect(cookRow("Butter")).toContainText(butterGrams);
      await expect(cookRow("Preheat")).toContainText("175°C");
      await expectNoHorizontalOverflow(page);
      if (hasTouch) await expectTouchTargets(page);

      await cookToggle.uncheck();
      await expect(cookRow("Cornmeal")).toContainText(`2 ${cups}`);
      await expect(cookRow("Preheat")).toContainText("350°F");
      await cookToggle.check();
      await expect(cookRow("Preheat")).toContainText("175°C");

      // Not stored: the sheet opens as the recipe was written, and so was
      // the recipe itself.
      await cook.getByRole("button", { name: t.cookModeClose, exact: true }).click();
      await waitForDialogHistory(page);
      await expect((await openRowSheet(page, recipe.name)).getByRole("checkbox", { name: t.showInMetric })).not.toBeChecked();
      const saved = await withDb((client) =>
        client.query<{ quantity: number; unit: string }>(
          `SELECT quantity, unit FROM "RecipeIngredient" WHERE "recipeId" = $1 AND name = 'Cornmeal'`,
          [recipe.id],
        ),
      );
      expect(saved.rows.map((r) => [Number(r.quantity), r.unit])).toEqual([[2, "cups"]]);
    });

    test("only a temperature to convert puts the switch by the steps", async ({ page }) => {
      const recipe = await seedRecipe([{ name: "Potatoes", quantity: 1, unit: "kg" }], "Roast at 400°F");
      await page.goto(RECIPES_TAB);
      const sheet = await openRowSheet(page, recipe.name);
      const steps = sheet.locator("section").filter({ has: page.getByRole("heading", { name: t.instructionsLabel }) });
      await steps.getByRole("checkbox", { name: t.showInMetric }).check();
      await expect(steps.getByRole("listitem")).toHaveText("Roast at 205°C");
    });

    test("a metric recipe has no switch", async ({ page }) => {
      const recipe = await seedRecipe(
        [
          { name: "Flour", quantity: 5, unit: "dl" },
          { name: "Oil", quantity: 1, unit: "tbsp" },
        ],
        "Bake at 175°C",
      );
      await page.goto(RECIPES_TAB);
      const sheet = await openRowSheet(page, recipe.name);
      // The steps are read as the sheet opens, so wait for them first.
      await expect(sheet.getByText("Bake at 175°C")).toBeVisible();
      await expect(sheet.getByRole("checkbox", { name: t.showInMetric })).toHaveCount(0);
      await sheet.getByRole("button", { name: t.cookModeButton, exact: true }).click();
      const cook = cookDialog(page, recipe.name);
      await expect(cook.getByText("Bake at 175°C")).toBeVisible();
      await expect(cook.getByRole("checkbox", { name: t.showInMetric })).toHaveCount(0);
    });
  });
}
