import { expect, test } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { dismissCookieNotice, expectHydrated, expectRouterPatched, gotoRevealed, LOCALES, openRowSheet } from "./ui";

// UX-238 (DESIGN.md M1, M9): two recipe layouts that broke on phones. The
// import buttons shrank below their Swedish labels instead of wrapping, and
// Cook mode's bottom bar stopped short of the screen's edge, so the steps
// scrolled past in a strip under it.
const WIDTHS = [320, 360, 412];
const HEIGHT = 839;
const RECIPES_URL = "/dashboard/meal-planning?tab=recipes";

for (const locale of LOCALES) {
  const dict = (locale === "sv" ? sv : en).mealPlanning;

  test.describe(`recipes on a phone (${locale})`, () => {
    // Signed in, the language comes from the account (see smoke.spec.ts).
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });

    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
    });

    test("the import buttons are as wide as their labels", async ({ page }, testInfo) => {
      await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
      await gotoRevealed(page, RECIPES_URL);
      const open = page.getByRole("button", { name: dict.newRecipe, exact: true });
      await expectHydrated(open);
      await expectRouterPatched(page);
      await open.click();
      const dialog = page.getByRole("dialog", { name: dict.newRecipe, exact: true });
      const buttons = [dict.importPhotoButton, dict.pasteRecipe].map((name) =>
        dialog.getByRole("button", { name, exact: true }),
      );

      const expectLabelsFit = async (when: string) => {
        for (const button of buttons) {
          await expect(button).toBeVisible();
          const m = await button.evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const label = range.getBoundingClientRect();
            const box = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return {
              overflow: el.scrollWidth - el.clientWidth,
              // Centred text spills into both paddings before it counts as
              // overflow, so scrollWidth alone misses it.
              left: label.left - box.left - parseFloat(style.paddingLeft),
              right: box.right - parseFloat(style.paddingRight) - label.right,
              height: box.height,
            };
          });
          expect(m.overflow, `label wider than its button ${when}`).toBeLessThanOrEqual(0);
          expect(Math.min(m.left, m.right), `label spills into the padding ${when}`).toBeGreaterThanOrEqual(-1.5);
          expect(m.height, `44 px target ${when}`).toBeGreaterThanOrEqual(44);
        }
      };

      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await expectLabelsFit(`at ${width} px`);
        if (process.env.E2E_SCREENSHOT_DIR) {
          await page.screenshot({
            path: `${process.env.E2E_SCREENSHOT_DIR}/${testInfo.project.name}-${locale}-recipe-import-${width}.png`,
          });
        }
      }
      // M9: text zoom to 200% works without clipping.
      await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await expectLabelsFit("at 200% text");
    });

    test("no step or ingredient shows below Cook mode's bottom bar", async ({ page }, testInfo) => {
      const recipeId = uniqueId("e2e-ux238");
      const name = `Long stew ${uniqueTag()}`;
      await withDb(async (client) => {
        await client.query(`INSERT INTO "Recipe" (id, "householdId", name, instructions) VALUES ($1, $2, $3, $4)`, [
          recipeId,
          E2E_HOUSEHOLD.id,
          name,
          Array.from({ length: 14 }, (_, i) => `Stir the pot and taste it, round ${i + 1}`).join("\n"),
        ]);
        for (let i = 0; i < 20; i++) {
          await client.query(
            `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit) VALUES ($1, $2, $3, 1, 'dl')`,
            [`${recipeId}-${i}`, recipeId, `Ingredient ${i + 1}`],
          );
        }
      });
      try {
        await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
        await gotoRevealed(page, RECIPES_URL);
        const search = page.getByRole("main").getByRole("searchbox");
        await expectHydrated(search);
        await search.fill(name);
        await (await openRowSheet(page, name)).getByRole("button", { name: dict.cookModeButton, exact: true }).click();
        const cook = page.getByRole("dialog", { name: dict.cookModeTitle.replace("{name}", name) });
        const close = cook.getByRole("button", { name: dict.cookModeClose, exact: true });
        await expect(close).toBeVisible();
        await expect(cook.getByRole("listitem")).toHaveCount(34);

        // Turned sideways the phone is past `sm`, where the dialog keeps a
        // margin under the bar.
        const sizes = [...WIDTHS.map((width) => ({ width, height: HEIGHT })), { width: 667, height: 375 }];
        for (const { width, height } of sizes) {
          await page.setViewportSize({ width, height });
          for (const [at, fraction] of [["top", 0], ["middle", 0.5], ["end", 1]] as const) {
            const where = `at ${width} px, ${at}`;
            // The dialog's opening slide and the scroll both have to settle.
            await expect
              .poll(
                () =>
                  close.evaluate((button, fraction) => {
                    const scroller = button.closest<HTMLElement>("[data-slot=dialog-body]")!;
                    scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) * fraction;
                    const bar = button.parentElement!.getBoundingClientRect();
                    const visibleTo = Math.min(scroller.getBoundingClientRect().bottom, window.innerHeight);
                    const items = [...scroller.querySelectorAll("li")].map((li) => li.getBoundingClientRect());
                    return {
                      below: items.filter((li) => li.top < visibleTo && Math.min(li.bottom, visibleTo) > bar.bottom + 0.5)
                        .length,
                      // More of the recipe waits under the bar, except at the end.
                      covered: items.some((li) => li.bottom > bar.top + 0.5),
                      atEdge: window.innerHeight - bar.bottom < 1,
                      sideways: scroller.scrollWidth - scroller.clientWidth,
                    };
                  }, fraction),
                { message: where, timeout: 20_000 },
              )
              .toEqual({ below: 0, covered: at !== "end", atEdge: width < 640, sideways: 0 });
            if (process.env.E2E_SCREENSHOT_DIR) {
              await page.screenshot({
                path: `${process.env.E2E_SCREENSHOT_DIR}/${testInfo.project.name}-${locale}-cook-mode-${width}-${at}.png`,
              });
            }
          }
        }
      } finally {
        await withDb((client) =>
          client.query(`DELETE FROM "Recipe" WHERE id = $1 AND "householdId" = $2`, [recipeId, E2E_HOUSEHOLD.id]),
        );
      }
    });
  });
}
