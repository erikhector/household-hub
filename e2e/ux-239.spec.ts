import { expect, test, type Locator, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format } from "@/lib/i18n/format";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  expectTouchTargets,
  gotoRevealed,
  LOCALES,
  openRowSheet,
  waitForDialogHistory,
} from "./ui";

// UX-239: a recipe said "2,5 dl" to a Swedish user while Mark as cooked,
// Record prep, Add missing ingredients and the recipe form opened the same
// amount as "2.5". They all follow the viewer's language now, and a form
// saved as it opened leaves the stored numbers alone. Rows are written
// straight to Postgres, in this worker's household, and removed again.

const DICTS = { en, sv };
const PREFIX = "e2e-ux239";
const RECIPES_TAB = "/dashboard/meal-planning?tab=recipes";

type Ingredient = { name: string; quantity: number; unit: string; itemId?: string };

async function seedItem(name: string, quantity: number, unit: string) {
  const id = uniqueId(`${PREFIX}-inv`);
  await withDb((client) =>
    client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Pantry', $4, $5, now())`,
      [id, E2E_HOUSEHOLD.id, name, quantity, unit],
    ),
  );
  return id;
}

/** A recipe for 2, with 12.5 g of protein a portion. */
async function seedRecipe(ingredients: Ingredient[], component?: { recipeId: string; quantity: number }) {
  const id = uniqueId(`${PREFIX}-recipe`);
  const name = unique("Pancakes");
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "Recipe" (id, "householdId", name, servings, "proteinGramsPerServing", "carbsGramsPerServing", "fatGramsPerServing")
       VALUES ($1, $2, $3, 2, 12.5, 30.25, 1249.5)`,
      [id, E2E_HOUSEHOLD.id, name],
    );
    for (const [index, ingredient] of ingredients.entries()) {
      await client.query(
        `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit, "inventoryItemId")
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [`${id}-${index}`, id, ingredient.name, ingredient.quantity, ingredient.unit, ingredient.itemId ?? null],
      );
    }
    if (component) {
      await client.query(
        `INSERT INTO "RecipeComponent" (id, "parentRecipeId", "componentRecipeId", quantity) VALUES ($1, $2, $3, $4)`,
        [`${id}-component`, id, component.recipeId, component.quantity],
      );
    }
  });
  return { id, name };
}

/** The numbers a save of the recipe form writes. */
async function storedRecipe(id: string) {
  return withDb(async (client) => {
    const recipe = await client.query(
      `SELECT "proteinGramsPerServing", "carbsGramsPerServing", "fatGramsPerServing" FROM "Recipe" WHERE id = $1`,
      [id],
    );
    const ingredients = await client.query<{ id: string; quantity: number }>(
      `SELECT id, quantity FROM "RecipeIngredient" WHERE "recipeId" = $1`,
      [id],
    );
    const components = await client.query<{ quantity: number }>(
      `SELECT quantity FROM "RecipeComponent" WHERE "parentRecipeId" = $1`,
      [id],
    );
    return {
      ingredientIds: ingredients.rows.map((row) => row.id),
      numbers: {
        ...recipe.rows[0],
        ingredients: ingredients.rows.map((row) => row.quantity),
        components: components.rows.map((row) => row.quantity),
      },
    };
  });
}

const conversionsOf = (itemId: string) =>
  withDb(async (client) => {
    const { rows } = await client.query<{ factor: number }>(
      `SELECT factor FROM "ItemUnitConversion" WHERE "inventoryItemId" = $1`,
      [itemId],
    );
    return rows.map((row) => Number(row.factor));
  });

/** DESIGN.md M3 for a list of radios: the whole label is the target, which
 * expectTargetsApart doesn't see (it measures the radio's circle). */
async function expectChoicesApart(choices: Locator) {
  const gaps = await choices.evaluate((fieldset) => {
    const boxes = Array.from(fieldset.querySelectorAll('label, input:not([type="radio"])'), (el) => el.getBoundingClientRect());
    return boxes.slice(1).map((box, index) => box.top - boxes[index].bottom);
  });
  // Three choices and the open one's amount field.
  expect(gaps).toHaveLength(3);
  // 0.5px of sub-pixel slack, as in expectTargetsApart.
  expect(Math.min(...gaps), "gap between unit choices (DESIGN.md M3)").toBeGreaterThanOrEqual(7.5);
}

