import { expect, test, type Page } from "@playwright/test";
import { unique, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { DIALOG_BACK_PENDING_ATTR } from "@/components/ui/dialog-history";
import { dismissCookieNotice, expectHydrated, gotoRevealed, openRecipesTab, openRowSheet, waitForDialogHistory, waitForSheetSettled } from "./ui";

// MATCH-1: saving a recipe no longer creates inventory items behind the
// user's back. Rows the matcher is sure about save straight away; anything
// else goes through the dialog's "Match ingredients" step first. Relies on
// the "Tomatoes" and "Olive oil" pantry items seeded in e2e/seed.ts.
// MATCH-3's unit choices are at the end.

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  await forgetAliases();
});

// MATCH-2: a review answer is remembered household-wide (ItemAlias), and
// the desktop and mobile runs share one household, so the second run would
// find "Tomater" or "vatten" already answered and skip the review these
// tests are about. Each test starts with the household's aliases forgotten.
async function forgetAliases() {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "ItemAlias" WHERE "householdId" = $1`, [E2E_HOUSEHOLD.id]);
  });
}

// Right after navigation the streamed page can briefly hold two copies of
// the inventory list (the Suspense fallback swap), so wait for the visible
// search field before typing.
async function searchInventory(page: Page, query: string) {
  await page.goto("/dashboard/inventory");
  const search = page.getByPlaceholder("Search by name…").filter({ visible: true });
  await expect(search).toHaveCount(1);
  await search.fill(query);
}

async function openNewRecipe(page: Page, name: string) {
  // Open the Recipes tab through `?tab=recipes`, not by clicking the tab:
  // a click that lands before the page hydrates does nothing, leaving the
  // tab's body `hidden` and "New recipe" absent (MAINT-27). The URL renders
  // the tab open on the server, and gotoRevealed waits for its streamed
  // Suspense boundary to land before the button is looked for.
  await gotoRevealed(page, "/dashboard/meal-planning?tab=recipes");
  const newRecipe = page.getByRole("button", { name: "New recipe" });
  await expectHydrated(newRecipe);
  await newRecipe.click();
  const dialog = page.getByRole("dialog", { name: "New recipe" });
  await dialog.getByRole("textbox", { name: "Name" }).fill(name);
  return dialog;
}

async function fillIngredient(page: Page, name: string, quantity: string, unit: string) {
  const dialog = page.getByRole("dialog");
  await dialog.getByPlaceholder("Ingredient").fill(name);
  // Leave the name field so its suggestion list closes.
  await dialog.getByPlaceholder("Qty").fill(quantity);
  // The unit is a combobox now (UX-127): leave it with Tab so its open
  // suggestion list, which hides the rest of the dialog from the
  // accessibility tree, closes before the next button is looked for.
  await dialog.getByPlaceholder("Unit").fill(unit);
  await dialog.getByPlaceholder("Unit").press("Tab");
}

// A save that needs no review closes the dialog and lists the recipe. Wait
// on those, not on `getByRole("dialog")` going to zero: the app closes the
// sheet at once, but Base UI keeps it mounted (data-ending-style) until its
// exit animation reports finished, and on a starved runner that stayed
// past the 5 s expect timeout with the saved recipe already listed behind
// it (MAINT-54). The review step must never have shown, and the history
// back() the close issues must have landed before the next goto.
async function expectSavedWithoutReview(page: Page, recipeName: string) {
  await expect(page.getByText(recipeName, { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Match ingredients" })).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveAttribute(DIALOG_BACK_PENDING_ATTR);
}

test("a recipe whose ingredients all match saves without a review step", async ({ page }) => {
  const recipeName = unique("Salad");
  const dialog = await openNewRecipe(page, recipeName);
  await fillIngredient(page, "Olive oil", "2", "dl");
  await dialog.getByRole("button", { name: "Create recipe" }).click();

  await expect(page.getByText("Saved · 1 ingredient linked to your pantry")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Listed on the Recipes tab (and possibly in a suggestion block too).
  await expect(page.getByText(recipeName, { exact: true }).first()).toBeVisible();
});

test("an uncertain ingredient is reviewed, linked to the suggestion, and never becomes a new item", async ({
  page,
}) => {
  const recipeName = unique("Tomato soup");
  const dialog = await openNewRecipe(page, recipeName);
  await fillIngredient(page, "Tomater", "4", "pcs");
  await dialog.getByRole("button", { name: "Create recipe" }).click();

  // Step 2: the Swedish "Tomater" isn't a confident match for "Tomatoes",
  // so it's only offered (UX-90): the row starts on "Create new", names
  // the closest item, and needs a tap on "Use existing" to link it.
  const review = page.getByRole("dialog", { name: "Match ingredients" });
  await expect(review).toBeVisible();
  const row = review.getByRole("group", { name: "4 pcs Tomater" });
  await expect(row.getByText("Closest match: Tomatoes.")).toBeVisible();
  await expect(row.getByRole("button", { name: "Create new" })).toHaveAttribute("aria-pressed", "true");
  await expect(row.getByRole("button", { name: "Use existing" })).toHaveAttribute("aria-pressed", "false");
  await expect(row.getByRole("combobox", { name: "Pantry item for Tomater" })).toHaveCount(0);
  await row.getByRole("button", { name: "Use existing" }).click();
  await expect(row.getByRole("combobox", { name: "Pantry item for Tomater" })).toHaveValue("Tomatoes · Produce");
  await expect(row.getByRole("button", { name: "Use existing" })).toHaveAttribute("aria-pressed", "true");

  // Back (the text button in the footer; the header has an arrow too)
  // returns to the recipe fields with nothing saved yet.
  await review.getByRole("button", { name: "Back" }).last().click();
  const recipeStep = page.getByRole("dialog", { name: "New recipe" });
  await expect(recipeStep.getByRole("button", { name: "Next: match ingredients" })).toBeVisible();
  await recipeStep.getByRole("button", { name: "Next: match ingredients" }).click();
  await review.getByRole("button", { name: "Create recipe" }).click();

  await expect(page.getByText("Saved · 1 ingredient linked to your pantry")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // After a reload the link is kept: editing the recipe and saving again
  // doesn't ask about "Tomater" a second time.
  await page.reload();
  await openRecipesTab(page);
  await (await openRowSheet(page, recipeName)).getByRole("button", { name: "Edit recipe" }).click();
  const edit = page.getByRole("dialog", { name: "Edit recipe" });
  await waitForSheetSettled(edit);
  await edit.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // No phantom "Tomater" item appeared in the pantry.
  await searchInventory(page, "Tomat");
  // Desktop shows a table and phones show cards, so only one is visible.
  await expect(page.getByText("Tomatoes", { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("Tomater", { exact: true })).toHaveCount(0);
});

// A name no pantry item resembles, so the row gets no suggestion. Random
// letters rather than a shared prefix, since the desktop and mobile runs
// share one household and a common prefix would fuzzily match the item the
// other run created.
// Long on purpose. The matcher scores bigram overlap and suggests anything
// at 0.35 or more, so a 10-letter name could land on a pantry item by luck
// (the seeded "Tomatoes" shares om/ma/at with "romatmnaai", 0.375) and the
// row would show a suggestion instead of "Nothing close". At 24 letters a
// 7-bigram name needs 6 shared bigrams to reach 0.35, which random letters
// don't do.
const nonsenseName = () =>
  Array.from({ length: 24 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");

test("the review step creates a new item, blocks an incomplete row, and folds away confident matches", async ({
  page,
}) => {
  const recipeName = unique("Stew");
  const spice = nonsenseName();
  const dialog = await openNewRecipe(page, recipeName);
  await fillIngredient(page, "Olive oil", "1", "dl");
  await dialog.getByRole("button", { name: "Add ingredient" }).click();
  await dialog.getByPlaceholder("Ingredient").nth(1).fill(spice);
  await dialog.getByPlaceholder("Qty").nth(1).fill("1");
  await dialog.getByPlaceholder("Unit").nth(1).fill("krm");
  await dialog.getByPlaceholder("Unit").nth(1).press("Tab");
  await dialog.getByRole("button", { name: "Create recipe" }).click();

  const review = page.getByRole("dialog", { name: "Match ingredients" });
  await expect(review.getByRole("heading", { name: "Match ingredients" })).toBeFocused();

  // The confident "Olive oil" row is folded into the summary.
  const oliveOil = review.getByRole("group", { name: "1 dl Olive oil" });
  await expect(oliveOil).toHaveCount(0);
  await review.getByRole("button", { name: "Show", exact: true }).click();
  await expect(oliveOil).toBeVisible();
  await review.getByRole("button", { name: "Hide" }).click();
  await expect(oliveOil).toHaveCount(0);

  // No match, so it defaults to Create new with a pantry-friendly unit and
  // a neutral note (not a warning about our own default).
  const row = review.getByRole("group", { name: `1 krm ${spice}` });
  await expect(row.getByText("Nothing close in your pantry, so this becomes a new item.")).toBeVisible();
  await expect(row.getByRole("button", { name: "Create new" })).toHaveAttribute("aria-pressed", "true");
  await expect(row.getByRole("textbox", { name: "Counted in" })).toHaveValue("pcs");
  await expect(row.getByText("The pantry will count it in pcs. Change it if you buy it differently.")).toBeVisible();

  // A new item needs a name: Save is blocked, and focus lands on the field.
  const newName = row.getByRole("textbox", { name: "New item name" });
  await newName.fill("");
  await review.getByRole("button", { name: "Create recipe" }).click();
  await expect(review.getByRole("alert").filter({ hasText: "1 ingredient still needs a choice." })).toBeVisible();
  await expect(newName).toBeFocused();
  await expect(newName).toHaveAttribute("aria-invalid", "true");

  const itemName = `${spice} jar`;
  await newName.fill(itemName);
  const category = row.getByRole("combobox", { name: "Category" });
  await category.fill("Spices");
  // Leave the field so its suggestion popup closes.
  await category.press("Tab");

  // Nothing in the step scrolls sideways. Measured on the dialog sheet, the
  // one scroll container (the form isn't one, and DialogFooter bleeds -mx-4
  // past it into the sheet's padding on purpose).
  const { scrollWidth, clientWidth } = await review.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth + 1);

  await review.getByRole("button", { name: "Create recipe" }).click();
  await expect(page.getByText("Saved · 2 ingredients linked to your pantry")).toBeVisible();

  // The new item exists, under the chosen name.
  await searchInventory(page, spice);
  await expect(page.getByText(itemName, { exact: true }).filter({ visible: true }).first()).toBeVisible();
});

test("water defaults to Don't track, saves without creating an item, and isn't asked about again", async ({
  page,
}) => {
  const firstName = unique("Bread");
  const secondName = unique("Porridge");
  const dialog = await openNewRecipe(page, firstName);
  await fillIngredient(page, "vatten", "3", "dl");
  await dialog.getByRole("button", { name: "Create recipe" }).click();

  const review = page.getByRole("dialog", { name: "Match ingredients" });
  const row = review.getByRole("group", { name: "3 dl vatten" });
  await expect(row.getByText("Usually not kept in the pantry.")).toBeVisible();
  await expect(row.getByRole("button", { name: "Don't track" })).toHaveAttribute("aria-pressed", "true");
  await expect(row.getByText(/cooking, shopping and cost skip it/)).toBeVisible();
  await review.getByRole("button", { name: "Create recipe" }).click();
  await expectSavedWithoutReview(page, firstName);

  // The answer is remembered: the next recipe with water saves straight away.
  const second = await openNewRecipe(page, secondName);
  await fillIngredient(page, "Vatten", "5", "dl");
  await second.getByRole("button", { name: "Create recipe" }).click();
  await expectSavedWithoutReview(page, secondName);

  // And no "vatten" item was ever created.
  await searchInventory(page, "vatten");
  await expect(page.getByText(/vatten/i).filter({ visible: true })).toHaveCount(0);
});

test("linking \"eggs\" to Egg once makes it a confident match on the next recipe", async ({ page }) => {
  const dialog = await openNewRecipe(page, unique("Omelette"));
  await fillIngredient(page, "eggs", "3", "pcs");
  await dialog.getByRole("button", { name: "Create recipe" }).click();

  // A plural is only a suggestion the first time: offered, not preselected.
  const review = page.getByRole("dialog", { name: "Match ingredients" });
  const row = review.getByRole("group", { name: "3 pcs eggs" });
  await expect(row.getByRole("button", { name: "Create new" })).toHaveAttribute("aria-pressed", "true");
  await row.getByRole("button", { name: "Use existing" }).click();
  await expect(row.getByRole("combobox", { name: "Pantry item for eggs" })).toHaveValue("Egg · Dairy & eggs");
  await review.getByRole("button", { name: "Create recipe" }).click();
  await expect(page.getByText("Saved · 1 ingredient linked to your pantry")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // The household's answer is now an alias, so "eggs" skips the review.
  const second = await openNewRecipe(page, unique("Pancakes"));
  await fillIngredient(page, "eggs", "2", "pcs");
  await second.getByRole("button", { name: "Create recipe" }).click();
  await expect(page.getByText("Saved · 1 ingredient linked to your pantry").last()).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

// MATCH-3: a fresh item per run, since a remembered conversion is saved on
// the item and the desktop and mobile runs share one household.
async function insertItemCountedInPcs(name: string) {
  return withDb(async (client) => {
    const id = `e2e-inv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    await client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Pantry', 3, 'pcs', now())`,
      [id, E2E_HOUSEHOLD.id, name],
    );
    return id;
  });
}

