import { expect, test } from "@playwright/test";
import { withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { E2E_WORKER } from "./seed-data";
import { dismissCookieNotice, expectHydrated, expectNoHorizontalOverflow } from "./ui";

// UX-91: a planned week has a labelled, bottom-anchored "Add N missing to
// shopping list" button (not just the ⋯ menu), hidden on an empty week; the
// toast after adding names the count and links to the list. The spec seeds a
// recipe with two ingredients no pantry item matches, plans it in a far-future
// week of its own (per project, since the add test changes the list), and
// removes everything it made.
const EMPTY_WEEK = "2031-03-03";
const plannedWeek = (project: string) => (project === "mobile" ? "2031-03-17" : "2031-03-10");

const tag = `${E2E_WORKER}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const sheets = `Lasagne sheets ${tag}`;
const ricotta = `Ricotta ${tag}`;
// GAP-62: the ingredient's note should reach the list row.
const ricottaNote = `well drained ${tag}`;
// GAP-58: a custom meal's typed ingredient, in weeks of its own.
// The typed line goes through the smart-add parser, which reads a trailing
// "x<number>" as a quantity ("rice x3"), so a random tag ending in x7 would
// be split off the name and the row would never match (MAINT-87). Keep the
// letter x out of this one.
const tortillas = `Tortillas${tag.replace(/x/g, "k")}`;
const customWeek = (project: string) => (project === "mobile" ? "2031-04-14" : "2031-04-07");

test.beforeEach(async ({ context, baseURL }, testInfo) => {
  await dismissCookieNotice(context, baseURL!);
  const week = plannedWeek(testInfo.project.name);
  await withDb(async (client) => {
    const recipe = `e2e-recipe-${tag}`;
    await client.query(`INSERT INTO "Recipe" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      recipe,
      E2E_HOUSEHOLD.id,
      `Lasagne ${tag}`,
    ]);
    await client.query(
      `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit, note)
       VALUES ($1, $3, $4, 12, 'pcs', NULL), ($2, $3, $5, 2, 'pcs', $6)`,
      [`${recipe}-a`, `${recipe}-b`, recipe, sheets, ricotta, ricottaNote],
    );
    // The app creates a week's MealPlan itself the first time it needs one, and
    // that row has its own id, so a plain insert collides on
    // (householdId, weekStartDate) whenever a row for the week already exists
    // (the flaky mobile failure, MAINT-35). Upsert and hang the entry off
    // whichever row is there. The no-op DO UPDATE is what makes RETURNING
    // give back the existing row's id.
    const plan = await client.query<{ id: string }>(
      `INSERT INTO "MealPlan" (id, "householdId", "weekStartDate") VALUES ($1, $2, $3)
       ON CONFLICT ("householdId", "weekStartDate") DO UPDATE SET "weekStartDate" = EXCLUDED."weekStartDate"
       RETURNING id`,
      [`e2e-plan-${tag}-${week}`, E2E_HOUSEHOLD.id, week],
    );
    await client.query(
      `INSERT INTO "MealPlanEntry" (id, "mealPlanId", date, "mealType", "recipeId", portions)
       VALUES ($1, $2, $3, 'DINNER', $4, 4)`,
      [`e2e-entry-${tag}-${week}`, plan.rows[0].id, week, recipe],
    );
  });
});

test.afterEach(async () => {
  await withDb(async (client) => {
    // By week, not by our id prefix: a plan the app created for these
    // far-future weeks has a different id and would otherwise outlive the test.
    await client.query(`DELETE FROM "MealPlan" WHERE "householdId" = $1 AND "weekStartDate" = ANY($2::date[])`, [
      E2E_HOUSEHOLD.id,
      [EMPTY_WEEK, plannedWeek("mobile"), plannedWeek("desktop"), customWeek("mobile"), customWeek("desktop")],
    ]);
    await client.query(`DELETE FROM "Recipe" WHERE "householdId" = $1 AND id = $2`, [
      E2E_HOUSEHOLD.id,
      `e2e-recipe-${tag}`,
    ]);
    await client.query(
      `DELETE FROM "ShoppingListItem" WHERE name IN ($1, $2, $4)
         AND "shoppingListId" IN (SELECT id FROM "ShoppingList" WHERE "householdId" = $3)`,
      [sheets, ricotta, E2E_HOUSEHOLD.id, tortillas],
    );
  });
});

test("an empty week has no Add missing button", async ({ page }) => {
  await page.goto(`/dashboard/meal-planning?week=${EMPTY_WEEK}`);
  // The week streams in behind the planner's loading.tsx skeleton, and on a
  // loaded runner that outlasted toBeVisible's default 5 s (MAINT-94), as it
  // did for the custom-meal test below before MAINT-86. expectHydrated gives
  // it the same 20 s and only passes once React owns the button, so the
  // count check that follows also sees the planner after hydration.
  const first = page.getByRole("button", { name: "Add first dinner" });
  await expectHydrated(first);
  await expect(first).toBeVisible();
  await expect(page.getByRole("button", { name: /^Add \d+ missing to shopping list$/ })).toHaveCount(0);
});

