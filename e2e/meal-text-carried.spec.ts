import { expect, test, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { unique, uniqueId, withDb } from "./db";
import { farDay } from "./far-weeks";
import { E2E_HOUSEHOLD } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  gotoRevealed,
  openRowSheet,
  waitForDialogHistory,
  waitForSheetSettled,
} from "./ui";

// GAP-99: what someone typed on a custom meal (its ingredient lines and its
// note) stays with it through the picks tray and a week template, and counts
// toward the shopping list from the tray, on a day and in a planned template
// alike. The meal is written straight to Postgres in this spec's own band of
// far-off weeks (far-weeks.ts), so nothing else is on the page.

const t = en.mealPlanning;
const DAY_MS = 24 * 60 * 60 * 1000;
const key = (date: Date) => date.toISOString().slice(0, 10);

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

const main = (page: Page) => page.getByRole("main");
const tray = (page: Page) => page.getByRole("region", { name: "Picked for this week" });
const dayCard = (page: Page, day: string) =>
  main(page).locator("[data-slot=card]").filter({ has: page.getByText(day, { exact: true }) });

async function openPlanner(page: Page, week: string) {
  await gotoRevealed(page, `/dashboard/meal-planning?week=${week}`);
  await expectHydrated(tray(page).getByRole("button").first());
  await expectRouterPatched(page);
}

test("a custom meal keeps its ingredients and note through the tray and a template", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const mobile = testInfo.project.name !== "desktop";
  const monday = farDay("meal-text-carried", 0);
  const source = key(monday);
  const target = key(new Date(monday.getTime() + 7 * DAY_MS));
  const meal = unique("Tacos");
  const tortillas = unique("Tortillas");
  const salsa = unique("Salsa");
  const ingredients = `2 ${tortillas}\n${salsa}`;
  const note = "Åsa cooks, double it for the lunch boxes";
  const templateName = unique("Taco week");
  const planId = uniqueId("e2e-gap99-plan");

  // The week's "Add N missing" is 2 and its review lists both lines under
  // the heading that says where they come from.
  async function expectBothMissing(heading: string, otherHeading: string) {
    const shop = page.getByRole("button", { name: "Add 2 missing to shopping list" });
    await expect(shop).toBeVisible();
    await expectHydrated(shop);
    await shop.click();
    const review = page.getByRole("dialog", { name: "Add missing ingredients" });
    await expect(review.getByText(heading, { exact: true })).toBeVisible();
    await expect(review.getByText(otherHeading, { exact: true })).toHaveCount(0);
    await expect(review.getByRole("checkbox")).toHaveCount(2);
    await expect(review.getByText(tortillas)).toBeVisible();
    await expect(review.getByText(salsa)).toBeVisible();
    if (mobile) await expectNoHorizontalOverflow(page);
    await page.keyboard.press("Escape");
    await expect(review).toHaveCount(0);
    await waitForDialogHistory(page);
  }

  async function expectFormHasBoth(day: string) {
    await expect(dayCard(page, day).getByText(meal, { exact: true })).toBeVisible();
    await expectHydrated(dayCard(page, day).getByRole("button").first());
    const sheet = await openRowSheet(page, meal);
    await sheet.getByRole("button", { name: t.editMealAriaLabel, exact: true }).click();
    const form = page.getByRole("dialog", { name: t.editMealDialogTitle, exact: true });
    await expect(form.locator("#freeformIngredients")).toHaveValue(ingredients);
    await expect(form.getByRole("textbox", { name: t.mealNoteLabel, exact: true })).toHaveValue(note);
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await waitForDialogHistory(page);
  }

  try {
    await withDb(async (db) => {
      await db.query(`INSERT INTO "MealPlan" (id, "householdId", "weekStartDate") VALUES ($1, $2, $3)`, [
        planId,
        E2E_HOUSEHOLD.id,
        source,
      ]);
      await db.query(
        `INSERT INTO "MealPlanEntry" (id, "mealPlanId", date, "mealType", "freeformName", "freeformIngredients", note, portions)
         VALUES ($1, $2, $3, 'DINNER', $4, $5, $6, 4)`,
        [`${planId}-entry`, planId, source, meal, ingredients, note],
      );
    });

    // Back to picks: with nothing on a day, the tray alone asks for both.
    await openPlanner(page, source);
    const sheet = await openRowSheet(page, meal);
    await sheet.getByRole("button", { name: "Back to picks" }).click();
    const chip = tray(page).getByRole("button", { name: new RegExp(`^${meal}`) });
    await expect(chip).toBeVisible();
    await expect(dayCard(page, "Mon").getByText(meal, { exact: true })).toHaveCount(0);
    await waitForDialogHistory(page);
    await expectBothMissing(t.weekPicks.notOnADayYet, t.fromCustomMeals);

    // Placed on another day, both are still there after a reload.
    await chip.click();
    if (mobile) {
      const place = page.getByRole("dialog", { name: `Place ${meal}` });
      await place.getByRole("button", { name: /^Thu \d+ Dinner free$/ }).click();
    } else {
      await page.getByRole("button", { name: new RegExp(`^Place ${meal} on Thu \\d+$`) }).click();
    }
    await expect(page.getByText(/^Placed as dinner on Thu \d+$/)).toBeVisible();
    await waitForDialogHistory(page);
    await openPlanner(page, source);
    await expectFormHasBoth("Thu");

    // Saved as a template and applied to the empty week after.
    await page.getByRole("button", { name: "More planner actions" }).click();
    await page.getByRole("menuitem", { name: "Save week as template" }).click();
    const save = page.getByRole("dialog", { name: "Save week as template" });
    await save.getByRole("textbox", { name: "Template name" }).fill(templateName);
    await save.getByRole("button", { name: "Save template" }).click();
    await expect(page.getByText(`Saved as template "${templateName}"`)).toBeVisible();
    await waitForDialogHistory(page);

    await openPlanner(page, target);
    await page.getByRole("button", { name: "More planner actions" }).click();
    await page.getByRole("menuitem", { name: "Plan from template" }).click();
    const plan = page.getByRole("dialog", { name: "Plan from template" });
    await waitForSheetSettled(plan);
    await plan.getByRole("button", { name: `Plan this week from template "${templateName}"` }).click();
    await expect(page.getByText("Planned 1 meal from the template")).toBeVisible();
    await waitForDialogHistory(page);
    await openPlanner(page, target);
    await expectFormHasBoth("Thu");
    await expectBothMissing(t.fromCustomMeals, t.weekPicks.notOnADayYet);
  } finally {
    await withDb(async (db) => {
      // Their entries and picks go with the plans.
      await db.query(`DELETE FROM "MealPlan" WHERE "householdId" = $1 AND "weekStartDate" = ANY($2::timestamp[])`, [
        E2E_HOUSEHOLD.id,
        [source, target],
      ]);
      await db.query(`DELETE FROM "MealPlanTemplate" WHERE "householdId" = $1 AND name = $2`, [
        E2E_HOUSEHOLD.id,
        templateName,
      ]);
    });
  }
});
