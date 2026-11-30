import { expect, test } from "@playwright/test";
import { uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { dismissCookieNotice, expectHydrated, expectNoHorizontalOverflow, expectRouterPatched } from "./ui";

// GAP-94: "Fill empty days" only proposes recipes that can be a dinner and
// puts the ones that fit the household's required diet first. The household
// requires Vegetarian; a favorite vegetarian porridge is breakfast-only (so
// without the course rule it would lead the proposal), an untagged dish sorts
// ahead of the vegetarian curry by name (so without the diet rule it would
// come first). Each project plans in its own week in 2197: not a past week
// (Fill only proposes days that haven't passed), clear of far-weeks.ts'
// 2036-2099 bands and of the 2198/2199 weeks other Fill specs use, so the
// cleanup by week can't wipe another spec's plan. The household's diet is
// reset afterwards so the worker's other specs see no requirement.
const weekFor = (project: string) => (project === "mobile" ? "2197-03-13" : "2197-03-06");
const tag = uniqueTag();
const recipes = {
  porridge: { id: uniqueId("e2e-gap94-porridge"), name: `Aa porridge ${tag}` },
  meatballs: { id: uniqueId("e2e-gap94-meatballs"), name: `Ab meatballs ${tag}` },
  curry: { id: uniqueId("e2e-gap94-curry"), name: `Zz garden curry ${tag}` },
};

async function cleanUp(week: string) {
  await withDb(async (client) => {
    await client.query(`UPDATE "Household" SET "requiredTags" = '{}' WHERE id = $1`, [E2E_HOUSEHOLD.id]);
    await client.query(`DELETE FROM "MealPlan" WHERE "householdId" = $1 AND "weekStartDate" = $2`, [E2E_HOUSEHOLD.id, week]);
    await client.query(`DELETE FROM "Recipe" WHERE "householdId" = $1 AND id = ANY($2::text[])`, [
      E2E_HOUSEHOLD.id,
      Object.values(recipes).map((r) => r.id),
    ]);
  });
}

test.beforeEach(async ({ context, baseURL }, testInfo) => {
  await dismissCookieNotice(context, baseURL!);
  await cleanUp(weekFor(testInfo.project.name));
  await withDb(async (client) => {
    const insert = `INSERT INTO "Recipe" (id, "householdId", name, "isFavorite", tags, "mealTypes")
                    VALUES ($1, $2, $3, $4, $5::text[], $6::"MealType"[])`;
    await client.query(insert, [recipes.porridge.id, E2E_HOUSEHOLD.id, recipes.porridge.name, true, ["vegetarian"], ["BREAKFAST"]]);
    await client.query(insert, [recipes.meatballs.id, E2E_HOUSEHOLD.id, recipes.meatballs.name, false, [], []]);
    await client.query(insert, [recipes.curry.id, E2E_HOUSEHOLD.id, recipes.curry.name, false, ["vegetarian"], []]);
    await client.query(`UPDATE "Household" SET "requiredTags" = '{vegetarian}' WHERE id = $1`, [E2E_HOUSEHOLD.id]);
  });
});

test.afterEach(async ({}, testInfo) => {
  await cleanUp(weekFor(testInfo.project.name));
});

test("a vegetarian household gets the vegetarian dinner first and never the breakfast-only recipe", async ({ page }, testInfo) => {
  await page.goto(`/dashboard/meal-planning?week=${weekFor(testInfo.project.name)}`);
  const more = page.getByRole("button", { name: "More planner actions" });
  await expectHydrated(more);
  await expectRouterPatched(page);
  await more.click();
  await page.getByRole("menuitem", { name: "Fill empty days" }).click();

  const dialog = page.getByRole("dialog", { name: "Fill empty days" });
  const rows = dialog.getByRole("listitem");
  await expect(rows.first()).toContainText(recipes.curry.name);
  await expect(dialog.getByText(recipes.porridge.name)).toHaveCount(0);
  // Not hidden either: the untagged dish is still offered, after the curry.
  await expect(dialog.getByText(recipes.meatballs.name)).toBeVisible();
  if (testInfo.project.name === "mobile") await expectNoHorizontalOverflow(page);
});
