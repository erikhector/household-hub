import { expect, test, type Locator, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { budgetTag, insertHouseholdCategory, insertPersonalCategory } from "./budget-seed";
import { withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_USER, E2E_USER_SV, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  dropServerActions,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  waitForDialogHistory,
  watchEmptiedBeforeReady,
} from "./ui";

// GAP-118: "Save & add another" on Add transaction, on both budgets. The
// sheet stays open on the same date and category for the next expense, so a
// week of spending is logged without opening it again for every row.

// dropServerActions needs every request to reach page.route().
test.use({ serviceWorkers: "block" });

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

const t = en.budget;
const BUDGETS = ["household", "personal"] as const;
type Budget = (typeof BUDGETS)[number];
const pathOf = (budget: Budget) => (budget === "household" ? "/dashboard/budget" : "/dashboard/personal-budget");

/** The 12th of last month: an earlier date whatever day this runs. */
function earlierDate() {
  const now = new Date();
  const day = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 12));
  const date = day.toISOString().slice(0, 10);
  return { date, month: date.slice(0, 7), shown: new RegExp(`\\b${day.toLocaleString("en", { month: "short", timeZone: "UTC" })}\\w* 12(?!\\d)`) };
}

async function seedCategories(budget: Budget, userId = E2E_USER.id) {
  const tag = budgetTag();
  const ids = [`e2e-another-a-${tag}`, `e2e-another-b-${tag}`];
  const names = [`Groceries ${tag}`, `Eating out ${tag}`];
  await withDb(async (client) => {
    for (const [i, id] of ids.entries()) {
      if (budget === "household") await insertHouseholdCategory(client, { id, name: names[i] });
      else await insertPersonalCategory(client, { id, name: names[i], userId });
    }
  });
  return { tag, ids, picked: names[1] };
}

/** "Repeats" adds a recurring item, which would show as due in later specs. */
async function removeRecurring(budget: Budget, categoryIds: string[]) {
  await withDb((client) =>
    budget === "household"
      ? client.query(`DELETE FROM "RecurringTemplate" WHERE "categoryId" = ANY($1) AND "householdId" = $2`, [
          categoryIds,
          E2E_HOUSEHOLD.id,
        ])
      : client.query(`DELETE FROM "PersonalRecurringTemplate" WHERE "categoryId" = ANY($1) AND "userId" = $2`, [
          categoryIds,
          E2E_USER.id,
        ]),
  );
}

async function openAdd(page: Page, url: string, dict: typeof t | typeof sv.budget = t) {
  await page.goto(url);
  const add = page.getByRole("main").getByRole("button", { name: dict.addTransaction }).first();
  await expectHydrated(add);
  await expectRouterPatched(page);
  await add.click();
  const dialog = page.getByRole("dialog", { name: dict.addTransactionDialogTitle });
  await expect(dialog).toBeVisible();
  return dialog;
}

function fields(dialog: Locator) {
  return {
    amount: dialog.getByLabel(t.amountLabel, { exact: true }),
    description: dialog.getByLabel(t.descriptionLabel),
    date: dialog.getByLabel(t.dateLabel, { exact: true }),
    refund: dialog.getByRole("checkbox", { name: t.refundLabel }),
    repeats: dialog.getByRole("checkbox", { name: t.repeatsLabel }),
    split: dialog.getByRole("checkbox", { name: t.split.toggleLabel }),
    another: dialog.getByRole("button", { name: t.saveAndAddAnother, exact: true }),
    save: dialog.getByRole("button", { name: t.add, exact: true }),
  };
}

