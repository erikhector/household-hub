import { expect, test, type Locator, type Page } from "@playwright/test";
import { uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { dismissCookieNotice, expectHydrated, expectNoHorizontalOverflow, expectTargetsApart, gotoRevealed, LOCALES } from "./ui";

// UX-219 (DESIGN.md M9, M3): on a tablet with the sidebar open, a shopping
// row that isn't matched to the pantry showed no name at all. Its controls
// ("Match item", the stepper, the price, edit, ⋯, delete) can't shrink and
// shared the name's line from 640 px, so the name was squeezed to 0 px and
// in Swedish "Koppla vara" lay over the checkbox. The row now keeps the
// phone's two lines below `lg`. It also runs on the `tablet` and `landscape`
// projects (playwright.config.ts), where it broke.
const SHORT = "Oat milk";
const LONG = "Gluten-free sourdough bread with sunflower and pumpkin seeds";

const TEXT = {
  en: { more: `More actions for ${SHORT}`, remove: `Remove ${SHORT}`, edit: "Edit", delete: "Delete" },
  sv: { more: `Fler åtgärder för ${SHORT}`, remove: `Ta bort ${SHORT}`, edit: "Redigera", delete: "Ta bort" },
} as const;

function rowOf(page: Page, name: string) {
  return page
    .getByRole("checkbox", { name: new RegExp(`^${name}`) })
    .locator("xpath=ancestor::*[@data-shortcut-row][1]");
}

async function expectWholeName(row: Locator, name: string) {
  const text = row.getByTitle(new RegExp(`^${name}`)).and(row.locator("span"));
  const { scrollWidth, clientWidth } = await text.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
  expect(clientWidth, `"${name}" has room in its row`).toBeGreaterThan(0);
  expect(scrollWidth, `"${name}" is shown whole`).toBeLessThanOrEqual(clientWidth);
}

async function expectClearOfCheckbox(row: Locator) {
  const checkbox = (await row.getByRole("checkbox").boundingBox())!;
  const buttons = await row.getByRole("button").all();
  expect(buttons.length, "the row's controls are there").toBeGreaterThan(2);
  for (const button of buttons) {
    const box = (await button.boundingBox())!;
    const apart =
      box.x >= checkbox.x + checkbox.width ||
      box.x + box.width <= checkbox.x ||
      box.y >= checkbox.y + checkbox.height ||
      box.y + box.height <= checkbox.y;
    expect(apart, `"${(await button.getAttribute("aria-label")) ?? (await button.textContent())}" is clear of the checkbox`).toBe(true);
  }
}

for (const locale of LOCALES) {
  test.describe(`shopping row names (${locale})`, () => {
    // Signed in, the language comes from the account (see smoke.spec.ts).
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
    });

    test("an unmatched item with a price shows its name, clear of its controls", async ({ page }, testInfo) => {
      const t = TEXT[locale];
      const listId = uniqueId("e2e-ux219-list");
      await withDb(async (client) => {
        await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
          listId,
          E2E_HOUSEHOLD.id,
          "Weekly shop",
        ]);
        for (const name of [SHORT, LONG]) {
          await client.query(
            `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, quantity, unit, "estimatedPrice")
             VALUES ($1, $2, $3, 2, 'l', 24.5)`,
            [uniqueId("e2e-ux219-item"), listId, name],
          );
        }
      });
      try {
        await gotoRevealed(page, `/dashboard/shopping-list/${listId}`);
        const { width, height } = page.viewportSize()!;
        // The tablet run also covers the ends of the band: the narrowest
        // width with the sidebar, and the first with name and controls on
        // one line, where touch-sized controls leave the name least room.
        const widths = testInfo.project.name === "tablet" ? [width, 640, 1024] : [width];
        for (const w of widths) {
          await test.step(`${w} px wide`, async () => {
            if (w !== width) await page.setViewportSize({ width: w, height });
            const row = rowOf(page, SHORT);
            await expect(row).toBeVisible();
            await expectWholeName(row, SHORT);
            await expectClearOfCheckbox(row);
            // Below `lg` the name has its own line and a long one wraps;
            // from there it truncates, with the whole of it in its title.
            if (w < 1024) await expectWholeName(rowOf(page, LONG), LONG);
            // M3 is a touch rule; the desktop project, with a mouse, is denser.
            if (testInfo.project.name !== "desktop") await expectTargetsApart(row);
            await expectNoHorizontalOverflow(page);
          });
        }
        // On a touch screen below `lg` the pencil and the trash are in the
        // row's ⋯, so the controls keep to one line under the name.
        if (testInfo.project.name !== "desktop") {
          if (page.viewportSize()!.width !== width) await page.setViewportSize({ width, height });
          const row = rowOf(page, SHORT);
          const more = row.getByRole("button", { name: t.more });
          await expectHydrated(more);
          await expect(row.getByRole("button", { name: t.remove })).toBeHidden();
          const middles = [];
          for (const button of await row.getByRole("button").all()) {
            const box = (await button.boundingBox())!;
            middles.push(box.y + box.height / 2);
          }
          expect(Math.max(...middles) - Math.min(...middles), "the controls are on one line").toBeLessThanOrEqual(2);
          await more.click();
          await expect(page.getByRole("menuitem", { name: t.edit, exact: true })).toBeVisible();
          await expect(page.getByRole("menuitem", { name: t.delete, exact: true })).toBeVisible();
        }
      } finally {
        await withDb((client) =>
          client.query(`DELETE FROM "ShoppingList" WHERE id = $1 AND "householdId" = $2`, [listId, E2E_HOUSEHOLD.id]),
        );
      }
    });
  });
}
