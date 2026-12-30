import { expect, test, type Locator, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format } from "@/lib/i18n/format";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  dropServerActions,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  LOCALES,
  openRowSheet,
} from "./ui";

// UX-237 (DESIGN.md M1, M3, M9): the recipe form's request errors and their
// "Try again" fit the narrowest phone, at normal text and at 200%, and a
// recipe row's star keeps its distance from the row's button. What the
// requests themselves do is in ux-237.spec.ts.
test.use({ serviceWorkers: "block", viewport: { width: 320, height: 839 } });

let recipeId = "";
let recipeName = "";

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  recipeId = uniqueId("e2e-ux237-fit");
  recipeName = unique("Stew");
  await withDb(async (client) => {
    await client.query(`INSERT INTO "Recipe" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      recipeId,
      E2E_HOUSEHOLD.id,
      recipeName,
    ]);
    await client.query(
      `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit) VALUES ($1, $2, 'Parsnip', 1, 'pcs')`,
      [`${recipeId}-a`, recipeId],
    );
  });
});

test.afterEach(async () => {
  await withDb((client) =>
    client.query(`DELETE FROM "Recipe" WHERE id = $1 AND "householdId" = $2`, [recipeId, E2E_HOUSEHOLD.id]),
  );
});

/** Nothing in the dialog reaches past its sides, or spills out of its box. */
async function expectFits(dialog: Locator, alert: Locator) {
  await expect
    .poll(() =>
      dialog.evaluate((el) => {
        const body = el.matches("[data-slot=dialog-body]") ? el : el.querySelector("[data-slot=dialog-body]")!;
        return body.scrollWidth - body.clientWidth;
      }),
    )
    .toBe(0);
  for (const target of [alert, ...(await dialog.locator("[data-slot=button]:visible").all())]) {
    expect(await target.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
}

async function expectFitsAtBothSizes(page: Page, dialog: Locator, message: string, targets: Locator) {
  const alert = dialog.getByRole("alert").filter({ hasText: message });
  await expect(alert).toBeVisible();
  await expectFits(dialog, alert);
  await expectTargetsApart(targets);
  await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
  await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
  await expectFits(dialog, alert);
  // Large text makes the sheet scroll, and what's above the sticky footer
  // passes under it by design: measure where the two sit side by side.
  await dialog.evaluate((el) => {
    const body = el.matches("[data-slot=dialog-body]") ? el : el.querySelector("[data-slot=dialog-body]")!;
    body.scrollTop = body.scrollHeight;
  });
  await expectTargetsApart(targets);
  if (process.env.E2E_SCREENSHOT_DIR) {
    await alert.scrollIntoViewIfNeeded();
    const { project, line } = test.info();
    await page.screenshot({ path: `${process.env.E2E_SCREENSHOT_DIR}/${project.name}-ux-237-fit-${line}-${message.slice(0, 5)}.png` });
  }
}

for (const locale of LOCALES) {
  const t = (locale === "sv" ? sv : en).mealPlanning;

  test.describe(locale, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });

    test("a recipe row's star sits clear of the button that opens the recipe", async ({ page }) => {
      await page.goto("/dashboard/meal-planning?tab=recipes");
      const star = page.getByRole("main").getByRole("button", { name: format(t.favoriteAriaLabel, { name: recipeName }), exact: true });
      await expectHydrated(star);
      const row = star.locator("..");
      // The star and the opener, or there'd be nothing to measure.
      await expect(row.getByRole("button")).toHaveCount(2);
      // The whole list, so the rows above and below count too.
      await expectTargetsApart(row.locator(".."));
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
      await expectTargetsApart(row.locator(".."));
      await expectNoHorizontalOverflow(page);
    });

    test("a dropped import's error fits under the import buttons", async ({ page }) => {
      await page.goto("/dashboard/meal-planning?tab=recipes");
      const open = page.getByRole("button", { name: t.newRecipe, exact: true });
      await expectHydrated(open);
      await expectRouterPatched(page);
      await open.click();
      const dialog = page.getByRole("dialog", { name: t.newRecipeDialogTitle });
      await dialog.getByLabel(t.importUrlLabel).fill("https://example.com/stew");
      await dropServerActions(page);
      await dialog.getByRole("button", { name: t.importButton, exact: true }).click();
      const importForm = dialog.locator("form").filter({ has: page.locator("#recipe-import-url") });
      await expectFitsAtBothSizes(page, dialog, t.prepConnectionError, importForm);
    });

    test("a dropped ingredient review's error and Try again fit", async ({ page }) => {
      await page.goto("/dashboard/meal-planning?tab=recipes");
      const sheet = await openRowSheet(page, recipeName);
      // The recipe is read first, then its matches.
      await dropServerActions(page, "request", 1);
      await sheet.getByRole("button", { name: t.reviewMatchesAriaLabel, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: t.ingredientReview.title });
      await expect(dialog.getByRole("button", { name: t.prepRetry, exact: true })).toBeVisible();
      // The form, not the dialog: the sheet's own handle and Close aren't this change's.
      const form = dialog.locator("form").filter({ has: page.getByRole("button", { name: t.prepRetry, exact: true }) });
      await expectFitsAtBothSizes(page, dialog, t.prepConnectionError, form);
    });
  });
}