for (const budget of BUDGETS) {
  test(`${budget} budget: two expenses on an earlier date without reopening the sheet`, async ({ page, isMobile }) => {
    const { tag, ids, picked } = await seedCategories(budget);
    const { date, month, shown } = earlierDate();
    const first = `Bread ${tag}`;
    const second = `Soup ${tag}`;
    const url = `${pathOf(budget)}?tab=transactions&month=${month}`;
    try {
      const dialog = await openAdd(page, url);
      const f = fields(dialog);
      await f.amount.fill("41");
      await dialog.getByText(picked, { exact: true }).click();
      await f.date.fill(date);
      await f.description.fill(first);
      await f.repeats.check();
      if (budget === "household") await f.split.check();
      const emptiedBeforeReady = await watchEmptiedBeforeReady(f.amount, f.save);
      await f.another.click();

      const toast = page.locator("[data-sonner-toast]").filter({ hasText: new RegExp(`Added .*41\\.00.* to ${picked}`) });
      await expect(toast).toBeVisible();
      await expect(dialog).toBeVisible();
      // Polled while both settle: the toast leaves the field it's about to be
      // typed in clear.
      await expect
        .poll(async () => {
          const [said, field] = [(await toast.boundingBox())!, (await f.amount.boundingBox())!];
          return said.y + said.height <= field.y || said.y >= field.y + field.height || said.x >= field.x + field.width;
        })
        .toBe(true);
      await expect(f.amount).toHaveValue("");
      await expect(f.amount).toBeFocused();
      await expect(f.description).toHaveValue("");
      await expect(f.repeats).not.toBeChecked();
      if (budget === "household") await expect(f.split).not.toBeChecked();
      await expect(f.date).toHaveValue(date);
      await expect(dialog.getByRole("radio", { name: picked })).toBeChecked();

      // The fields empty only once the sheet can save again: Enter on a next
      // expense typed before that did nothing (MAINT-153).
      expect(await emptiedBeforeReady()).toBe(false);

      // Enter is still the plain save, which closes the sheet.
      await f.amount.fill("42");
      await f.description.fill(second);
      await f.description.press("Enter");
      await expect(dialog).toBeHidden();
      await waitForDialogHistory(page);

      await page.reload();
      const main = page.getByRole("main");
      for (const [description, amount] of [
        [first, "41.00"],
        [second, "42.00"],
      ]) {
        // Phones list rows under a heading per day, desktop has a date column.
        const row = main.getByRole(isMobile ? "listitem" : "row").filter({ hasText: description });
        await expect(row).toHaveCount(1);
        await expect(row).toContainText(amount);
        await expect(row).toContainText(picked);
        const dated = isMobile ? main.locator("section").filter({ has: page.getByRole("listitem").filter({ hasText: description }) }).getByRole("heading") : row;
        await expect(dated).toContainText(shown);
      }

      const opener = isMobile
        ? main.getByRole("button").filter({ hasText: second })
        : main.getByRole("row").filter({ hasText: second }).getByRole("button", { name: t.editAriaLabel });
      await expectHydrated(opener);
      await expectRouterPatched(page);
      await opener.click();
      const edit = page.getByRole("dialog", { name: t.editTransactionDialogTitle });
      await expect(edit.getByRole("button", { name: t.save, exact: true })).toBeVisible();
      await expect(fields(edit).another).toHaveCount(0);
    } finally {
      await removeRecurring(budget, ids);
    }
  });

  test(`${budget} budget: a failed save keeps what was typed, and Undo leaves the next entry alone`, async ({ page }) => {
    const { tag, picked } = await seedCategories(budget);
    const returned = `Returned jug ${tag}`;
    const dialog = await openAdd(page, `${pathOf(budget)}?tab=transactions`);
    const f = fields(dialog);

    // Nothing typed: the missing amount is worded, nothing is sent.
    await f.another.click();
    await expect(dialog.getByText(t.amountRequired)).toBeVisible();

    await f.amount.fill("63");
    await dialog.getByText(picked, { exact: true }).click();
    await f.description.fill(returned);
    await f.refund.check();
    const connection = await dropServerActions(page);
    await f.another.click();
    await expect(dialog.getByRole("alert").filter({ hasText: en.errors.requestFailed })).toBeVisible();
    expect(connection.dropped()).toBe(1);
    await expect(f.amount).toHaveValue("63");
    await expect(f.description).toHaveValue(returned);
    await expect(f.refund).toBeChecked();
    await expect(dialog.getByRole("radio", { name: picked })).toBeChecked();

    await connection.restore();
    await f.another.click();
    await expect(page.getByText(new RegExp(`^Added a refund of .*63\\.00.* to ${picked}$`))).toBeVisible();
    await expect(f.refund).not.toBeChecked();
    await expect(f.amount).toHaveValue("");
    // By tag: behind the open sheet the page has no roles to find it by.
    const row = page.locator("main").getByText(returned);
    await expect(row.first()).toBeAttached();

    // The toast sits outside the open sheet, and using it doesn't close it.
    await f.amount.fill("64");
    await page.getByRole("button", { name: t.swipe.undo, exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(f.amount).toHaveValue("64");
  });
}

test("personal budget: not offered while Split with household is on", async ({ page }) => {
  await seedCategories("personal");
  const dialog = await openAdd(page, pathOf("personal"));
  const f = fields(dialog);
  await expect(f.another).toBeVisible();
  const shared = dialog.getByRole("checkbox", { name: en.personalBudget.logShared.splitToggle });
  await shared.check();
  await expect(f.save).toBeVisible();
  await expect(f.another).toHaveCount(0);
  await shared.uncheck();
  await expect(f.another).toBeVisible();
});

for (const { locale, dict, userId, storageState } of [
  { locale: "en", dict: en, userId: E2E_USER.id, storageState: STORAGE_STATE },
  { locale: "sv", dict: sv, userId: E2E_USER_SV.id, storageState: STORAGE_STATE_SV },
]) {
  test.describe(`the two buttons fit (${locale})`, () => {
    test.use({ storageState });

    for (const budget of BUDGETS) {
      test(`${budget} budget`, async ({ page, isMobile }) => {
        await seedCategories(budget, userId);
        if (isMobile) await page.setViewportSize({ width: 320, height: 640 });
        const dialog = await openAdd(page, pathOf(budget), dict.budget);
        const footer = dialog.locator('[data-slot="dialog-footer"]');
        const buttons = [
          dialog.getByRole("button", { name: dict.budget.saveAndAddAnother, exact: true }),
          dialog.getByRole("button", { name: dict.budget.add, exact: true }),
        ];
        // A phone's footer sticks to the sheet's bottom, a dialog's ends the form.
        if (!isMobile) await buttons[1].scrollIntoViewIfNeeded();
        // Polled: the sheet is still sliding in.
        for (const button of buttons) await expect(button).toBeInViewport({ ratio: 1 });
        const outer = (await footer.boundingBox())!;
        const [a, b] = [(await buttons[0].boundingBox())!, (await buttons[1].boundingBox())!];
        for (const box of [a, b]) {
          expect(box.x).toBeGreaterThanOrEqual(outer.x);
          expect(box.x + box.width).toBeLessThanOrEqual(outer.x + outer.width);
          if (isMobile) expect(box.height).toBeGreaterThanOrEqual(43.5);
        }
        const gap = Math.max(b.x - (a.x + a.width), Math.abs(a.y - b.y) - a.height);
        expect(gap).toBeGreaterThanOrEqual(7.5);
        for (const button of buttons) {
          expect(await button.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
        }
        await expectNoHorizontalOverflow(page);
      });
    }
  });
}
