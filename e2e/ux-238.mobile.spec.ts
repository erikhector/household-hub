import { expect, test, type Locator, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { dismissCookieNotice, expectHydrated, expectRouterPatched, expectTargetsApart, gotoRevealed, LOCALES, openRowSheet } from "./ui";

// UX-238 (DESIGN.md M1, M9): two recipe layouts that broke on phones. The
// import buttons shrank below their Swedish labels instead of wrapping, and
// Cook mode's bottom bar stopped short of the screen's edge, so the steps
// scrolled past in a strip under it. Both dialogs also have to hold at 200%
// text, where their one-line rows ran off the screen or squeezed a field to
// nothing.
const WIDTHS = [320, 360, 412];
const HEIGHT = 839;
const RECIPES_URL = "/dashboard/meal-planning?tab=recipes";

const LARGE_TEXT_WIDTHS = [320, 412];

type MealDict = (typeof en | typeof sv)["mealPlanning"];

async function openNewRecipe(page: Page, dict: MealDict) {
  await gotoRevealed(page, RECIPES_URL);
  const open = page.getByRole("button", { name: dict.newRecipe, exact: true });
  await expectHydrated(open);
  await expectRouterPatched(page);
  await open.click();
  const dialog = page.getByRole("dialog", { name: dict.newRecipe, exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openCookMode(page: Page, name: string, dict: MealDict) {
  await gotoRevealed(page, RECIPES_URL);
  const search = page.getByRole("main").getByRole("searchbox");
  await expectHydrated(search);
  await search.fill(name);
  await (await openRowSheet(page, name)).getByRole("button", { name: dict.cookModeButton, exact: true }).click();
  const cook = page.getByRole("dialog", { name: dict.cookModeTitle.replace("{name}", name) });
  await expect(cook).toBeVisible();
  return cook;
}

async function seedRecipe(steps: string[], ingredients: number) {
  const id = uniqueId("e2e-ux238");
  const name = `Long stew ${uniqueTag()}`;
  await withDb(async (client) => {
    await client.query(`INSERT INTO "Recipe" (id, "householdId", name, instructions) VALUES ($1, $2, $3, $4)`, [
      id,
      E2E_HOUSEHOLD.id,
      name,
      steps.join("\n"),
    ]);
    for (let i = 0; i < ingredients; i++) {
      await client.query(
        `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit) VALUES ($1, $2, $3, 1, 'dl')`,
        [`${id}-${i}`, id, `Ingredient ${i + 1}`],
      );
    }
  });
  return { id, name };
}

const deleteRecipe = (id: string) =>
  withDb((client) =>
    client.query(`DELETE FROM "Recipe" WHERE id = $1 AND "householdId" = $2`, [id, E2E_HOUSEHOLD.id]),
  );

/** Text zoom to 200% (M9), with the app's `large-text:` styles applied. */
async function doubleText(page: Page) {
  await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
  await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
}

/** How far the dialog's scroller can be dragged sideways, in px. */
const sidewaysScroll = (dialog: Locator) =>
  dialog.evaluate((el) => {
    const body = el.matches("[data-slot=dialog-body]") ? el : el.querySelector("[data-slot=dialog-body]")!;
    return body.scrollWidth - body.clientWidth;
  });

/** Buttons that reach past the screen, or whose label spills out of them. */
const cutOffButtons = (dialog: Locator) =>
  dialog.evaluate((el) =>
    [...el.querySelectorAll<HTMLElement>("[data-slot=button]")]
      .filter((button) => {
        const box = button.getBoundingClientRect();
        if (box.width === 0) return false;
        return (
          box.left < -0.5 ||
          box.right > window.innerWidth + 0.5 ||
          button.scrollWidth > button.clientWidth + 1 ||
          button.scrollHeight > button.clientHeight + 1
        );
      })
      .map((button) => (button.textContent || button.getAttribute("aria-label") || "").trim()),
  );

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
      const dialog = await openNewRecipe(page, dict);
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
      await doubleText(page);
      await expectLabelsFit("at 200% text");
    });

    test("the recipe form fits a phone at 200% text", async ({ page }, testInfo) => {
      await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
      const dialog = await openNewRecipe(page, dict);
      const unit = dialog.getByRole("combobox", { name: dict.ingredientUnitLabel, exact: true }).first();
      const quantity = dialog.getByRole("textbox", { name: dict.ingredientQuantityLabel, exact: true }).first();
      // At normal text the unit still shares the quantity's line.
      await expect
        .poll(async () => Math.abs((await unit.boundingBox())!.y - (await quantity.boundingBox())!.y))
        .toBeLessThan(10);

      // Everything the form can show at once, so no row goes unmeasured.
      for (const name of [dict.pasteRecipe, dict.pasteIngredients, dict.addComponent, dict.addNutritionInfo]) {
        await dialog.getByRole("button", { name, exact: true }).click();
      }

      // M3: at normal text, a slip between a sub-recipe's controls must not
      // reach Remove.
      const subRecipe = dialog.locator("div").filter({
        has: page.locator("[data-slot=select-trigger]"),
        hasNot: page.locator("label"),
      }).last();
      await expect(subRecipe.getByRole("button", { name: dict.removeComponentAriaLabel, exact: true })).toBeVisible();
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await expectTargetsApart(subRecipe);
      }
      await doubleText(page);

      const fields = {
        unit,
        "import address": dialog.getByRole("textbox", { name: dict.importUrlLabel, exact: true }),
        name: dialog.getByRole("textbox", { name: dict.recipeNameLabel, exact: true }),
        "sub-recipe": dialog
          .getByRole("combobox")
          .and(dialog.locator("[data-slot=select-trigger]"))
          .first(),
      };
      for (const width of LARGE_TEXT_WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await expect.poll(() => sidewaysScroll(dialog), { message: `at ${width} px` }).toBe(0);
        await expect.poll(() => cutOffButtons(dialog), { message: `at ${width} px` }).toEqual([]);
        for (const [what, field] of Object.entries(fields)) {
          await expect
            .poll(async () => (await field.boundingBox())!.width, { message: `${what} field at ${width} px` })
            .toBeGreaterThanOrEqual(100);
          if (process.env.E2E_SCREENSHOT_DIR) {
            await field.scrollIntoViewIfNeeded();
            await page.screenshot({
              path: `${process.env.E2E_SCREENSHOT_DIR}/${testInfo.project.name}-${locale}-recipe-form-${what.replace(" ", "-")}-${width}.png`,
            });
          }
        }
      }
    });

    test("no step or ingredient shows below Cook mode's bottom bar", async ({ page }, testInfo) => {
      const steps = Array.from({ length: 14 }, (_, i) => `Stir the pot and taste it, round ${i + 1}`);
      const recipe = await seedRecipe(steps, 20);
      try {
        await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
        const cook = await openCookMode(page, recipe.name, dict);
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
        await deleteRecipe(recipe.id);
      }
    });

    test("Cook mode's step timer stays on screen at 200% text", async ({ page }, testInfo) => {
      const recipe = await seedRecipe(["Simmer 15 minutes", "Serve"], 1);
      try {
        await page.clock.install();
        await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
        const cook = await openCookMode(page, recipe.name, dict);
        await doubleText(page);

        const expectFits = async (control: Locator, what: string) => {
          for (const width of LARGE_TEXT_WIDTHS) {
            await page.setViewportSize({ width, height: HEIGHT });
            await control.scrollIntoViewIfNeeded();
            await expect.poll(() => sidewaysScroll(cook), { message: `${what} at ${width} px` }).toBe(0);
            await expect.poll(() => cutOffButtons(cook), { message: `${what} at ${width} px` }).toEqual([]);
            if (process.env.E2E_SCREENSHOT_DIR) {
              await page.screenshot({
                path: `${process.env.E2E_SCREENSHOT_DIR}/${testInfo.project.name}-${locale}-cook-timer-${what}-${width}.png`,
              });
            }
          }
        };

        const start = cook.getByRole("button", {
          name: dict.cookTimerStart.replace("{duration}", "15 min"),
          exact: true,
        });
        await expectFits(start, "start");
        // Room for a word a line, not two letters.
        await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
        const step = cook.getByText("Simmer 15 minutes");
        await expect.poll(async () => (await step.boundingBox())!.width).toBeGreaterThanOrEqual(140);
        await start.click();
        const stop = cook.getByRole("button", { name: dict.cookTimerStop, exact: true });
        await expectFits(stop, "stop");
        await page.clock.fastForward("16:00");
        const alert = cook.getByRole("alert");
        await expectFits(alert, "finished");
        // The message keeps a readable width beside its icon and button.
        const message = alert.getByText(dict.cookTimerDone.replace("{step}", "1"), { exact: true });
        await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT });
        await expect.poll(async () => (await message.boundingBox())!.width).toBeGreaterThanOrEqual(100);
      } finally {
        await deleteRecipe(recipe.id);
      }
    });
  });
}
