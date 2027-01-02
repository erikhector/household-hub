import { expect, test, type Locator, type Page } from "@playwright/test";
import bcrypt from "bcryptjs";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format, plural } from "@/lib/i18n/format";
import { mondayOf, unique, uniqueId, withDb } from "./db";
import { E2E_PASSWORD } from "./seed-data";
import {
  dismissCookieNotice,
  dropServerActions,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  openRowSheet,
  waitForDialogHistory,
  waitForSheetSettled,
} from "./ui";

// UX-237 (DESIGN.md M5, M8): one dropped request in Meal planning used to
// replace the page with the dashboard error boundary, and a recipe someone
// had just typed in went with it. Now the page or dialog stays, says so, and
// the same action works once the connection is back.
//
// Each test has its own owner and household, so its plan and recipes hold
// only what the test put there. The Swedish owner's language is on the
// account alone, with no locale cookie in the browser.
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

const DAY_MS = 24 * 60 * 60 * 1000;
// A Monday far enough ahead that no day in it has passed.
const WEEK = "2033-06-06";
const dayOf = (offset: number) => new Date(Date.parse(`${WEEK}T00:00:00.000Z`) + offset * DAY_MS);
const plannerUrl = `/dashboard/meal-planning?week=${WEEK}`;
const recipesUrl = "/dashboard/meal-planning?tab=recipes";

let ownerId = "";
let homeId = "";
let shots = 0;

test.afterEach(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "Household" WHERE id = $1`, [homeId]);
    await client.query(`DELETE FROM "User" WHERE id = $1`, [ownerId]);
  });
});

async function seedStock(name: string, quantity = 5) {
  const id = uniqueId("e2e-ux237-item");
  await withDb((client) =>
    client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Pantry', $4, 'pcs', now())`,
      [id, homeId, name, quantity],
    ),
  );
  return id;
}

/** A recipe for 2, with 3 pcs of `stockId` in it when that's given. */
async function seedRecipe(name: string, stock?: { id: string; name: string }) {
  const id = uniqueId("e2e-ux237-recipe");
  await withDb(async (client) => {
    await client.query(`INSERT INTO "Recipe" (id, "householdId", name, servings) VALUES ($1, $2, $3, 2)`, [
      id,
      homeId,
      name,
    ]);
    if (stock) {
      await client.query(
        `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit, "inventoryItemId")
         VALUES ($1, $2, $3, 3, 'pcs', $4)`,
        [`${id}-a`, id, stock.name, stock.id],
      );
    }
  });
  return id;
}