test("a planned week's primary button adds the missing items and the toast opens the list", async ({
  page,
}, testInfo) => {
  await page.goto(`/dashboard/meal-planning?week=${plannedWeek(testInfo.project.name)}`);

  const button = page.getByRole("button", { name: "Add 2 missing to shopping list" });
  await expect(button).toBeVisible();
  if (testInfo.project.name === "mobile") {
    // M2: floating in the bottom half, above the bottom bar, a 48 px target.
    const box = await button.boundingBox();
    const viewport = page.viewportSize()!;
    expect(box!.y).toBeGreaterThan(viewport.height / 2);
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await expectNoHorizontalOverflow(page);
  }

  await button.click();
  const dialog = page.getByRole("dialog", { name: "Add missing ingredients" });
  await expect(dialog.getByText(sheets)).toBeVisible();
  await expect(dialog.getByText(ricotta)).toBeVisible();
  await dialog.getByRole("button", { name: "Add to list", exact: true }).click();

  await expect(page.getByText(/^Added 2 items to ".+"$/)).toBeVisible();
  await page.getByRole("button", { name: "Open list", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/shopping-list\/[^/]+$/);
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${sheets}`) })).toBeVisible();
  // GAP-62: the ingredient's note shows under its row; the one without stays bare.
  await expect(page.getByText(ricottaNote)).toBeVisible();
  await expect(page.getByText(ricottaNote)).toHaveCount(1);
});

// GAP-58: a custom meal's ingredient lines reach the bridge preview and the list.
test("a custom meal's ingredients appear in the bridge preview and land on the list", async ({ page }, testInfo) => {
  await page.goto(`/dashboard/meal-planning?week=${customWeek(testInfo.project.name)}`);
  const first = page.getByRole("button", { name: "Add first dinner" });
  await expectHydrated(first);
  await first.click();
  const sheet = page.getByRole("dialog", { name: /^Add \w+ · \w+ \d+$/ });
  await sheet.getByRole("combobox", { name: "Recipe" }).click();
  await page.getByRole("option", { name: "Custom meal…" }).click();
  await sheet.getByRole("textbox", { name: "Meal name" }).fill(`Taco night ${tag}`);
  await sheet.getByRole("textbox", { name: "Ingredients (optional)" }).fill(`2 ${tortillas}\n\n`);
  await sheet.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByText(`Taco night ${tag}`)).toBeVisible();

  await page.getByRole("button", { name: "Add 1 missing to shopping list" }).click();
  const dialog = page.getByRole("dialog", { name: "Add missing ingredients" });
  await expect(dialog.getByText("From custom meals")).toBeVisible();
  await expect(dialog.getByText(tortillas)).toBeVisible();
  await dialog.getByRole("button", { name: "Add to list", exact: true }).click();

  await expect(page.getByText(/^Added 1 item to ".+"$/)).toBeVisible();
  await page.getByRole("button", { name: "Open list", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/shopping-list\/[^/]+$/);
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${tortillas}`) })).toBeVisible();
});

// Kitchen loop: the review dialog's amounts are editable, and a second add
// raises a row already pending on the list to the amount asked for instead
// of skipping it (or adding a duplicate).
test("an edited amount lands on the list, and a second add raises the pending row", async ({ page }, testInfo) => {
  const planner = `/dashboard/meal-planning?week=${plannedWeek(testInfo.project.name)}`;
  await page.goto(planner);
  const button = page.getByRole("button", { name: "Add 2 missing to shopping list" });
  await expectHydrated(button);
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Add missing ingredients" });
  const sheetsAmount = dialog.getByRole("textbox", { name: `Amount of ${sheets}` });
  await expect(sheetsAmount).toHaveValue("12");
  await sheetsAmount.fill("15");
  await dialog.getByRole("button", { name: "Add to list", exact: true }).click();
  await expect(page.getByText(/^Added 2 items to ".+"$/)).toBeVisible();
  await page.getByRole("button", { name: "Open list", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/shopping-list\/[^/]+$/);
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${sheets} × 15 pcs\\b`) })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${ricotta} × 2 pcs\\b`) })).toBeVisible();

  await page.goto(planner);
  const again = page.getByRole("button", { name: "Add 2 missing to shopping list" });
  await expectHydrated(again);
  await again.click();
  // 12 sheets are already covered by the 15 on the list; 5 ricotta is more
  // than the 2 there, so that row is raised, not duplicated.
  await dialog.getByRole("textbox", { name: `Amount of ${ricotta}` }).fill("5");
  await dialog.getByRole("button", { name: "Add to list", exact: true }).click();
  await expect(page.getByText(/^Topped up 1 item on ".+"$/)).toBeVisible();
  await page.getByRole("button", { name: "Open list", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${ricotta} × 5 pcs\\b`) })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${ricotta}\\b`) })).toHaveCount(1);
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${sheets} × 15 pcs\\b`) })).toBeVisible();
});
