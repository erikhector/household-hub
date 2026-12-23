import { expect, test, type Page } from "@playwright/test";
import { mondayOf, uniqueId, uniqueTag, withDb } from "./db";
import { farDay } from "./far-weeks";
import { E2E_HOUSEHOLD } from "./seed";
import { dismissCookieNotice, holdServerActions, openRowSheet, waitForDialogHistory } from "./ui";
import { en } from "@/lib/i18n/dictionaries/en";

// PERF-42: the meal-planning page no longer carries every recipe's
// instructions, notes and imported ingredient lines; a view that shows them
// reads the recipe when it opens. The edit form replaces those fields when it
// saves, so it must never open without them. Each test seeds its own two
// recipes (one with text, one without), a dinner and a lunch of them in a
// far-off week, and removes them again.
const t = en.mealPlanning;
const PATH = "/dashboard/meal-planning";
const DAY_MS = 24 * 60 * 60 * 1000;

let tag: string;
let name: string;
let plainName: string;
let recipeId: string;
let plainId: string;
let planId: string;
let week: string;
let step: string;
let notes: string;
let rawText: string;

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  tag = uniqueTag();
  name = `Dal ${tag}`;
  plainName = `Toast ${tag}`;
  step = `Simmer the ${tag} lentils`;
  notes = `Less salt for ${tag}`;
  rawText = `250 g rinsed ${tag} lentils`;
  recipeId = uniqueId("e2e-recipe-text");
  plainId = uniqueId("e2e-recipe-plain");
  planId = uniqueId("e2e-plan-text");
  const day = farDay("recipe-text");
  const monday = mondayOf(day);
  week = monday.toISOString().slice(0, 10);
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "Recipe" (id, "householdId", name, instructions, notes) VALUES ($1, $3, $4, $5, $6), ($2, $3, $7, '  ', NULL)`,
      [recipeId, plainId, E2E_HOUSEHOLD.id, name, `Chop the onion\n${step}`, notes, plainName],
    );
    // Untracked, so saving the form never stops at the ingredient review.
    await client.query(
      `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit, untracked, "rawText") VALUES ($1, $2, 'Lentils', 250, 'g', true, $3)`,
      [`${recipeId}-ing`, recipeId, rawText],
    );
    // A retry can draw a week an earlier run left behind.
    const plan = await client.query<{ id: string }>(
      `INSERT INTO "MealPlan" (id, "householdId", "weekStartDate") VALUES ($1, $2, $3)
       ON CONFLICT ("householdId", "weekStartDate") DO UPDATE SET "weekStartDate" = EXCLUDED."weekStartDate" RETURNING id`,
      [planId, E2E_HOUSEHOLD.id, monday],
    );
    planId = plan.rows[0].id;
    await client.query(
      `INSERT INTO "MealPlanEntry" (id, "mealPlanId", date, "mealType", "recipeId", portions)
       VALUES ($1, $3, $4, 'DINNER', $5, 2), ($2, $3, $4, 'LUNCH', $6, 2)`,
      [`${recipeId}-entry`, `${plainId}-entry`, planId, new Date(monday.getTime() + 2 * DAY_MS), recipeId, plainId],
    );
  });
});

test.afterEach(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "MealPlan" WHERE id = $1 AND "householdId" = $2`, [planId, E2E_HOUSEHOLD.id]);
    await client.query(`DELETE FROM "Recipe" WHERE id = ANY($1) AND "householdId" = $2`, [
      [recipeId, plainId],
      E2E_HOUSEHOLD.id,
    ]);
  });
});

async function savedText() {
  return withDb(async (client) => {
    const { rows } = await client.query<{ name: string; instructions: string; notes: string; rawText: string }>(
      `SELECT r.name, r.instructions, r.notes, i."rawText" FROM "Recipe" r JOIN "RecipeIngredient" i ON i."recipeId" = r.id WHERE r.id = $1`,
      [recipeId],
    );
    // A form posts a textarea's line breaks as CRLF.
    return rows.map((row) => ({ ...row, instructions: row.instructions.replaceAll("\r\n", "\n") }));
  });
}

const editDialog = (page: Page) => page.getByRole("dialog", { name: t.editRecipeDialogTitle });

test("the page doesn't carry the recipe's text, in the HTML or the RSC response", async ({ page }) => {
  const requests: Record<string, string>[] = [{}, { RSC: "1" }];
  for (const headers of requests) {
    const response = await page.request.get(`${PATH}?week=${week}`, { headers });
    expect(response.ok()).toBe(true);
    const body = await response.text();
    // The recipe itself is in there, so the rest is a real absence.
    expect(body).toContain(name);
    expect(body).not.toContain(step);
    expect(body).not.toContain(notes);
    expect(body).not.toContain(rawText);
  }
});

