import { expect, test, type Locator, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format } from "@/lib/i18n/format";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  gotoRevealed,
  LOCALES,
  waitForSheetClosed,
} from "./ui";

// UX-242 (DESIGN.md M2, M6): an open repeating task's edit sheet stacked
// Save, Cancel, Delete and "Skip this time" in its sticky footer, 233 px of
// a 483 px sheet at 320x568. Only Cancel and Save stick now; the other two
// end the scrolling form.
const FOOTER = "[data-slot=dialog-footer]";
const DICTS = { en: en.tasks, sv: sv.tasks };

async function seedRepeatingTask(title: string) {
  const id = uniqueId("e2e-ux242");
  await withDb((client) =>
    client.query(
      `INSERT INTO "HouseholdTask" (id, "householdId", title, "recurrenceIntervalDays") VALUES ($1, $2, $3, 2)`,
      [id, E2E_HOUSEHOLD.id, title],
    ),
  );
  return id;
}

async function openSheet(page: Page, title: string) {
  const row = page.getByRole("main").getByRole("button", { name: title, exact: true });
  await expectHydrated(row);
  await expectRouterPatched(page);
  await row.click();
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible();
  // Sliding in: measure once it has come to rest.
  await expect
    .poll(() => sheet.evaluate((el) => el.getAnimations().every((a) => a.playState !== "running")), { timeout: 20_000 })
    .toBe(true);
  return sheet;
}

const box = async (target: Locator) => {
  const b = (await target.boundingBox())!;
  return { ...b, right: b.x + b.width, bottom: b.y + b.height };
};

// A box's height is bottom minus top, which can round a hair under 44.
const laidOutHeight = (target: Locator) => target.evaluate((el) => parseFloat(getComputedStyle(el).height));

for (const locale of LOCALES) {
  const dict = DICTS[locale];

  test.describe(`a repeating task's edit sheet (${locale})`, () => {
    // Signed in, the language comes from the account (see smoke.spec.ts).
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });

    let id = "";
    let title = "";
    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      title = unique("Water the ferns");
      id = await seedRepeatingTask(title);
    });
    test.afterEach(async () => {
      await withDb((client) =>
        client.query(`DELETE FROM "HouseholdTask" WHERE "householdId" = $1 AND id = $2`, [E2E_HOUSEHOLD.id, id]),
      );
    });

    for (const size of [null, { width: 320, height: 568 }]) {
      test(`only Cancel and Save stick, at ${size ? "320x568" : "the phone's size"}`, async ({ page }) => {
        if (size) await page.setViewportSize(size);
        await gotoRevealed(page, "/dashboard/tasks");
        const open = page.getByRole("checkbox", { name: format(dict.toggleCompleteAriaLabel, { title }), exact: true });
        let sheet = await openSheet(page, title);

        const footer = sheet.locator(FOOTER);
        await expect(footer.getByRole("button")).toHaveText([dict.editTask.cancel, dict.editTask.save]);
        expect((await box(footer)).height).toBeLessThan(130);

        // At the end of the form, clear of the footer, each other and Save.
        const skip = sheet.getByRole("button", { name: dict.editTask.skip, exact: true });
        const remove = sheet.getByRole("button", { name: dict.editTask.delete, exact: true });
        await sheet.locator("[data-slot=dialog-body]").evaluate((el) => el.scrollTo(0, el.scrollHeight));
        const [skipBox, removeBox, footerBox, saveBox] = await Promise.all([
          box(skip),
          box(remove),
          box(footer),
          box(footer.getByRole("button", { name: dict.editTask.save, exact: true })),
        ]);
        expect(await laidOutHeight(skip)).toBeGreaterThanOrEqual(44);
        expect(await laidOutHeight(remove)).toBeGreaterThanOrEqual(44);
        expect(removeBox.y - skipBox.bottom, "Delete is apart from Skip").toBeGreaterThanOrEqual(24);
        expect(footerBox.y, "Delete is above the footer").toBeGreaterThanOrEqual(removeBox.bottom);
        expect(saveBox.y - removeBox.bottom, "Delete is apart from Save").toBeGreaterThanOrEqual(24);
        expect(saveBox.x, "Delete is not above Save").toBeGreaterThanOrEqual(removeBox.right);
        await expectNoHorizontalOverflow(page);

        // Both still hand over to the row, which offers Undo.
        const undo = (message: string) =>
          page
            .locator("[data-sonner-toast]")
            .filter({ hasText: message })
            .getByRole("button", { name: dict.swipe.undo, exact: true });
        await skip.click();
        await expect(open).toHaveCount(0);
        await undo(format(dict.skippedToast, { title })).click();
        await expect(open).toBeVisible();
        await waitForSheetClosed(page);

        sheet = await openSheet(page, title);
        await sheet.getByRole("button", { name: dict.editTask.delete, exact: true }).click();
        await expect(open).toHaveCount(0);
        await undo(format(dict.swipe.deletedToast, { name: title })).click();
        await expect(open).toBeVisible();
      });
    }

    // M9: the Swedish "Skip this time" is wider than a phone at 200% text, and
    // ran out through both sides of its button. It wraps instead.
    for (const width of [412, 320]) {
      test(`button labels stay inside their buttons at 200% text, ${width} px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await gotoRevealed(page, "/dashboard/tasks");
        const sheet = await openSheet(page, title);
        await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
        const { skip, delete: remove, cancel, save } = dict.editTask;
        for (const name of [skip, remove, cancel, save]) {
          const button = sheet.getByRole("button", { name, exact: true });
          await button.scrollIntoViewIfNeeded();
          // The text's own box: a centred label spills without widening its button.
          const spill = await button.evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const label = range.getBoundingClientRect();
            const b = el.getBoundingClientRect();
            return Math.max(b.left - label.left, label.right - b.right, b.top - label.top, label.bottom - b.bottom);
          });
          expect(spill, `"${name}" stays inside its button`).toBeLessThanOrEqual(0);
          const b = await box(button);
          expect(b.x, `"${name}" is on screen`).toBeGreaterThanOrEqual(0);
          expect(b.right, `"${name}" is on screen`).toBeLessThanOrEqual(width);
          expect(await laidOutHeight(button)).toBeGreaterThanOrEqual(44);
        }
        await expectNoHorizontalOverflow(page);
      });
    }

    test("from sm the footer still holds all four", async ({ page }) => {
      await page.setViewportSize({ width: 800, height: 900 });
      await gotoRevealed(page, "/dashboard/tasks");
      const sheet = await openSheet(page, title);
      const { skip, delete: remove, cancel, save } = dict.editTask;
      await expect(sheet.locator(FOOTER).getByRole("button")).toHaveText([skip, remove, cancel, save]);
      // Whole, inside the sheet: Swedish "Skip this time" used to run off its left edge.
      const sheetBox = await box(sheet);
      for (const button of await sheet.locator(FOOTER).getByRole("button").all()) {
        const b = await box(button);
        expect(b.x).toBeGreaterThanOrEqual(sheetBox.x);
        expect(b.right).toBeLessThanOrEqual(sheetBox.right);
      }
      // And nowhere else in the sheet.
      await expect(sheet.getByRole("button", { name: skip, exact: true })).toHaveCount(1);
      await expect(sheet.getByRole("button", { name: remove, exact: true })).toHaveCount(1);
    });
  });
}