/** Plans a dinner `offset` days into the test's week (or on `date`). */
async function seedMeal({
  name = null,
  recipeId = null,
  batchId = null,
  offset = 0,
}: {
  name?: string | null;
  recipeId?: string | null;
  batchId?: string | null;
  offset?: number;
}) {
  const id = uniqueId("e2e-ux237-meal");
  const date = dayOf(offset);
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "MealPlan" (id, "householdId", "weekStartDate") VALUES ($1, $2, $3)
       ON CONFLICT ("householdId", "weekStartDate") DO NOTHING`,
      [uniqueId("e2e-ux237-plan"), homeId, mondayOf(date)],
    );
    await client.query(
      `INSERT INTO "MealPlanEntry"
         (id, "mealPlanId", date, "mealType", "recipeId", "freeformName", portions, "preparedBatchId", "preparedPortionsUsed")
       SELECT $1, plan.id, $2, 'DINNER', $3, $4, 2, $5, $6
       FROM "MealPlan" plan WHERE plan."householdId" = $7 AND plan."weekStartDate" = $8`,
      [id, date, recipeId, name, batchId, batchId ? 2 : 0, homeId, mondayOf(date)],
    );
  });
  return id;
}

type SavedMeal = {
  name: string | null;
  recipeId: string | null;
  date: string;
  note: string | null;
  freeformIngredients: string | null;
  cooked: boolean;
};

/** The household's planned meals as saved, whatever the page shows. */
const meals = () =>
  withDb(async (client) => {
    const { rows } = await client.query<SavedMeal>(
      `SELECT e."freeformName" AS name, e."recipeId", to_char(e.date, 'YYYY-MM-DD') AS date, e.note,
              e."freeformIngredients", e."consumedAt" IS NOT NULL AS cooked
       FROM "MealPlanEntry" e JOIN "MealPlan" p ON p.id = e."mealPlanId"
       WHERE p."householdId" = $1 ORDER BY e.date, e.id`,
      [homeId],
    );
    return rows;
  });

const recipes = () =>
  withDb(async (client) => {
    const { rows } = await client.query<{ name: string; instructions: string | null; star: boolean; soon: boolean }>(
      `SELECT name, instructions, "isFavorite" AS star, "cookSoonAt" IS NOT NULL AS soon
       FROM "Recipe" WHERE "householdId" = $1 ORDER BY name`,
      [homeId],
    );
    return rows;
  });

const onHand = (itemId: string) =>
  withDb(async (client) => {
    const { rows } = await client.query<{ quantity: number }>(`SELECT quantity FROM "InventoryItem" WHERE id = $1`, [
      itemId,
    ]);
    return Number(rows[0].quantity);
  });

const main = (page: Page) => page.getByRole("main");
const toastWith = (page: Page, text: string) => page.locator("[data-sonner-toast]").filter({ hasText: text });
const button = (scope: Page | Locator, name: string) => scope.getByRole("button", { name, exact: true });

async function expectNoCrash(page: Page) {
  await expect(
    page.getByText(/hit a problem|something went wrong|you're offline|stötte på ett problem|något gick fel|du är offline/i),
  ).toHaveCount(0);
}

type Loss = { where?: Locator; lose?: "request" | "response"; after?: number };

/** Does `act` with its request (or only the answer) lost, after letting
 * `after` requests through, checks that `message` shows in `where` (a toast
 * by default) and that the page is still there, then lets requests through
 * again. */
async function dropped(
  page: Page,
  act: () => Promise<void>,
  message: string,
  { where, lose = "request", after = 0 }: Loss = {},
) {
  const connection = await dropServerActions(page, lose, after);
  await act();
  // First, so an earlier message with the same words can't stand in for this one.
  await expect.poll(() => connection.dropped()).toBeGreaterThan(0);
  const shown = where ? where.getByRole("alert").filter({ hasText: message }) : toastWith(page, message).first();
  await expect(shown).toBeVisible();
  if (where) await expect(shown).toBeInViewport({ ratio: 1 });
  await expectNoCrash(page);
  await expectNoHorizontalOverflow(page);
  if (process.env.E2E_SCREENSHOT_DIR) {
    const { project, title, line } = test.info();
    await page.screenshot({
      path: `${process.env.E2E_SCREENSHOT_DIR}/${project.name}-ux-237-${line}-${++shots}-${title.replace(/\W+/g, "-").slice(0, 40)}.png`,
    });
  }
  await connection.restore();
}

for (const [locale, dictionary] of [
  ["en", en],
  ["sv", sv],
] as const) {
  const t = dictionary.mealPlanning;

  test.describe(locale, () => {
    test.beforeEach(async ({ page, context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      ownerId = uniqueId("e2e-ux237-owner");
      homeId = uniqueId("e2e-ux237-home");
      await withDb(async (client) => {
        await client.query(
          `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale)
           VALUES ($1, $2, $3, 'Ada', now(), $4)`,
          [ownerId, `${ownerId}@squirrel.test`, await bcrypt.hash(E2E_PASSWORD, 10), locale],
        );
        await client.query(`INSERT INTO "Household" (id, name) VALUES ($1, $2)`, [homeId, unique("Home")]);
        await client.query(
          `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'OWNER')`,
          [`${homeId}-owner`, homeId, ownerId],
        );
      });

      // Logged out, the page follows the browser, which is English.
      await page.goto("/login");
      const logIn = page.getByRole("button", { name: en.auth.login.submit });
      await expectHydrated(logIn);
      await page.getByLabel(en.auth.login.email).fill(`${ownerId}@squirrel.test`);
      await page.getByLabel(en.auth.login.password, { exact: true }).fill(E2E_PASSWORD);
      await logIn.click();
      await expect(page).toHaveURL(/\/dashboard$/);
    });

    async function openFrom(page: Page, url: string, name: string) {
      await page.goto(url);
      const opener = main(page).getByRole("button", { name, exact: true }).first();
      await expectHydrated(opener);
      await expectRouterPatched(page);
      await opener.click();
    }

    async function fromPlannerMenu(page: Page, item: string) {
      const more = button(page, t.morePlannerActions);
      await expectHydrated(more);
      await expectRouterPatched(page);
      await more.click();
      await page.getByRole("menuitem", { name: item, exact: true }).click();
    }

    async function fillNewRecipe(page: Page, name: string, ingredient: string) {
      await openFrom(page, recipesUrl, t.newRecipe);
      const form = page.getByRole("dialog", { name: t.newRecipeDialogTitle });
      await form.getByLabel(t.recipeNameLabel, { exact: true }).fill(name);
      await form.getByLabel(t.instructionsLabel, { exact: true }).fill("Simmer for an hour");
      await form.getByPlaceholder(t.ingredientNamePlaceholder, { exact: true }).fill(ingredient);
      await form.getByPlaceholder(t.ingredientQuantityPlaceholder, { exact: true }).fill("3");
      return form;
    }

    test("a new recipe survives a dropped check and a dropped save, and is made once", async ({ page }) => {
      const name = unique("Stew");
      const ingredient = unique("Parsnip");
      const form = await fillNewRecipe(page, name, ingredient);
      await dropped(page, () => button(form, t.create).click(), t.prepConnectionError, { where: form });
      // Out of "Checking ingredients…", with everything still typed.
      await expect(button(form, t.create)).toBeEnabled();
      await expect(form.getByLabel(t.recipeNameLabel, { exact: true })).toHaveValue(name);
      await expect(form.getByLabel(t.instructionsLabel, { exact: true })).toHaveValue("Simmer for an hour");
      await expect(form.getByPlaceholder(t.ingredientNamePlaceholder, { exact: true })).toHaveValue(ingredient);
      await expect(form.getByPlaceholder(t.ingredientQuantityPlaceholder, { exact: true })).toHaveValue("3");

      // Not in the pantry, so the check asks about it, and Create there saves.
      await button(form, t.create).click();
      const review = page.getByRole("dialog", { name: t.ingredientReview.title });
      await dropped(page, () => button(review, t.create).click(), t.recipesUnconfirmed, { where: review });
      expect(await recipes()).toEqual([]);

      await button(review, t.create).click();
      await waitForDialogHistory(page);
      await expect(main(page).getByText(name, { exact: true }).first()).toBeVisible();
      expect(await recipes()).toMatchObject([{ name, instructions: "Simmer for an hour" }]);
    });

    test("a new recipe with only the save's answer lost says it couldn't be confirmed", async ({ page }) => {
      const stock = unique("Lentils");
      await seedStock(stock);
      const name = unique("Soup");
      const form = await fillNewRecipe(page, name, stock);
      // Every ingredient is known, so one tap checks and saves: the check
      // goes through, and the save's answer doesn't.
      await dropped(page, () => button(form, t.create).click(), t.recipesUnconfirmed, {
        where: form,
        lose: "response",
        after: 1,
      });
      await expect(form.getByLabel(t.recipeNameLabel, { exact: true })).toHaveValue(name);
      expect(await recipes()).toHaveLength(1);
    });

    test("a dropped import from a web address keeps the address and can be retried", async ({ page }) => {
      await openFrom(page, recipesUrl, t.newRecipe);
      const form = page.getByRole("dialog", { name: t.newRecipeDialogTitle });
      // An address the server refuses to fetch, so the retry is answered
      // without leaving this machine.
      const url = "http://127.0.0.1/recipe";
      await form.getByLabel(t.importUrlLabel).fill(url);
      await dropped(page, () => button(form, t.importButton).click(), t.prepConnectionError, { where: form });
      await expect(form.getByLabel(t.importUrlLabel)).toHaveValue(url);
      await button(form, t.importButton).click();
      await expect(form.getByRole("alert")).toHaveText(t.importErrorBlockedHost);

      // It belongs to that attempt, not to the next recipe.
      await page.keyboard.press("Escape");
      await waitForDialogHistory(page);
      await button(main(page), t.newRecipe).click();
      await expect(form.getByLabel(t.importUrlLabel)).toBeVisible();
      await expect(form.getByRole("alert")).toHaveCount(0);
    });

    test("a dropped ingredient review offers Try again, and a dropped edit keeps its choices", async ({ page }) => {
      const stock = unique("Lentils");
      const stockId = await seedStock(stock);
      const name = unique("Curry");
      await seedRecipe(name, { id: stockId, name: stock });
      await page.goto(recipesUrl);
      const sheet = await openRowSheet(page, name);
      const review = page.getByRole("dialog", { name: t.ingredientReview.title });
      // The recipe itself is read first, then its matches.
      await dropped(page, () => button(sheet, t.reviewMatchesAriaLabel).click(), t.prepConnectionError, {
        where: review,
        after: 1,
      });
      await button(review, t.prepRetry).click();
      const untrack = button(review, t.ingredientReview.dontTrack);
      await untrack.click();
      await dropped(page, () => button(review, t.save).click(), t.prepConnectionError, { where: review });
      await expect(untrack).toHaveAttribute("aria-pressed", "true");
      await button(review, t.save).click();
      await waitForDialogHistory(page);

      // The edit form: one tap checks and saves, and the save is dropped.
      await button(await openRowSheet(page, name), t.editAriaLabel).click();
      const form = page.getByRole("dialog", { name: t.editRecipeDialogTitle });
      const renamed = unique("Dal");
      await form.getByLabel(t.recipeNameLabel, { exact: true }).fill(renamed);
      await dropped(page, () => button(form, t.save).click(), t.prepConnectionError, { where: form, after: 1 });
      await expect(form.getByLabel(t.recipeNameLabel, { exact: true })).toHaveValue(renamed);
      await button(form, t.save).click();
      await waitForDialogHistory(page);
      await expect(main(page).getByText(renamed, { exact: true }).first()).toBeVisible();
      expect(await recipes()).toMatchObject([{ name: renamed }]);
    });

    test("a dropped star, Cook soon, Duplicate and its Undo can all be retried", async ({ page }) => {
      const name = unique("Pie");
      await seedRecipe(name);
      await page.goto(recipesUrl);
      const star = button(main(page), format(t.favoriteAriaLabel, { name }));
      await expectHydrated(star);
      await dropped(page, () => star.click(), t.prepConnectionError);
      await expect(star).toHaveAttribute("aria-pressed", "false");
      await star.click();
      await expect.poll(async () => (await recipes())[0].star).toBe(true);
      await expect(star).toHaveAttribute("aria-pressed", "true");

      const sheet = await openRowSheet(page, name);
      await dropped(page, () => button(sheet, t.cookSoonAdd).click(), t.prepConnectionError);
      await button(sheet, t.cookSoonAdd).click();
      await expect(toastWith(page, format(t.cookSoonAddedToast, { name }))).toBeVisible();
      expect((await recipes())[0].soon).toBe(true);

      // Its row moved to the Cook soon shelf, which closed the sheet.
      await waitForDialogHistory(page);
      const again = await openRowSheet(page, name);
      await dropped(page, () => button(again, t.duplicateRecipe).click(), t.recipesUnconfirmed);
      expect(await recipes()).toHaveLength(1);
      await waitForDialogHistory(page);
      await button(await openRowSheet(page, name), t.duplicateRecipe).click();
      // The copy's edit form opens over the list; its toast stays in reach.
      await expect(page.getByRole("dialog", { name: t.editRecipeDialogTitle })).toBeVisible();
      const undo = (message: string) => button(toastWith(page, message), t.duplicateRecipeUndo);
      await dropped(page, () => undo(t.duplicateRecipeToast).click(), t.prepConnectionError);
      expect(await recipes()).toHaveLength(2);
      await undo(t.prepConnectionError).click();
      await expect(toastWith(page, t.duplicateRecipeUndoneToast)).toBeVisible();
      expect(await recipes()).toMatchObject([{ name }]);
    });

    async function fillCustomMeal(page: Page, name: string) {
      await openFrom(page, plannerUrl, t.addFirstDinner);
      const form = page.getByRole("dialog");
      await form.getByLabel(t.customMealNameLabel, { exact: true }).fill(name);
      await form.getByLabel(t.customMealIngredientsLabel).fill("2 onions\n1 leek");
      await form.getByLabel(t.mealNoteLabel).fill("Thaw the stock");
      return form;
    }

    test("a dropped Add meal keeps everything typed, and so does a dropped Edit meal", async ({ page }) => {
      const name = unique("Tacos");
      const form = await fillCustomMeal(page, name);
      await dropped(page, () => button(form, t.add).click(), t.planUnconfirmed, { where: form });
      await expect(form.getByLabel(t.customMealNameLabel, { exact: true })).toHaveValue(name);
      await expect(form.getByLabel(t.customMealIngredientsLabel)).toHaveValue("2 onions\n1 leek");
      await expect(form.getByLabel(t.mealNoteLabel)).toHaveValue("Thaw the stock");
      expect(await meals()).toEqual([]);
      await button(form, t.add).click();
      await waitForDialogHistory(page);
      await expect(main(page).getByText(name, { exact: true })).toBeVisible();
      expect(await meals()).toMatchObject([
        { name, note: "Thaw the stock", freeformIngredients: "2 onions\n1 leek" },
      ]);

      await button(await openRowSheet(page, name), t.editMealAriaLabel).click();
      const edit = page.getByRole("dialog", { name: t.editMealDialogTitle });
      const renamed = unique("Burritos");
      await edit.getByLabel(t.customMealNameLabel, { exact: true }).fill(renamed);
      await dropped(page, () => button(edit, t.save).click(), t.prepConnectionError, { where: edit });
      await expect(edit.getByLabel(t.customMealNameLabel, { exact: true })).toHaveValue(renamed);
      await button(edit, t.save).click();
      await waitForDialogHistory(page);
      await expect(main(page).getByText(renamed, { exact: true })).toBeVisible();
      expect(await meals()).toMatchObject([{ name: renamed }]);
    });

    test("Add meal with only the answer lost says it couldn't be confirmed", async ({ page }) => {
      const name = unique("Tacos");
      const form = await fillCustomMeal(page, name);
      await dropped(page, () => button(form, t.add).click(), t.planUnconfirmed, { where: form, lose: "response" });
      await expect(form.getByLabel(t.customMealNameLabel, { exact: true })).toHaveValue(name);
      expect(await meals()).toMatchObject([{ name }]);
    });

    test("a dropped Move meal keeps the day chosen", async ({ page }) => {
      const name = unique("Tacos");
      await seedMeal({ name });
      await page.goto(plannerUrl);
      await button(await openRowSheet(page, name), t.moveMealAriaLabel).click();
      const move = page.getByRole("dialog", { name: format(t.moveMealDialogTitle, { meal: name }) });
      await move.getByLabel(t.dateLabel).fill("2033-06-09");
      await dropped(page, () => button(move, t.moveMealSubmit).click(), t.prepConnectionError, { where: move });
      await expect(move.getByLabel(t.dateLabel)).toHaveValue("2033-06-09");
      expect(await meals()).toMatchObject([{ date: WEEK }]);

      // The error belongs to that attempt, not to the next opening.
      await page.keyboard.press("Escape");
      await waitForDialogHistory(page);
      await button(await openRowSheet(page, name), t.moveMealAriaLabel).click();
      await expect(move.getByLabel(t.dateLabel)).toHaveValue(WEEK);
      await expect(move.getByRole("alert")).toHaveCount(0);
      await move.getByLabel(t.dateLabel).fill("2033-06-09");
      await button(move, t.moveMealSubmit).click();
      await expect(toastWith(page, format(t.mealMovedToast, { meal: name }))).toBeVisible();
      expect(await meals()).toMatchObject([{ date: "2033-06-09" }]);
    });

    test("a dropped Add to plan keeps the day and portions", async ({ page }) => {
      const name = unique("Risotto");
      const recipeId = await seedRecipe(name);
      await page.goto(recipesUrl);
      await button(await openRowSheet(page, name), t.addToPlanButton).click();
      const plan = page.getByRole("dialog", { name: format(t.addToPlanDialogTitle, { recipe: name }) });
      await plan.getByLabel(t.dateLabel).fill("2033-06-09");
      await plan.getByLabel(t.portionsLabel).fill("6");
      const submit = button(plan, t.addToPlanSubmit);
      await dropped(page, () => submit.click(), t.planUnconfirmed, { where: plan });
      await expect(plan.getByLabel(t.dateLabel)).toHaveValue("2033-06-09");
      await expect(plan.getByLabel(t.portionsLabel)).toHaveValue("6");
      await submit.click();
      await waitForDialogHistory(page);
      await expect.poll(meals).toMatchObject([{ recipeId, date: "2033-06-09" }]);
      expect(await meals()).toHaveLength(1);
    });

    /** A planned dinner whose recipe takes 3 of the 5 lentils. */
    async function openMarkCooked(page: Page, open: (click: () => Promise<void>, dialog: Locator) => Promise<void>) {
      const stock = unique("Lentils");
      const stockId = await seedStock(stock);
      const name = unique("Curry");
      const recipeId = await seedRecipe(name, { id: stockId, name: stock });
      await seedMeal({ recipeId });
      await page.goto(plannerUrl);
      const sheet = await openRowSheet(page, name);
      const dialog = page.getByRole("dialog", { name: t.markCookedDialogTitle });
      await open(() => button(sheet, t.markCookedAriaLabel).click(), dialog);
      await expect(dialog.getByLabel(t.leftoverServingsLabel)).toBeVisible();
      return { dialog, stockId, name };
    }

    test("Mark as cooked, its preview and its Undo can each be dropped and retried", async ({ page }) => {
      const { dialog, stockId } = await openMarkCooked(page, async (click, shown) => {
        await dropped(page, click, t.prepConnectionError, { where: shown });
        await button(shown, t.prepRetry).click();
      });
      await dialog.getByLabel(t.leftoverServingsLabel).fill("2");
      const confirm = button(dialog, t.markCookedSubmit);
      await dropped(page, () => confirm.click(), t.prepConnectionError, { where: dialog });
      await expect(dialog.getByLabel(t.leftoverServingsLabel)).toHaveValue("2");
      await expect(dialog.getByRole("checkbox").first()).toBeChecked();
      expect(await onHand(stockId)).toBe(5);

      await confirm.click();
      const done = format(plural(2, t.mealMarkedCookedLeftoversToast), { count: 2 });
      await expect(toastWith(page, done)).toBeVisible();
      expect(await onHand(stockId)).toBe(2);
      await dropped(page, () => button(toastWith(page, done), t.undoMarkCooked).click(), t.prepConnectionError);
      expect(await onHand(stockId)).toBe(2);
      await button(toastWith(page, t.prepConnectionError), t.undoMarkCooked).click();
      await expect(toastWith(page, t.mealCookedUndoneToast)).toBeVisible();
      expect(await onHand(stockId)).toBe(5);
      expect(await meals()).toMatchObject([{ cooked: false }]);
    });

    test("a dropped Plan leftovers brings its button back", async ({ page }) => {
      const { dialog, name } = await openMarkCooked(page, (click) => click());
      await dialog.getByLabel(t.leftoverServingsLabel).fill("2");
      await button(dialog, t.markCookedSubmit).click();
      const done = format(plural(2, t.mealMarkedCookedLeftoversToast), { count: 2 });
      await dropped(page, () => button(toastWith(page, done), t.planLeftoversAction).click(), t.prepConnectionError);
      await button(toastWith(page, t.prepConnectionError), t.planLeftoversAction).click();
      const plan = page.getByRole("dialog", { name: format(t.addToPlanDialogTitle, { recipe: name }) });
      await expect(plan.getByLabel(t.dateLabel)).toHaveValue("2033-06-07");
      await expect(plan.getByLabel(t.portionsLabel)).toHaveValue("2");
    });

    test("cooking a planned meal again after only the answer was lost takes nothing more and offers no Undo", async ({
      page,
    }) => {
      const { dialog, stockId } = await openMarkCooked(page, (click) => click());
      const confirm = button(dialog, t.markCookedSubmit);
      await dropped(page, () => confirm.click(), t.prepConnectionError, { where: dialog, lose: "response" });
      expect(await onHand(stockId)).toBe(2);
      await confirm.click();
      const already = toastWith(page, t.mealAlreadyCookedToast);
      await expect(already).toBeVisible();
      await expect(button(already, t.undoMarkCooked)).toHaveCount(0);
      expect(await onHand(stockId)).toBe(2);
    });

    test("a dropped I cooked this says to check the plan, and the retry cooks it once", async ({ page }) => {
      const stock = unique("Lentils");
      const stockId = await seedStock(stock);
      const name = unique("Curry");
      const recipeId = await seedRecipe(name, { id: stockId, name: stock });
      await page.goto(recipesUrl);
      await button(await openRowSheet(page, name), t.cookedThisButton).click();
      const dialog = page.getByRole("dialog", { name: format(t.cookedTodayDialogTitle, { name }) });
      await dialog.getByLabel(t.leftoverServingsLabel).fill("1");
      const confirm = button(dialog, t.markCookedSubmit);
      await dropped(page, () => confirm.click(), t.planUnconfirmed, { where: dialog });
      await expect(dialog.getByLabel(t.leftoverServingsLabel)).toHaveValue("1");
      await confirm.click();
      await waitForDialogHistory(page);
      await expect.poll(meals).toMatchObject([{ recipeId, cooked: true }]);
      expect(await meals()).toHaveLength(1);
      expect(await onHand(stockId)).toBe(2);
    });

    test("a dropped Mark as eaten and its dropped Undo can both be retried", async ({ page }) => {
      const name = unique("Chili");
      const recipeId = await seedRecipe(name);
      const batchId = uniqueId("e2e-ux237-batch");
      await withDb((client) =>
        client.query(
          `INSERT INTO "PreparedBatch" (id, "householdId", "recipeId", "totalPortions", "remainingPortions", "updatedAt")
           VALUES ($1, $2, $3, 4, 2, now())`,
          [batchId, homeId, recipeId],
        ),
      );
      await seedMeal({ recipeId, batchId });
      await page.goto(plannerUrl);
      await button(await openRowSheet(page, name), t.prepEatenAction).click();
      const dialog = page.getByRole("dialog", { name: t.prepEatenDialogTitle });
      const confirm = button(dialog, t.prepEatenSubmit);
      await dropped(page, () => confirm.click(), t.prepConnectionError, { where: dialog });
      await confirm.click();
      const undo = (message: string) => button(toastWith(page, message), t.undoMarkCooked);
      await dropped(page, () => undo(t.prepEatenToast).click(), t.prepConnectionError);
      expect(await meals()).toMatchObject([{ cooked: true }]);
      await undo(t.prepConnectionError).click();
      await expect(toastWith(page, t.prepEatenUndoneToast)).toBeVisible();
      expect(await meals()).toMatchObject([{ cooked: false }]);
    });

    test("Add missing ingredients offers Try again, and a dropped add keeps the list name", async ({ page }) => {
      const stock = unique("Lentils");
      const stockId = await seedStock(stock, 1);
      const recipeId = await seedRecipe(unique("Curry"), { id: stockId, name: stock });
      await seedMeal({ recipeId });
      await page.goto(plannerUrl);
      const dialog = page.getByRole("dialog", { name: t.missingIngredientsDialogTitle });
      await dropped(page, () => fromPlannerMenu(page, t.addMissingIngredients), t.prepConnectionError, {
        where: dialog,
      });
      await button(dialog, t.prepRetry).click();

      const amount = dialog.getByRole("textbox", { name: format(t.missingIngredientQuantityLabel, { name: stock }) });
      await amount.fill("7");
      const listName = unique("Weekend");
      await dialog.getByLabel(t.newListNameLabel).fill(listName);
      const add = button(dialog, t.addMissingIngredientsSubmit);
      // The household has no list yet, so this makes one, and would again.
      await dropped(page, () => add.click(), t.newListUnconfirmed, { where: dialog });
      await expect(amount).toHaveValue("7");
      await expect(dialog.getByLabel(t.newListNameLabel)).toHaveValue(listName);
      await add.click();
      await waitForDialogHistory(page);
      const lists = await withDb(async (client) => {
        const { rows } = await client.query(
          `SELECT l.name, i.quantity FROM "ShoppingList" l JOIN "ShoppingListItem" i ON i."shoppingListId" = l.id
           WHERE l."householdId" = $1`,
          [homeId],
        );
        return rows;
      });
      expect(lists).toEqual([{ name: listName, quantity: 7 }]);
    });

    test("an import from a file keeps the file and the ticks through dropped requests", async ({ page }) => {
      const names = [unique("Pancakes"), unique("Waffles")];
      const file = names.map((name) => ({ "@type": "Recipe", name, recipeIngredient: ["3 eggs"], recipeInstructions: "Fry." }));
      await openFrom(page, recipesUrl, t.importFileButton);
      const dialog = page.getByRole("dialog", { name: t.importFileTitle });
      const pick = () =>
        dialog.getByLabel(t.importFileInputLabel).setInputFiles({
          name: "recipes.json",
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(file)),
        });
      await dropped(page, pick, t.prepConnectionError, { where: dialog });
      await button(dialog, t.prepRetry).click();

      await dialog.getByRole("checkbox", { name: new RegExp(names[1]) }).uncheck();
      const submit = button(dialog, format(plural(1, t.importFileSubmit), { count: 1 }));
      await dropped(page, () => submit.click(), t.recipesUnconfirmed, { where: dialog });
      await expect(dialog.getByRole("checkbox", { name: new RegExp(names[0]) })).toBeChecked();
      await expect(dialog.getByRole("checkbox", { name: new RegExp(names[1]) })).not.toBeChecked();
      expect(await recipes()).toEqual([]);
      await submit.click();
      await expect(toastWith(page, format(plural(1, t.importFileToast), { count: 1 }))).toBeVisible();
      expect(await recipes()).toMatchObject([{ name: names[0] }]);
    });

    test("a dropped Save as template keeps the name, and its use and delete can be undone after a dropped Undo", async ({
      page,
    }) => {
      const tt = t.templates;
      const meal = unique("Tacos");
      await seedMeal({ name: meal });
      await page.goto(plannerUrl);
      await fromPlannerMenu(page, tt.saveMenuItem);
      const save = page.getByRole("dialog", { name: tt.saveTitle });
      const template = unique("School week");
      await save.getByLabel(tt.nameLabel).fill(template);
      await dropped(page, () => button(save, tt.save).click(), t.prepConnectionError, { where: save });
      await expect(save.getByLabel(tt.nameLabel)).toHaveValue(template);
      await button(save, tt.save).click();
      await expect(toastWith(page, format(tt.savedToast, { name: template }))).toBeVisible();

      // Used on the next week, which is empty.
      await waitForDialogHistory(page);
      await page.goto("/dashboard/meal-planning?week=2033-06-13");
      await fromPlannerMenu(page, tt.pickMenuItem);
      const picker = page.getByRole("dialog", { name: tt.pickTitle });
      await button(picker, format(tt.useAriaLabel, { name: template })).click();
      const undo = (message: string) => button(toastWith(page, message), tt.undo);
      await dropped(
        page,
        () => undo(format(plural(1, tt.appliedToast), { count: 1 })).click(),
        t.prepConnectionError,
      );
      expect(await meals()).toHaveLength(2);
      await undo(t.prepConnectionError).click();
      await expect(toastWith(page, tt.undoneToast)).toBeVisible();
      expect(await meals()).toHaveLength(1);

      await waitForDialogHistory(page);
      await fromPlannerMenu(page, tt.pickMenuItem);
      await button(picker, format(tt.deleteAriaLabel, { name: template })).click();
      await dropped(page, () => undo(format(tt.deletedToast, { name: template })).click(), t.prepConnectionError);
      await expect(picker.getByText(template, { exact: true })).toHaveCount(0);
      await undo(t.prepConnectionError).click();
      await expect(picker.getByText(template, { exact: true })).toBeVisible();
    });

    test("the dropped Undo of a copied week and of Fill empty days can be retried", async ({ page }) => {
      await seedMeal({ name: unique("Tacos"), offset: -7 });
      await seedRecipe(unique("Pie"));
      await page.goto(plannerUrl);
      await fromPlannerMenu(page, t.copyLastWeek);
      const undo = (message: string, label: string) => button(toastWith(page, message), label);
      const copied = format(plural(1, t.copyLastWeekToast), { count: 1 });
      await dropped(page, () => undo(copied, t.copyLastWeekUndo).click(), t.prepConnectionError);
      expect(await meals()).toHaveLength(2);
      await undo(t.prepConnectionError, t.copyLastWeekUndo).click();
      await expect(toastWith(page, t.copyLastWeekUndoneToast)).toBeVisible();
      expect(await meals()).toHaveLength(1);

      await fromPlannerMenu(page, t.fillEmptyDays);
      const fill = page.getByRole("dialog", { name: t.fillEmptyDays });
      await waitForSheetSettled(fill);
      await button(fill, t.fillEmptyDaysSubmit).click();
      const filled = format(plural(1, t.fillEmptyDaysToast), { count: 1 });
      await dropped(page, () => undo(filled, t.fillEmptyDaysUndo).click(), t.prepConnectionError);
      expect(await meals()).toHaveLength(2);
      await undo(t.prepConnectionError, t.fillEmptyDaysUndo).click();
      await expect(toastWith(page, t.fillEmptyDaysUndoneToast)).toBeVisible();
      expect(await meals()).toHaveLength(1);
    });

    test("the dashboard error page follows the account's language without a cookie", async ({ page, context }) => {
      await seedRecipe(unique("Pie"));
      await page.goto(recipesUrl);
      const search = page.getByRole("searchbox", { name: t.searchRecipesPlaceholder });
      await expectHydrated(search);
      expect((await context.cookies()).filter(({ name }) => name === "locale")).toEqual([]);
      // Every recipe row formats dates as it renders, so the render that typing
      // causes throws. Broken by the keystroke itself, before React hears of
      // it: the week planner, mounted behind this tab, formats dates too. It can
      // hydrate after the recipes, and with a mouse it renders again right after
      // that (usePointerPlanning). Broken any sooner, either render could bring
      // up the error page before the search box was typed in (MAINT-154).
      await page.evaluate(() => {
        const breakDates = () => {
          Intl.DateTimeFormat = function () {
            throw new Error("UX-237 test");
          } as unknown as typeof Intl.DateTimeFormat;
        };
        window.addEventListener("input", breakDates, { capture: true, once: true });
      });
      await search.fill("P");
      const title = locale === "sv" ? "Den här sidan stötte på ett problem" : "This page hit a problem";
      await expect(page.getByText(title)).toBeVisible();
    });
  });
}
