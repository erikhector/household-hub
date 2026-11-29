import { expect, test } from "@playwright/test";
import { uniqueId, uniqueTag, withDb } from "./db";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { STORAGE_STATE, STORAGE_STATE_SV, E2E_HOUSEHOLD } from "./seed";
import { dismissCookieNotice, expectHydrated, expectNoHorizontalOverflow, expectRouterPatched } from "./ui";

// GAP-95: a weekday theme set under Household > Settings makes "Fill empty
// days" draw a recipe with that tag for the day first, and the preview row
// says which theme it followed. Phone viewport only: the checks are the
// settings rows and the preview row's room at 412 px. Each locale plans in its
// own empty week in 2196 (not a past week, since Fill only proposes days that
// haven't passed; clear of far-weeks.ts' 2036-2099 bands and of the 2197-2199
// weeks the other Fill specs use, so the cleanup by week can't wipe another
// spec's plan). The worker's household may hold other vegetarian recipes, so
// the check is that Monday's pick is one of them, and the spec adds one so
// there always is. The themes are reset afterwards so the worker's other
// specs see none.
for (const [locale, storageState, dict, week] of [
  ["en", STORAGE_STATE, en, "2196-03-07"],
  ["sv", STORAGE_STATE_SV, sv, "2196-03-14"],
] as const) {
  test.describe(`weekday themes (${locale})`, () => {
    test.use({ storageState });

    const recipeId = uniqueId(`e2e-gap95-${locale}`);
    const recipeName = `Garden lentil stew ${uniqueTag()}`;

    async function cleanUp() {
      await withDb(async (client) => {
        await client.query(`UPDATE "Household" SET "weekdayTags" = '{}' WHERE id = $1`, [E2E_HOUSEHOLD.id]);
        await client.query(`DELETE FROM "MealPlan" WHERE "householdId" = $1 AND "weekStartDate" = $2`, [
          E2E_HOUSEHOLD.id,
          week,
        ]);
        await client.query(`DELETE FROM "Recipe" WHERE id = $1 AND "householdId" = $2`, [recipeId, E2E_HOUSEHOLD.id]);
      });
    }

    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      await cleanUp();
      await withDb((client) =>
        client.query(
          `INSERT INTO "Recipe" (id, "householdId", name, instructions, tags) VALUES ($1, $2, $3, 'Simmer', $4::text[])`,
          [recipeId, E2E_HOUSEHOLD.id, recipeName, ["vegetarian"]],
        ),
      );
    });

    test.afterEach(cleanUp);

    test("Monday set to Vegetarian gets a vegetarian dinner with its theme label", async ({ page }) => {
      const themes = dict.household.weekdayThemes;
      const mp = dict.mealPlanning;
      const vegetarian = mp.recipeTags.vegetarian;
      const mondayGroup = themes.groupLabel.replace("{day}", themes.monday);

      // Household > Settings: open Monday's row and pick Vegetarian.
      await page.goto("/dashboard/household?tab=settings");
      const monday = page.getByText(themes.monday, { exact: true });
      await expectHydrated(monday);
      await monday.click();
      const chip = page.getByRole("group", { name: mondayGroup }).getByRole("button", { name: vegetarian, exact: true });
      await expect(chip).toHaveAttribute("aria-pressed", "false");
      await chip.click();
      await expect(page.getByText(themes.savedToast)).toBeVisible();
      await expect(chip).toHaveAttribute("aria-pressed", "true");
      await expectNoHorizontalOverflow(page);
      // It saved: after a reload Monday's row, closed again, names the theme,
      // and opening it shows the chip pressed.
      await page.reload();
      const reloadedMonday = page.getByText(themes.monday, { exact: true });
      await expect(reloadedMonday.locator("xpath=..")).toContainText(vegetarian);
      await expectHydrated(reloadedMonday);
      await reloadedMonday.click();
      await expect(
        page.getByRole("group", { name: mondayGroup }).getByRole("button", { name: vegetarian, exact: true }),
      ).toHaveAttribute("aria-pressed", "true");

      const vegetarianNames = await withDb(async (client) => {
        const { rows } = await client.query<{ name: string }>(
          `SELECT name FROM "Recipe" WHERE "householdId" = $1 AND tags && ARRAY['vegetarian', 'vegan']::text[]`,
          [E2E_HOUSEHOLD.id],
        );
        return rows.map((r) => r.name);
      });

      // Fill empty days on an empty week: Monday's row is a vegetarian recipe
      // with the theme label.
      await page.goto(`/dashboard/meal-planning?week=${week}`);
      const more = page.getByRole("button", { name: mp.morePlannerActions });
      await expectHydrated(more);
      await expectRouterPatched(page);
      await more.click();
      await page.getByRole("menuitem", { name: mp.fillEmptyDays }).click();

      const dialog = page.getByRole("dialog", { name: mp.fillEmptyDays });
      const mondayRow = dialog.getByRole("listitem").first();
      await expect(mondayRow).toContainText(mp.weekdayMon);
      await expect(mondayRow.getByText(mp.fillEmptyDaysTheme.replace("{tag}", vegetarian), { exact: true })).toBeVisible();
      const picked = await mondayRow.textContent();
      expect(vegetarianNames.some((name) => picked?.includes(name))).toBe(true);
      await expectNoHorizontalOverflow(page);
    });
  });
}
