import { expect, test, type Locator } from "@playwright/test";
import { uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { E2E_WORKER } from "./seed-data";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectTargetsApart,
  expectTouchTargets,
  gotoRevealed,
  holdServerActions,
  LOCALES,
} from "./ui";

// No service worker: holdServerActions below can't hold an action that slips
// past page.route() (MAINT-138).
test.use({ serviceWorkers: "block" });

// GAP-69: "Check stock" walks one location, one item per step. A changed
// amount is saved as a counted value, "Correct, next" on an untouched one
// saves nothing, and the end summary counts both. Each run makes its own
// location so the walk holds only its two items, whatever else the worker's
// household has collected.
const copy = {
  en: { trigger: "Check stock", all: "All locations", next: "Correct, next", skip: "Skip", summary: "2 checked, 1 corrected", done: "Done" },
  sv: { trigger: "Kontrollera lager", all: "Alla platser", next: "Stämmer, nästa", skip: "Hoppa över", summary: "2 kontrollerade, 1 rättade", done: "Klar" },
} as const;

for (const locale of LOCALES) {
  test.describe(`stock check (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    const c = copy[locale];
    const tag = uniqueTag();
    const idPrefix = `e2e-gap69-${locale}-${E2E_WORKER}-`;
    const location = `Check shelf ${tag}`;
    const alpha = `Alpha lentils ${tag}`;
    const beta = `Beta rice ${tag}`;

    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      await withDb(async (client) => {
        await client.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND id LIKE $2`, [E2E_HOUSEHOLD.id, `${idPrefix}%`]);
        for (const [key, name, quantity, unit] of [
          ["alpha", alpha, 4, "pcs"],
          ["beta", beta, 2, "kg"],
        ] as const) {
          await client.query(
            `INSERT INTO "InventoryItem" (id, "householdId", name, category, location, quantity, unit, "updatedAt")
             VALUES ($1, $2, $3, 'Pantry', $4, $5, $6, now())`,
            [`${idPrefix}${key}`, E2E_HOUSEHOLD.id, name, location, quantity, unit],
          );
        }
      });
    });

    test.afterEach(async () => {
      await withDb((client) =>
        client.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND id LIKE $2`, [E2E_HOUSEHOLD.id, `${idPrefix}%`]),
      );
    });

    async function openCheck(page: import("@playwright/test").Page) {
      await gotoRevealed(page, "/dashboard/inventory");
      const main = page.getByRole("main");
      const isMobile = test.info().project.name === "mobile";
      if (isMobile) {
        const more = main.getByRole("button", { name: locale === "sv" ? "Fler lageråtgärder" : "More inventory actions", exact: true });
        await expectHydrated(more);
        await more.click();
        await page.getByRole("menuitem", { name: c.trigger }).click();
      } else {
        const trigger = main.getByRole("button", { name: c.trigger, exact: true });
        await expectHydrated(trigger);
        await trigger.click();
      }
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      return dialog;
    }

    async function footerBoxes(dialog: Locator) {
      const next = await dialog.getByRole("button", { name: c.next }).boundingBox();
      const skip = await dialog.getByRole("button", { name: c.skip }).boundingBox();
      return { next: next!, skip: skip! };
    }

    // UX-233: the footer is a column on phones, where a `flex-1` on "Correct,
    // next" made it 26 px high, under a 44 px Skip.
    async function expectBigNext(dialog: Locator) {
      // First: it also waits for the sheet to stop moving.
      await expectTouchTargets(dialog.page());
      await expectTargetsApart(dialog);
      const { next, skip } = await footerBoxes(dialog);
      expect(next.height).toBeGreaterThanOrEqual(47.5);
      expect(next.height).toBeGreaterThanOrEqual(skip.height);
    }

    test("the walk's main button is the big one", async ({ page }) => {
      const dialog = await openCheck(page);
      await dialog.getByRole("button", { name: c.all }).click();
      await expect(dialog.getByRole("textbox")).toBeVisible();
      if (test.info().project.name === "mobile") {
        await expectBigNext(dialog);
        return;
      }
      // Desktop: one row, Skip on the left.
      const { next, skip } = await footerBoxes(dialog);
      expect(skip.x + skip.width).toBeLessThanOrEqual(next.x);
      expect(skip.y).toBeLessThan(next.y + next.height);
      expect(next.y).toBeLessThan(skip.y + skip.height);
    });

    test("corrects one item, confirms another, and the new amount survives a reload", async ({ page }) => {
      const dialog = await openCheck(page);
      await dialog.getByRole("button", { name: new RegExp(location) }).click();

      // Sorted by name: Alpha first. Its amount is pre-filled; correct it.
      await expect(dialog.getByText(alpha)).toBeVisible();
      const amount = dialog.getByRole("textbox");
      await expect(amount).toHaveValue("4");
      await expect(amount).toHaveAttribute("enterkeyhint", "done");
      await amount.fill("1");
      await dialog.getByRole("button", { name: c.next }).click();

      // Beta: confirm as is.
      await expect(dialog.getByText(beta)).toBeVisible();
      await expect(amount).toHaveValue("2");
      await dialog.getByRole("button", { name: c.next }).click();

      await expect(dialog.getByText(c.summary)).toBeVisible();
      if (test.info().project.name === "mobile") await expectTouchTargets(page);
      await expectNoHorizontalOverflow(page);
      await dialog.getByRole("button", { name: c.done }).click();
      await expect(dialog).toBeHidden();

      // Saved: only the corrected one changed.
      const rows = await withDb((client) =>
        client.query<{ id: string; quantity: number }>(
          `SELECT id, quantity FROM "InventoryItem" WHERE "householdId" = $1 AND id LIKE $2 ORDER BY id`,
          [E2E_HOUSEHOLD.id, `${idPrefix}%`],
        ),
      );
      expect(rows.rows.map((r) => [r.id.replace(idPrefix, ""), r.quantity])).toEqual([
        ["alpha", 1],
        ["beta", 2],
      ]);
      await page.reload();
      await page.getByRole("searchbox").filter({ visible: true }).fill(alpha);
      // The quantity control's name carries the amount on both layouts
      // (list rows on phones, table rows on desktop).
      await expect(
        page.getByRole("main").getByRole("button", { name: new RegExp(`${alpha} \\(1 (pcs|st)\\)$`) }).filter({ visible: true }),
      ).toBeVisible();
    });

    // DESIGN.md M5: the save is held, so the pending state is seen, not raced.
    test("the main button shows a correction is saving", async ({ page }) => {
      const isMobile = test.info().project.name === "mobile";
      if (isMobile) await page.setViewportSize({ width: 320, height: 640 });
      const dialog = await openCheck(page);
      await dialog.getByRole("button", { name: new RegExp(location) }).click();
      await expect(dialog.getByText(alpha)).toBeVisible();
      if (isMobile) await expectBigNext(dialog);
      const next = dialog.getByRole("button", { name: c.next });
      await expect(next.locator("svg")).toHaveCount(0);
      const before = (await footerBoxes(dialog)).next;

      const held = await holdServerActions(page, "/dashboard/inventory");
      await dialog.getByRole("textbox").fill("1");
      await next.click();
      await expect(next).toHaveAttribute("aria-busy", "true");
      await expect(next).toBeDisabled();
      await expect(next.locator("svg")).toBeVisible();
      const during = await footerBoxes(dialog);
      expect(during.next.height).toBeCloseTo(before.height, 0);
      if (isMobile) expect(during.next.width).toBeCloseTo(before.width, 0);
      else expect(during.skip.x + during.skip.width).toBeLessThanOrEqual(during.next.x);
      await expectNoHorizontalOverflow(page);
      expect(held.answered()).toBe(0);

      held.release();
      await expect(dialog.getByText(beta)).toBeVisible();
      await expect(next).toBeEnabled();
      await expect(next).not.toHaveAttribute("aria-busy");
      await expect(next.locator("svg")).toHaveCount(0);
    });

    test("fits a 320 px phone", async ({ page }) => {
      test.skip(test.info().project.name !== "mobile", "phone layout");
      await page.setViewportSize({ width: 320, height: 640 });
      const dialog = await openCheck(page);
      await dialog.getByRole("button", { name: new RegExp(location) }).click();
      await expect(dialog.getByText(alpha)).toBeVisible();
      await expectBigNext(dialog);
      await expectNoHorizontalOverflow(page);
    });
  });
}