test("the sheet and its cook mode show the instructions and notes", async ({ page }) => {
  await page.goto(`${PATH}?tab=recipes`);
  const sheet = await openRowSheet(page, name);
  await expect(sheet.getByRole("listitem").filter({ hasText: step })).toBeVisible();
  await expect(sheet.getByText(notes)).toBeVisible();

  await sheet.getByRole("button", { name: t.cookModeButton, exact: true }).click();
  const cook = page.getByRole("dialog", { name: `Cooking ${name}` });
  await expect(cook.getByRole("button", { name: step })).toBeVisible();
  await expect(cook.getByText(notes)).toBeVisible();
});

test("a planned meal offers Cook only when its recipe has instructions", async ({ page }) => {
  await page.goto(`${PATH}?week=${week}`);
  const plain = await openRowSheet(page, plainName);
  await expect(plain.getByRole("button", { name: t.editMealAriaLabel })).toBeVisible();
  await expect(plain.getByRole("button", { name: t.cookModeButton, exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await waitForDialogHistory(page);

  const sheet = await openRowSheet(page, name);
  await sheet.getByRole("button", { name: t.cookModeButton, exact: true }).click();
  const cook = page.getByRole("dialog", { name: `Cooking ${name}` });
  await expect(cook.getByRole("button", { name: step })).toBeVisible();
  await expect(sheet).toBeHidden();
});

test("renaming a recipe keeps its text, and the next edit starts from what was saved", async ({ page }) => {
  const renamed = `Renamed ${tag}`;
  await page.goto(`${PATH}?tab=recipes`);
  await (await openRowSheet(page, name)).getByRole("button", { name: t.editAriaLabel, exact: true }).click();
  const edit = editDialog(page);
  await edit.getByLabel(t.recipeNameLabel, { exact: true }).fill(renamed);
  await edit.getByRole("button", { name: t.save, exact: true }).click();
  await waitForDialogHistory(page);

  await page.reload();
  const sheet = await openRowSheet(page, renamed);
  await expect(sheet.getByText(step)).toBeVisible();
  await expect(sheet.getByText(notes)).toBeVisible();
  expect(await savedText()).toEqual([
    { name: renamed, instructions: `Chop the onion\n${step}`, notes, rawText },
  ]);

  // Change the text, then open the form again without a reload: the text
  // read before the save must not come back, or a second save reverts it.
  await sheet.getByRole("button", { name: t.editAriaLabel, exact: true }).click();
  await edit.getByLabel(t.instructionsLabel).fill(`Rinse the ${tag} lentils`);
  await edit.getByRole("button", { name: t.save, exact: true }).click();
  await waitForDialogHistory(page);
  const again = await openRowSheet(page, renamed);
  await expect(again.getByText(`Rinse the ${tag} lentils`)).toBeVisible();
  await again.getByRole("button", { name: t.editAriaLabel, exact: true }).click();
  await expect(edit.getByLabel(t.instructionsLabel)).toHaveValue(`Rinse the ${tag} lentils`);
  await expect(edit.getByLabel(t.recipeNotesLabel)).toHaveValue(notes);
});

test("deleting the text clears the sheet the next time it opens", async ({ page }) => {
  await page.goto(`${PATH}?tab=recipes`);
  const sheet = await openRowSheet(page, name);
  await expect(sheet.getByText(step)).toBeVisible();
  await sheet.getByRole("button", { name: t.editAriaLabel, exact: true }).click();
  const edit = editDialog(page);
  await edit.getByLabel(t.instructionsLabel).fill("");
  await edit.getByLabel(t.recipeNotesLabel).fill("");
  await edit.getByRole("button", { name: t.save, exact: true }).click();
  await waitForDialogHistory(page);

  // No reload: the sheet read the old text a moment ago.
  await openRowSheet(page, name);
  await expect(sheet.getByRole("button", { name: t.cookModeButton, exact: true })).toHaveCount(0);
  await expect(sheet.getByText(step)).toHaveCount(0);
  await expect(sheet.getByText(notes)).toHaveCount(0);
});

test.describe("when the text can't be read yet", () => {
  // page.route() can't see requests a service worker handles (#766).
  test.use({ serviceWorkers: "block" });

  test("a failed read says so and never opens the edit form; the next tap retries", async ({ page }) => {
    await page.goto(`${PATH}?tab=recipes`);
    const offline = (url: URL) => url.pathname === PATH;
    await page.route(offline, (route) =>
      "next-action" in route.request().headers() ? route.abort() : route.continue(),
    );
    const sheet = await openRowSheet(page, name);
    await expect(sheet.getByText(t.recipeTextFailed)).toBeVisible();
    await expect(page.getByText(en.errors.generic).first()).toBeVisible();

    const editButton = sheet.getByRole("button", { name: t.editAriaLabel, exact: true });
    const refused = page.waitForEvent("requestfailed", (request) => "next-action" in request.headers());
    await editButton.click();
    await refused;
    // Tappable again, on a sheet that is still there: nothing opened.
    await expect(editButton).toBeEnabled();
    await expect(editDialog(page)).toHaveCount(0);

    await page.unroute(offline);
    await sheet.getByRole("button", { name: t.prepRetry, exact: true }).click();
    await expect(sheet.getByText(step)).toBeVisible();
    await editButton.click();
    await expect(editDialog(page).getByLabel(t.instructionsLabel)).toHaveValue(`Chop the onion\n${step}`);
    await expect(editDialog(page).getByLabel(t.recipeNotesLabel)).toHaveValue(notes);
  });

  test("Edit waits for the text, and closing the sheet calls it off", async ({ page }) => {
    await page.goto(`${PATH}?tab=recipes`);
    const actions = await holdServerActions(page, PATH);
    const sheet = await openRowSheet(page, name);
    await expect(sheet.getByText(t.recipeTextLoading)).toBeAttached();
    const editButton = sheet.getByRole("button", { name: t.editAriaLabel, exact: true });
    await editButton.click();
    await expect(editButton).toBeDisabled();
    await expect(editDialog(page)).toHaveCount(0);

    await page.keyboard.press("Escape");
    await waitForDialogHistory(page);
    actions.release();
    // Both reads (the sheet's, then Edit's) are back, and neither opens it.
    await expect.poll(actions.answered).toBe(2);
    const reopened = await openRowSheet(page, name);
    await expect(reopened.getByText(step)).toBeVisible();
    await expect(editDialog(page)).toHaveCount(0);
  });

  test("a recipe with no text reads nothing, so it can't fail to load", async ({ page }) => {
    await page.goto(`${PATH}?tab=recipes`);
    let reads = 0;
    await page.route(
      (url) => url.pathname === PATH,
      (route) => {
        if (!("next-action" in route.request().headers())) return route.continue();
        reads++;
        return route.abort();
      },
    );
    const sheet = await openRowSheet(page, plainName);
    await expect(sheet.getByRole("button", { name: t.copyRecipeText, exact: true })).toBeEnabled();
    await expect(sheet.getByText(t.recipeTextFailed)).toHaveCount(0);
    await expect(page.getByText(en.errors.generic)).toHaveCount(0);
    expect(reads).toBe(0);
  });

  test("Cook tapped while the sheet loads opens from the sheet's own read", async ({ page }) => {
    await page.goto(`${PATH}?tab=recipes`);
    const actions = await holdServerActions(page, PATH);
    const sheet = await openRowSheet(page, name);
    const cookButton = sheet.getByRole("button", { name: t.cookModeButton, exact: true });
    await cookButton.click();
    await expect(cookButton).toBeDisabled();

    actions.release();
    const cook = page.getByRole("dialog", { name: `Cooking ${name}` });
    await expect(cook.getByRole("button", { name: step })).toBeVisible();
    expect(actions.answered()).toBe(1);
  });

  test("Home's Start cooking link shows the row pending until cook mode opens", async ({ page }) => {
    const actions = await holdServerActions(page, PATH);
    await page.goto(`${PATH}?tab=recipes&recipe=${recipeId}&cook=1`);
    const main = page.getByRole("main");
    await expect(main.getByText(t.recipeTextLoading)).toBeAttached({ timeout: 20_000 });
    await expect(main.getByRole("button", { name: new RegExp(`^${name}`) })).toHaveAttribute("aria-busy", "true");

    actions.release();
    const cook = page.getByRole("dialog", { name: `Cooking ${name}` });
    await expect(cook.getByRole("button", { name: step })).toBeVisible();
    await expect(page.getByText(t.recipeTextLoading)).toHaveCount(0);
  });

  test("a fresh duplicate's row is pending until its edit form opens", async ({ page }) => {
    const copyName = `${name} (copy)`;
    try {
      await page.goto(`${PATH}?tab=recipes`);
      const sheet = await openRowSheet(page, name);
      await expect(sheet.getByText(step)).toBeVisible();
      // The duplicate itself goes through; the copy's read is held.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let actions = 0;
      await page.route(
        (url) => url.pathname === PATH,
        async (route) => {
          if ("next-action" in route.request().headers() && ++actions > 1) await gate;
          await route.continue();
        },
      );
      await sheet.getByRole("button", { name: t.duplicateRecipe, exact: true }).click();
      const main = page.getByRole("main");
      await expect(main.getByText(t.recipeTextLoading)).toBeAttached();
      await expect(main.locator("button[aria-busy=true]")).toContainText(copyName);
      await expect(editDialog(page)).toHaveCount(0);

      release();
      await expect(editDialog(page).getByLabel(t.instructionsLabel)).toHaveValue(`Chop the onion\n${step}`);
      await expect(editDialog(page).getByLabel(t.recipeNotesLabel)).toHaveValue(notes);
    } finally {
      await withDb((client) =>
        client.query(`DELETE FROM "Recipe" WHERE name = $1 AND "householdId" = $2`, [copyName, E2E_HOUSEHOLD.id]),
      );
    }
  });
});