test.afterAll(async () => {
  await withDb(async (client) => {
    // The meal "I cooked this" records, before its recipe.
    await client.query(
      `DELETE FROM "MealPlanEntry" WHERE "recipeId" LIKE $2
         AND "mealPlanId" IN (SELECT id FROM "MealPlan" WHERE "householdId" = $1)`,
      [E2E_HOUSEHOLD.id, `${PREFIX}-%`],
    );
    // Sub-recipe links first: a recipe used in another can't be deleted.
    await client.query(
      `DELETE FROM "RecipeComponent" WHERE "parentRecipeId" IN
         (SELECT id FROM "Recipe" WHERE id LIKE $2 AND "householdId" = $1)`,
      [E2E_HOUSEHOLD.id, `${PREFIX}-%`],
    );
    for (const table of ["Recipe", "ShoppingList", "InventoryItem"]) {
      await client.query(`DELETE FROM "${table}" WHERE id LIKE $1 AND "householdId" = $2`, [
        `${PREFIX}-%`,
        E2E_HOUSEHOLD.id,
      ]);
    }
  });
});

for (const locale of LOCALES) {
  test.describe(`meal and recipe amounts in the viewer's language (${locale})`, () => {
    // Signed in, the language comes from the account (e2e/seed.ts).
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
    });

    const t = DICTS[locale].mealPlanning;
    const units = DICTS[locale].units as Record<string, string>;
    const unit = (name: string) => units[name] ?? name;
    /** "2.5" as this viewer writes it. */
    const n = (value: string) => (locale === "sv" ? value.replace(".", ",") : value);

    const amountToUse = (dialog: Locator, name: string) =>
      dialog.getByRole("textbox", { name: format(t.cookedQuantityAriaLabel, { name }) });

    async function openNewRecipe(page: Page) {
      await gotoRevealed(page, RECIPES_TAB);
      const button = page.getByRole("button", { name: t.newRecipe });
      await expectHydrated(button);
      await expectRouterPatched(page);
      await button.click();
      const dialog = page.getByRole("dialog", { name: t.newRecipeDialogTitle });
      await expect(dialog).toBeVisible();
      return dialog;
    }

    test("Mark as cooked, and the conversion it remembers", async ({ page, hasTouch }) => {
      const milk = unique("Milk");
      const berries = unique("Berries");
      const loose = unique("Zest");
      const berriesId = await seedItem(berries, 7.5, "pcs");
      const recipe = await seedRecipe([
        { name: milk, quantity: 2.5, unit: "dl", itemId: await seedItem(milk, 7.5, "dl") },
        // Berries counted in pieces: the recipe's dl don't convert.
        { name: berries, quantity: 2.5, unit: "dl", itemId: berriesId },
        { name: loose, quantity: 1.5, unit: "dl" },
      ]);
      await page.goto(RECIPES_TAB);
      const sheet = await openRowSheet(page, recipe.name);
      await expect(sheet.getByText(format(t.nutritionProteinValue, { value: n("12.5") }))).toBeVisible();
      await expect(sheet.getByText(format(t.nutritionCarbsValue, { value: n("30.25") }))).toBeVisible();
      await expect(sheet.getByText(format(t.nutritionFatValue, { value: n("1249.5") }))).toBeVisible();
      await sheet.getByRole("button", { name: t.cookedThisButton, exact: true }).click();

      const dialog = page.getByRole("dialog", { name: format(t.cookedTodayDialogTitle, { name: recipe.name }) });
      await expect(amountToUse(dialog, milk)).toHaveValue(n("2.5"));
      await expect(dialog.getByText(format(t.onHandQuantityLabel, { quantity: n("7.5"), unit: "dl" }))).toBeVisible();
      await expect(
        dialog.getByText(format(t.cookedIngredientUnitMismatchNote, { quantity: n("2.5"), unit: "dl" })),
      ).toBeVisible();
      await expect(dialog.getByText(`${n("1.5")} dl`, { exact: true })).toBeVisible();

      await amountToUse(dialog, berries).fill(n("1.25"));
      const remember = dialog.getByRole("checkbox", {
        name: format(t.cookedRememberConversion, { unit: "dl", amount: n("0.5"), stockUnit: unit("pcs") }),
      });
      await remember.check();
      await expectNoHorizontalOverflow(page);
      if (hasTouch) {
        await expectTouchTargets(page);
        // The item's own row: its tick, amount and "Remember". The whole form
        // would also measure rows scrolled behind the dialog's sticky footer.
        await expectTargetsApart(remember.locator("xpath=ancestor::label/../../.."));
      }

      await dialog.getByRole("button", { name: t.markCookedSubmit, exact: true }).click();
      await waitForDialogHistory(page);
      await expect.poll(() => conversionsOf(berriesId)).toEqual([0.5]);
      const stock = await withDb((client) =>
        client.query<{ name: string; quantity: number }>(
          `SELECT name, quantity FROM "InventoryItem" WHERE "householdId" = $1 AND name = ANY($2)`,
          [E2E_HOUSEHOLD.id, [milk, berries]],
        ),
      );
      expect(Object.fromEntries(stock.rows.map((row) => [row.name, Number(row.quantity)]))).toEqual({
        [milk]: 5,
        [berries]: 6.25,
      });
    });

    test("Record prep", async ({ page }) => {
      const milk = unique("Milk");
      const recipe = await seedRecipe([{ name: milk, quantity: 2.5, unit: "dl", itemId: await seedItem(milk, 7.5, "dl") }]);
      await page.goto("/dashboard/meal-planning?tab=prep");
      const record = page.getByRole("button", { name: t.prepRecordButton }).filter({ visible: true });
      await expectHydrated(record);
      await expectRouterPatched(page);
      await record.click();
      const dialog = page.getByRole("dialog", { name: t.prepRecordDialogTitle });
      await dialog.getByRole("combobox", { name: t.prepRecipeLabel }).click();
      await page.getByRole("option", { name: recipe.name, exact: true }).click();
      await dialog.getByRole("button", { name: t.prepNext }).click();
      await expect(amountToUse(dialog, milk)).toHaveValue(n("2.5"));
      await expect(dialog.getByText(format(t.onHandQuantityLabel, { quantity: n("7.5"), unit: "dl" }))).toBeVisible();
      await expectNoHorizontalOverflow(page);
    });

    test("Add missing ingredients, added as it opens", async ({ page }) => {
      const milk = unique("Milk");
      const itemId = await seedItem(milk, 0, "dl");
      const recipe = await seedRecipe([{ name: milk, quantity: 2.5, unit: "dl", itemId }]);
      const listId = uniqueId(`${PREFIX}-list`);
      const listName = unique("Decimals");
      await withDb(async (client) => {
        await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
          listId,
          E2E_HOUSEHOLD.id,
          listName,
        ]);
        await client.query(
          `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, quantity, unit, "inventoryItemId")
           VALUES ($1, $2, $3, 1.5, 'dl', $4)`,
          [uniqueId(`${PREFIX}-row`), listId, milk, itemId],
        );
      });

      await page.goto(RECIPES_TAB);
      const sheet = await openRowSheet(page, recipe.name);
      await sheet.getByRole("button", { name: t.addMissingFromRecipe, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: format(t.missingIngredientsForRecipeTitle, { name: recipe.name }) });
      await expect(dialog.getByRole("textbox", { name: format(t.missingIngredientQuantityLabel, { name: milk }) })).toHaveValue(
        n("2.5"),
      );
      await dialog.getByRole("combobox", { name: t.targetListLabel }).click();
      await page.getByRole("option", { name: listName, exact: true }).click();
      await expect(
        dialog.getByText(format(t.missingIngredientOnListRaise, { from: `${n("1.5")} dl`, to: `${n("2.5")} dl` })),
      ).toBeVisible();
      await expectNoHorizontalOverflow(page);

      await dialog.getByRole("button", { name: t.addMissingIngredientsSubmit, exact: true }).click();
      await waitForDialogHistory(page);
      await expect
        .poll(() =>
          withDb(async (client) => {
            const { rows } = await client.query<{ quantity: number }>(
              `SELECT quantity FROM "ShoppingListItem" WHERE "shoppingListId" = $1`,
              [listId],
            );
            return rows.map((row) => Number(row.quantity));
          }),
        )
        .toEqual([2.5]);
    });

    test("Edit recipe, saved as it opens", async ({ page }) => {
      const milk = unique("Milk");
      const sauce = await seedRecipe([]);
      const recipe = await seedRecipe(
        [{ name: milk, quantity: 2.5, unit: "dl", itemId: await seedItem(milk, 7.5, "dl") }],
        { recipeId: sauce.id, quantity: 0.5 },
      );
      const before = await storedRecipe(recipe.id);

      await page.goto(RECIPES_TAB);
      const sheet = await openRowSheet(page, recipe.name);
      await sheet.getByRole("button", { name: t.editAriaLabel, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: t.editRecipeDialogTitle });
      await expect(dialog.getByRole("textbox", { name: t.ingredientQuantityLabel, exact: true })).toHaveValue(n("2.5"));
      await expect(dialog.getByRole("textbox", { name: t.componentQuantityLabel, exact: true })).toHaveValue(n("0.5"));
      await expect(dialog.getByRole("textbox", { name: t.proteinGramsPerServingLabel })).toHaveValue(n("12.5"));
      await expect(dialog.getByRole("textbox", { name: t.carbsGramsPerServingLabel })).toHaveValue(n("30.25"));
      await expect(dialog.getByRole("textbox", { name: t.fatGramsPerServingLabel })).toHaveValue(n("1249.5"));
      await expectNoHorizontalOverflow(page);

      await dialog.getByRole("button", { name: t.save, exact: true }).click();
      await waitForDialogHistory(page);
      const after = await storedRecipe(recipe.id);
      // It did save (a save replaces the ingredient rows), with the same numbers.
      expect(after.ingredientIds).not.toEqual(before.ingredientIds);
      expect(after.numbers).toEqual(before.numbers);
      expect(after.numbers).toMatchObject({ proteinGramsPerServing: 12.5, ingredients: [2.5], components: [0.5] });
    });

    test("pasted ingredients and a pasted recipe", async ({ page }) => {
      const dialog = await openNewRecipe(page);
      const quantities = dialog.getByRole("textbox", { name: t.ingredientQuantityLabel, exact: true });
      await dialog.getByRole("button", { name: t.pasteIngredients, exact: true }).click();
      await dialog.getByRole("textbox", { name: t.pasteIngredientsLabel }).fill("2,5 dl milk");
      await dialog.getByRole("button", { name: t.pasteIngredientsAdd, exact: true }).click();
      await expect(quantities).toHaveValue(n("2.5"));

      await dialog.getByRole("button", { name: t.pasteRecipe, exact: true }).click();
      await dialog.getByRole("textbox", { name: t.pasteRecipeLabel }).fill("Pancakes\n\nIngredients\n1,5 dl flour");
      await dialog.getByRole("button", { name: t.pasteRecipeApply, exact: true }).click();
      await expect(quantities).toHaveValue(n("1.5"));
    });

    test("the ingredient review's suggested conversion, saved as it opens", async ({ page, hasTouch }) => {
      // A staple the built-in density table knows (0.92 g/ml), counted in
      // grams: "1 tsp ≈ 4.6 g". The hint goes by the item's own name, so it
      // can't be unique, and any earlier run's item and alias go first.
      const oil = "Rapsolja";
      await withDb(async (client) => {
        await client.query(`DELETE FROM "ItemAlias" WHERE "householdId" = $1`, [E2E_HOUSEHOLD.id]);
        await client.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND name = $2`, [E2E_HOUSEHOLD.id, oil]);
      });
      const itemId = await seedItem(oil, 500, "g");

      const dialog = await openNewRecipe(page);
      const name = unique("Dressing");
      // Two the pantry doesn't have, for the buttons that change several rows.
      const unknown = [unique("Quux"), unique("Zyzzyva")];
      await dialog.locator("#recipe-name").fill(name);
      await dialog.getByRole("button", { name: t.pasteIngredients, exact: true }).click();
      await dialog.getByRole("textbox", { name: t.pasteIngredientsLabel }).fill(
        [`2,5 tsp ${oil}`, ...unknown.map((ingredient) => `1 dl ${ingredient}`)].join("\n"),
      );
      await dialog.getByRole("button", { name: t.pasteIngredientsAdd, exact: true }).click();
      await dialog.getByRole("button", { name: t.create, exact: true }).click();

      const r = t.ingredientReview;
      const review = page.getByRole("dialog", { name: r.title });
      const choices = review.getByRole("group", { name: format(r.unitChoiceLabel, { name: oil }) });
      for (const ingredient of unknown) {
        await review
          .getByRole("group", { name: ingredient })
          .getByRole("button", { name: r.useExisting, exact: true })
          .click();
      }
      const dontTrackRest = review.getByRole("button", { name: r.dontTrackRest, exact: true });
      if (hasTouch) {
        await expect(review.getByRole("button", { name: r.createAllNew, exact: true })).toBeVisible();
        await expectTargetsApart(dontTrackRest.locator(".."));
        const oilRow = review.getByRole("group", { name: oil });
        await expectTargetsApart(oilRow.getByRole("button", { name: r.createNew, exact: true }).locator(".."));
      }
      await dontTrackRest.click();
      await choices.getByRole("radio", { name: r.unitOverride }).check();
      await expect(choices.getByRole("textbox", { name: format(r.unitOverrideInputLabel, { unit: "g" }) })).toHaveValue(
        n("11.5"),
      );
      if (hasTouch) await expectChoicesApart(choices);
      await choices.getByRole("radio", { name: r.unitRemember }).check();
      await expect(choices.getByRole("textbox")).toHaveValue(n("4.6"));
      if (hasTouch) await expectChoicesApart(choices);
      await expectNoHorizontalOverflow(page);

      await review.getByRole("button", { name: t.create, exact: true }).click();
      await waitForDialogHistory(page);
      expect(await conversionsOf(itemId)).toEqual([4.6]);
      await withDb(async (client) => {
        await client.query(`DELETE FROM "Recipe" WHERE "householdId" = $1 AND name = $2`, [E2E_HOUSEHOLD.id, name]);
        // "Don't track" is remembered by name, with no item to take it along.
        await client.query(`DELETE FROM "ItemAlias" WHERE "householdId" = $1 AND "normalizedName" = ANY($2)`, [
          E2E_HOUSEHOLD.id,
          unknown.map((ingredient) => ingredient.toLowerCase()),
        ]);
      });
    });
  });
}
