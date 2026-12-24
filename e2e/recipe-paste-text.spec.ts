import { expect, test, type Locator, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { unique, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  expectTouchTargets,
  gotoRevealed,
  openRowSheet,
  waitForDialogHistory,
} from "./ui";

// GAP-100: "Paste a recipe" in the recipe form fills in the name, the
// ingredient rows and the method from one pasted text, and saves nothing
// until Save. The ingredients are pantry items seeded in e2e/seed.ts, so the
// save needs no "Match ingredients" step and creates no item.

const locales = [
  { code: "en", dict: en, state: undefined, heading: "Ingredients:", method: "Method", steps: ["Whisk the batter", "Fry for 10 minutes"] },
  { code: "sv", dict: sv, state: STORAGE_STATE_SV, heading: "Ingredienser:", method: "Gör så här", steps: ["Vispa smeten", "Stek i 10 minuter"] },
] as const;

let name: string;

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  name = unique("Pasted");
});

test.afterEach(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "Recipe" WHERE "householdId" = $1 AND name = $2`, [E2E_HOUSEHOLD.id, name]);
  });
});

async function openNewRecipe(page: Page, t: typeof en.mealPlanning | typeof sv.mealPlanning) {
  await gotoRevealed(page, "/dashboard/meal-planning?tab=recipes");
  const newRecipe = page.getByRole("button", { name: t.newRecipe });
  await expectHydrated(newRecipe);
  await expectRouterPatched(page);
  await newRecipe.click();
  const dialog = page.getByRole("dialog", { name: t.newRecipeDialogTitle });
  await expect(dialog).toBeVisible();
  return dialog;
}

for (const { code, dict, state, heading, method, steps } of locales) {
  const t = dict.mealPlanning;

  async function expectFilledIn(dialog: Locator) {
    await expect(dialog.locator("#recipe-name")).toHaveValue(name);
    const rows = [
      ["Wheat flour", "1500", "g"],
      ["Olive oil", "2", "dl"],
      ["Tomatoes", "3", "pcs"],
    ];
    await expect(dialog.getByPlaceholder(t.ingredientNamePlaceholder)).toHaveCount(rows.length);
    for (const [index, [ingredient, quantity, unit]] of rows.entries()) {
      await expect(dialog.getByPlaceholder(t.ingredientNamePlaceholder).nth(index)).toHaveValue(ingredient);
      await expect(dialog.getByPlaceholder(t.ingredientQuantityPlaceholder).nth(index)).toHaveValue(quantity);
      await expect(dialog.getByPlaceholder(t.ingredientUnitPlaceholder).nth(index)).toHaveValue(unit);
    }
    await expect(dialog.getByRole("textbox", { name: t.instructionsLabel })).toHaveValue(steps.join("\n"));
  }

  test.describe(code, () => {
    if (state) test.use({ storageState: state });

    test("a pasted recipe fills in the form, and is still there after Save and a reload", async ({
      page,
    }, testInfo) => {
      const dialog = await openNewRecipe(page, t);
      await dialog.getByRole("button", { name: t.pasteRecipe, exact: true }).click();
      const box = dialog.getByRole("textbox", { name: t.pasteRecipeLabel });
      await expect(box).toBeFocused();
      await box.fill(
        [name, "", heading, "- 1\u00a0500 g Wheat flour", "- 2 dl Olive oil", "- 3 Tomatoes", "", method, `1. ${steps[0]}`, `2. ${steps[1]}`].join("\n"),
      );

      await expectNoHorizontalOverflow(page);
      if (testInfo.project.use.hasTouch) {
        await expectTouchTargets(page);
        await expectTargetsApart(box.locator("xpath=ancestor::form"));
      }
      if (process.env.E2E_SCREENSHOT_DIR) {
        await page.screenshot({ path: `${process.env.E2E_SCREENSHOT_DIR}/${testInfo.project.name}-${code}-paste-recipe.png` });
      }

      await dialog.getByRole("button", { name: t.pasteRecipeApply }).click();
      await expect(page.getByText(t.pasteRecipeSuccess)).toBeVisible();
      await expect(box).toHaveCount(0);
      await expectFilledIn(dialog);

      await dialog.getByRole("button", { name: t.create, exact: true }).click();
      await expect(page.getByRole("main").getByText(name, { exact: true }).filter({ visible: true }).first()).toBeVisible();
      await waitForDialogHistory(page);
      await page.reload();
      await (await openRowSheet(page, name)).getByRole("button", { name: t.editAriaLabel }).click();
      const edit = page.getByRole("dialog", { name: t.editRecipeDialogTitle });
      await expect(edit).toBeVisible();
      await expectFilledIn(edit);
    });

    test("text without an ingredients heading shows an error by the box and changes nothing", async ({
      page,
    }, testInfo) => {
      const dialog = await openNewRecipe(page, t);
      const nameField = dialog.locator("#recipe-name");
      await nameField.fill(name);
      await dialog.getByRole("button", { name: t.pasteRecipe, exact: true }).click();
      const box = dialog.getByRole("textbox", { name: t.pasteRecipeLabel });
      const text = `Pancakes\n3 dl Wheat flour\n${steps[0]}`;
      await box.fill(text);
      await dialog.getByRole("button", { name: t.pasteRecipeApply }).click();

      await expect(dialog.getByRole("alert")).toHaveText(t.pasteRecipeErrorNoIngredients);
      await expect(box).toHaveAccessibleDescription(new RegExp(t.pasteRecipeErrorNoIngredients.slice(0, 20)));
      await expect(box).toHaveValue(text);
      await expect(box).toBeFocused();
      await expect(nameField).toHaveValue(name);
      // Exact: the box's own placeholder has an "Ingredients" line in it.
      const ingredient = dialog.getByPlaceholder(t.ingredientNamePlaceholder, { exact: true });
      await expect(ingredient).toHaveCount(1);
      await expect(ingredient).toHaveValue("");
      await expect(dialog.getByRole("textbox", { name: t.instructionsLabel })).toHaveValue("");
      await expectNoHorizontalOverflow(page);
      if (process.env.E2E_SCREENSHOT_DIR) {
        await page.screenshot({ path: `${process.env.E2E_SCREENSHOT_DIR}/${testInfo.project.name}-${code}-paste-recipe-error.png` });
      }
    });
  });
}