// Plans `recipeName` for tonight in the current week, the way the planner
// would, so "Mark as cooked" can be opened on it.
async function planForToday(recipeName: string) {
  await withDb(async (client) => {
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const monday = new Date(today);
    monday.setUTCDate(today.getUTCDate() - ((today.getUTCDay() + 6) % 7));
    const tag = uniqueTag();
    await client.query(
      `INSERT INTO "MealPlan" (id, "householdId", "weekStartDate") VALUES ($1, $2, $3)
       ON CONFLICT ("householdId", "weekStartDate") DO NOTHING`,
      [`e2e-plan-${tag}`, E2E_HOUSEHOLD.id, monday],
    );
    await client.query(
      `INSERT INTO "MealPlanEntry" (id, "mealPlanId", date, "mealType", "recipeId")
       SELECT $1, plan.id, $2, 'DINNER', recipe.id
       FROM "MealPlan" plan, "Recipe" recipe
       WHERE plan."householdId" = $3 AND plan."weekStartDate" = $4
         AND recipe."householdId" = $3 AND recipe.name = $5`,
      [`e2e-entry-${tag}`, today, E2E_HOUSEHOLD.id, monday, recipeName],
    );
  });
}

test("remembering 1 pcs = 2000 g for an item skips the unit question next time, and cooking uses it", async ({
  page,
}) => {
  const itemName = `Mjöl ${nonsenseName()}`;
  await insertItemCountedInPcs(itemName);

  const recipeName = unique("Bread");
  const dialog = await openNewRecipe(page, recipeName);
  await fillIngredient(page, itemName, "300", "g");
  await dialog.getByRole("button", { name: "Create recipe" }).click();

  // The name matches exactly, but grams can't become pieces on their own.
  const review = page.getByRole("dialog", { name: "Match ingredients" });
  const row = review.getByRole("group", { name: `300 g ${itemName}` });
  await expect(row.getByText("The recipe uses g and the pantry counts it in pcs. How should they match?")).toBeVisible();
  const units = row.getByRole("group", { name: `Unit for ${itemName}` });
  // No typical weight for this name, so nothing is guessed.
  await expect(units.getByRole("radio", { name: "Decide when cooking" })).toBeChecked();

  // Remembering needs a number: an empty one blocks the save.
  await units.getByRole("radio", { name: "Remember for this item" }).check();
  const factor = units.getByRole("textbox", { name: "How many g in 1 pcs" });
  await expect(factor).toHaveValue("");
  await review.getByRole("button", { name: "Create recipe" }).click();
  await expect(review.getByRole("alert").filter({ hasText: "1 ingredient still needs a choice." })).toBeVisible();

  await factor.fill("2000");
  await review.getByRole("button", { name: "Create recipe" }).click();
  await expect(page.getByText("Saved · 1 ingredient linked to your pantry")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // The item now knows its grams, so another recipe in grams (or kilos)
  // saves without asking.
  const second = await openNewRecipe(page, unique("Rolls"));
  await fillIngredient(page, itemName, "0.5", "kg");
  await second.getByRole("button", { name: "Create recipe" }).click();
  await expect(page.getByText("Saved · 1 ingredient linked to your pantry").last()).toBeVisible();
  // The save closed the sheet with a history.back(), which must land before
  // the goto below or it can step the page off the planner (MAINT-119).
  await waitForDialogHistory(page);

  // Cooking the first recipe proposes 300 g as 0.15 of the 2 kg bag, with
  // no "enter the amount manually" note.
  await planForToday(recipeName);
  await page.goto("/dashboard/meal-planning");
  await (await openRowSheet(page, recipeName)).getByRole("button", { name: "Mark as cooked" }).click();
  const cooked = page.getByRole("dialog", { name: "Mark as cooked" });
  await expect(cooked.getByRole("textbox", { name: `Quantity to use for ${itemName}` })).toHaveValue("0.15");
  await expect(cooked.getByText(/enter the amount manually/)).toHaveCount(0);
});

test("a single recipe can use its own amount in the pantry's unit instead", async ({ page }) => {
  const itemName = `Mjöl ${nonsenseName()}`;
  await insertItemCountedInPcs(itemName);

  const recipeName = unique("Cake");
  const dialog = await openNewRecipe(page, recipeName);
  await fillIngredient(page, itemName, "300", "g");
  await dialog.getByRole("button", { name: "Create recipe" }).click();

  const review = page.getByRole("dialog", { name: "Match ingredients" });
  const units = review.getByRole("group", { name: `Unit for ${itemName}` });
  await units.getByRole("radio", { name: "In this recipe only" }).check();
  await units.getByRole("textbox", { name: "Amount in pcs for this recipe" }).fill("0.2");
  await review.getByRole("button", { name: "Create recipe" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // After a reload, the row reads 0.2 pcs.
  await page.reload();
  await openRecipesTab(page);
  await (await openRowSheet(page, recipeName)).getByRole("button", { name: "Edit recipe" }).click();
  const edit = page.getByRole("dialog", { name: "Edit recipe" });
  await expect(edit.getByPlaceholder("Qty")).toHaveValue("0.2");
  await expect(edit.getByPlaceholder("Unit")).toHaveValue("pcs");
  await edit.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Nothing was remembered for the item, so grams still get asked about in
  // the next recipe.
  const second = await openNewRecipe(page, unique("Muffins"));
  await fillIngredient(page, itemName, "100", "g");
  await second.getByRole("button", { name: "Create recipe" }).click();
  await expect(page.getByRole("dialog", { name: "Match ingredients" })).toBeVisible();
});

test("a server error takes focus once it renders", async ({ page }) => {
  // The form is `noValidate` (UX-183b) and only flags empty fields itself, so
  // zero portions reaches the server, which rejects it.
  const dialog = await openNewRecipe(page, unique("Soup"));
  await dialog.getByRole("spinbutton", { name: "Portions" }).fill("0");
  await dialog.getByRole("button", { name: "Create recipe" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Portions must be at least 1");
  await expect(dialog.getByRole("alert")).toBeFocused();
});

// UX-93: Enter in an ingredient name used to fall through to the form and
// jump to "Match ingredients" before quantity or unit were filled in.
test("Enter in an ingredient name moves to its quantity and never submits", async ({ page }) => {
  const dialog = await openNewRecipe(page, unique("Pancakes"));
  const name = dialog.getByPlaceholder("Ingredient");
  await name.pressSequentially("Wheat flour");
  await name.press("Enter");

  await expect(dialog.getByPlaceholder("Qty")).toBeFocused();
  await expect(page.getByRole("dialog", { name: "New recipe" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Match ingredients" })).toHaveCount(0);
  await expect(name).toHaveValue("Wheat flour");
});

test("tapping the Use row accepts the typed ingredient and closes the suggestions", async ({ page }) => {
  const dialog = await openNewRecipe(page, unique("Crepes"));
  // A name no suggestion matches, so the popup shows only the Use row
  // ("Wheat flour" is a seeded pantry item and would list it instead).
  const typed = unique("Zzyzx");
  await dialog.getByPlaceholder("Ingredient").pressSequentially(typed);
  const use = page.getByRole("button", { name: `Use "${typed}"` });
  await use.click();

  await expect(use).toHaveCount(0);
  await expect(dialog.getByPlaceholder("Qty")).toBeFocused();
  await expect(dialog.getByPlaceholder("Ingredient")).toHaveValue(typed);
  await expect(page.getByRole("dialog", { name: "New recipe" })).toBeVisible();
});

// A12: tapping Use in the last row's unit only accepts it; adding a blank
// row after the last one is Enter's job, not a tap's.
test("tapping the Use row in the last unit field accepts it without adding a row", async ({ page }) => {
  const dialog = await openNewRecipe(page, unique("Blinis"));
  await dialog.getByPlaceholder("Ingredient").pressSequentially(unique("Zzyzx"));
  const unit = dialog.getByPlaceholder("Unit");
  await unit.fill("");
  await unit.pressSequentially("qqx");
  const use = page.getByRole("button", { name: 'Use "qqx"' });
  await use.click();

  await expect(use).toHaveCount(0);
  await expect(unit).toHaveValue("qqx");
  await expect(dialog.getByPlaceholder("Ingredient")).toHaveCount(1);
  await expect(page.getByRole("dialog", { name: "New recipe" })).toBeVisible();
});

// "Paste ingredients": a copied list becomes rows in one go, through the
// same parser the importers use, then saves through the normal match step.
// Both lines name a seeded pantry item exactly, so nothing needs review.
test("pasted ingredient lines become rows that save like typed ones", async ({ page }) => {
  const recipeName = unique("Soup");
  const dialog = await openNewRecipe(page, recipeName);
  const paste = dialog.getByRole("button", { name: "Paste ingredients" });
  await paste.click();
  await expect(paste).toHaveAttribute("aria-expanded", "true");
  const list = dialog.getByRole("textbox", { name: "Ingredient list" });
  await expect(list).toBeFocused();
  await list.fill("2 dl Olive oil\n\n- 3 Tomatoes, diced");
  await dialog.getByRole("button", { name: "Add to recipe" }).click();

  // The blank starting row was replaced, not left above the pasted ones.
  await expect(list).toHaveCount(0);
  const names = dialog.getByPlaceholder("Ingredient");
  await expect(names).toHaveCount(2);
  await expect(names.nth(0)).toHaveValue("Olive oil");
  await expect(names.nth(0)).toBeFocused();
  await expect(dialog.getByPlaceholder("Qty").nth(0)).toHaveValue("2");
  await expect(dialog.getByPlaceholder("Unit").nth(0)).toHaveValue("dl");
  await expect(names.nth(1)).toHaveValue("Tomatoes");
  await expect(dialog.getByPlaceholder("Qty").nth(1)).toHaveValue("3");
  await expect(dialog.getByPlaceholder("Unit").nth(1)).toHaveValue("pcs");
  await expect(dialog.getByText("diced", { exact: true })).toBeVisible();

  await dialog.getByRole("button", { name: "Create recipe" }).click();
  await expect(page.getByText("Saved · 2 ingredients linked to your pantry")).toBeVisible();
  await expectSavedWithoutReview(page, recipeName);

  // Saved: both rows come back in the edit form after a reload.
  await page.reload();
  await openRecipesTab(page);
  await (await openRowSheet(page, recipeName)).getByRole("button", { name: "Edit recipe" }).click();
  const edit = page.getByRole("dialog", { name: "Edit recipe" });
  await expect(edit.getByPlaceholder("Ingredient")).toHaveCount(2);
  await expect(edit.getByPlaceholder("Ingredient").nth(1)).toHaveValue("Tomatoes");
});

// Typing a long recipe by keyboard: Add ingredient sits under the last row
// and focuses the new row's name, Enter walks name → quantity → unit, and
// Enter in the last row's unit starts the next row instead of submitting.
test("ingredient rows are added from below and Enter starts the next row", async ({ page }) => {
  const dialog = await openNewRecipe(page, unique("Bread"));
  const names = dialog.getByPlaceholder("Ingredient");
  await expect(names).toHaveCount(1);

  await dialog.getByRole("button", { name: "Add ingredient" }).click();
  await expect(names).toHaveCount(2);
  await expect(names.nth(1)).toBeFocused();

  await names.nth(1).pressSequentially("Yeast");
  await names.nth(1).press("Enter");
  const quantity = dialog.getByPlaceholder("Qty").nth(1);
  await expect(quantity).toBeFocused();
  await quantity.fill("25");
  await quantity.press("Enter");
  // By placeholder, not role: once the unit's suggestions open, the other
  // rows' unit comboboxes leave the accessibility tree and `.nth(1)` by role
  // would find nothing.
  const unit = dialog.getByPlaceholder("Unit").nth(1);
  await expect(unit).toHaveRole("combobox");
  await expect(unit).toBeFocused();
  await unit.fill("g");
  // No suggestion highlighted, so Enter is the row's, not the popup's.
  await expect(unit).not.toHaveAttribute("aria-activedescendant", /.+/);
  await unit.press("Enter");

  await expect(names).toHaveCount(3);
  await expect(names.nth(2)).toBeFocused();
  await expect(page.getByRole("dialog", { name: "New recipe" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Match ingredients" })).toHaveCount(0);
  await expect(dialog.getByPlaceholder("Unit").nth(1)).toHaveValue("g");
});
