import { expect, test, type Page } from "@playwright/test";
import {
  budgetTag,
  insertHouseholdCategory,
  insertHouseholdTransaction,
  insertPersonalCategory,
  insertPersonalTransaction,
} from "./budget-seed";
import { withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_USER } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  expectTouchTargets,
  waitForDialogHistory,
  waitForSheetSettled,
} from "./ui";

// GAP-101: "Split by category" on an expense's edit sheet moves part of it to
// another category as an expense of its own, on both budgets. The month's
// total stays the same.
test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

// MAINT-139's extra chips go again, or every later sheet in this worker's
// household would be that much taller.
test.afterEach(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "BudgetCategory" WHERE "householdId" = $1 AND id LIKE 'e2e-csplit-more-%'`, [E2E_HOUSEHOLD.id]);
    await client.query(`DELETE FROM "PersonalBudgetCategory" WHERE "userId" = $1 AND id LIKE 'e2e-csplit-more-%'`, [E2E_USER.id]);
  });
});

/** A row of the Activity list: phones have buttons, desktop a table. */
function txRow(page: Page, isMobile: boolean, description: string, category: string) {
  const main = page.getByRole("main");
  return (isMobile ? main.getByRole("button") : main.getByRole("row"))
    .filter({ hasText: description })
    .filter({ hasText: category });
}

async function openEditSheet(page: Page, isMobile: boolean, description: string, category: string) {
  const row = txRow(page, isMobile, description, category);
  const opener = isMobile ? row : row.getByRole("button", { name: "Edit transaction" });
  await expectHydrated(opener);
  await expectRouterPatched(page);
  await opener.click();
  const sheet = page.getByRole("dialog", { name: "Edit transaction" });
  await expect(sheet).toBeVisible();
  return sheet;
}

/** "Expenses by category · 1,234.00" on Insights: the month's expenses. */
async function monthExpenses(page: Page, path: string) {
  await page.goto(`${path}?tab=insights`);
  const title = page.getByRole("main").getByText(/^Expenses by category · /);
  await expect(title).toBeVisible();
  return title.innerText();
}

for (const budget of ["household", "personal"] as const) {
  const path = budget === "household" ? "/dashboard/budget" : "/dashboard/personal-budget";

  test(`${budget} budget: 120 of a 500 expense moves to another category`, async ({ page, isMobile }) => {
    const tag = budgetTag();
    const groceries = `Groceries ${tag}`;
    const home = `Home ${tag}`;
    const trip = `Supermarket ${tag}`;
    await withDb(async (client) => {
      const insert = budget === "household" ? insertHouseholdCategory : insertPersonalCategory;
      await insert(client, { id: `e2e-csplit-g-${tag}`, name: groceries });
      await insert(client, { id: `e2e-csplit-h-${tag}`, name: home });
    });

    await page.goto(`${path}?tab=transactions`);
    const add = page.getByRole("button", { name: "Add transaction" }).first();
    await expectHydrated(add);
    await expectRouterPatched(page);
    await add.click();
    const addSheet = page.getByRole("dialog", { name: "Add transaction" });
    await addSheet.getByLabel("Amount", { exact: true }).fill("500");
    await addSheet.getByText(groceries, { exact: true }).click();
    await addSheet.getByLabel("Description").fill(trip);
    await addSheet.getByRole("button", { name: "Add transaction" }).click();
    await expect(txRow(page, isMobile, trip, groceries)).toContainText("500.00");
    await waitForDialogHistory(page);
    const before = await monthExpenses(page, path);

    await page.goto(`${path}?tab=transactions`);
    const edit = await openEditSheet(page, isMobile, trip, groceries);
    await edit.getByRole("button", { name: "Split by category" }).click();
    const split = page.getByRole("dialog", { name: "Split by category" });
    const amount = split.getByLabel("Amount to move");
    await expect(amount).toBeFocused();
    await expect(split.getByText(`500.00 stays in ${groceries}`)).toBeVisible();
    // Only other expense categories are offered.
    await expect(split.getByRole("radio", { name: groceries })).toHaveCount(0);

    // The whole amount is refused next to the field, before any save.
    await amount.fill("500");
    // The edit form stays mounted, hidden, with the same chips.
    await split.getByText(home, { exact: true }).filter({ visible: true }).click();
    await split.getByRole("button", { name: "Split expense" }).click();
    await expect(split.getByText(/^Enter more than zero and less than .*500\.00/)).toBeVisible();

    await amount.fill("120");
    await expect(split.getByText(`380.00 stays in ${groceries}`)).toBeVisible();
    if (isMobile) {
      await expectTouchTargets(page);
      await expectTargetsApart(split);
    }
    await expectNoHorizontalOverflow(page);
    await split.getByRole("button", { name: "Split expense" }).click();
    await expect(page.getByText(new RegExp(`^Moved .*120\\.00.* to ${home}$`))).toBeVisible();
    await waitForDialogHistory(page);

    await page.reload();
    await expect(txRow(page, isMobile, trip, groceries)).toContainText("380.00");
    await expect(txRow(page, isMobile, trip, home)).toContainText("120.00");
    expect(await monthExpenses(page, path)).toBe(before);
  });

  // MAINT-139: the edit form's scroll carried over, and focusing the amount
  // then left it under the grabber with its label out of sight.
  test(`${budget} budget: the split view opens at the top of a sheet that scrolls`, async ({ page, isMobile }) => {
    const tag = budgetTag();
    const food = `Food ${tag}`;
    const trip = `Trip ${tag}`;
    await withDb(async (client) => {
      const insert = budget === "household" ? insertHouseholdCategory : insertPersonalCategory;
      const insertTx = budget === "household" ? insertHouseholdTransaction : insertPersonalTransaction;
      await insert(client, { id: `e2e-csplit-f-${tag}`, name: food });
      for (let i = 0; i < 10; i++) {
        await insert(client, { id: `e2e-csplit-more-${i}-${tag}`, name: `Extra ${i} ${tag}` });
      }
      await insertTx(client, { id: `e2e-csplit-t-${tag}`, categoryId: `e2e-csplit-f-${tag}`, amount: 80, description: trip });
    });
    await page.goto(`${path}?tab=transactions`);
    const edit = await openEditSheet(page, isMobile, trip, food);
    await edit.getByRole("button", { name: "Split by category" }).click();
    const split = page.getByRole("dialog", { name: "Split by category" });
    const amount = split.getByLabel("Amount to move");
    const label = split.getByText("Amount to move", { exact: true });
    await expect(amount).toBeFocused();
    await expect(label).toBeInViewport({ ratio: 1 });

    // The browser centres a field it finds fully out of view, which hides
    // the bug, so the chips alone don't show it: how tall they are depends
    // on what other specs left in this household. Size the screen (the sheet
    // is at most 85% of it) so that this view overflows by exactly as much
    // as puts the amount half out at the top.
    const height = await amount.evaluate((el) => {
      const body = el.closest('[data-slot="dialog-body"]')!;
      const popup = el.closest('[data-slot="dialog-content"]')!;
      const field = el.getBoundingClientRect();
      const overflow = field.top + field.height / 2 - body.getBoundingClientRect().top + body.scrollTop;
      // The view's own height: scrollHeight is never under clientHeight.
      const chrome = popup.getBoundingClientRect().height - body.clientHeight;
      return Math.round((body.scrollHeight - overflow + chrome) / 0.85);
    });
    await split.getByRole("button", { name: "Back" }).click();
    await expect(edit.getByRole("button", { name: "Split by category" })).toBeFocused();
    await page.setViewportSize({ width: page.viewportSize()!.width, height });
    await edit.getByRole("button", { name: "Split by category" }).click();
    await expect(amount).toBeFocused();
    await expect(label).toBeInViewport({ ratio: 1 });
    if (isMobile) await expectTargetsApart(split);

    // Nor does a refused amount, focused again from down among the chips,
    // end up there.
    await amount.fill("80");
    await split.getByText(`Extra 9 ${tag}`, { exact: true }).filter({ visible: true }).click();
    await split.getByRole("button", { name: "Split expense" }).click();
    await expect(split.getByText(/^Enter more than zero and less than .*80\.00/)).toBeVisible();
    await expect(amount).toBeFocused();
    await expect(label).toBeInViewport({ ratio: 1 });
    if (isMobile) await expectTargetsApart(split);
  });
}

test("unsaved edits are saved first, and Back returns to the form", async ({ page, isMobile }) => {
  const tag = budgetTag();
  const food = `Food ${tag}`;
  const trip = `Trip ${tag}`;
  await withDb(async (client) => {
    await insertPersonalCategory(client, { id: `e2e-csplit-f-${tag}`, name: food });
    await insertPersonalCategory(client, { id: `e2e-csplit-o-${tag}`, name: `Other ${tag}` });
    await insertPersonalTransaction(client, { id: `e2e-csplit-t-${tag}`, categoryId: `e2e-csplit-f-${tag}`, amount: 80, description: trip });
  });
  await page.goto("/dashboard/personal-budget?tab=transactions");
  const sheet = await openEditSheet(page, isMobile, trip, food);
  const button = sheet.getByRole("button", { name: "Split by category" });

  await sheet.getByLabel("Amount", { exact: true }).fill("90");
  await button.click();
  await expect(sheet.getByText("Save your changes first, then split the expense.")).toBeVisible();

  await sheet.getByLabel("Amount", { exact: true }).fill("80");
  await button.click();
  const split = page.getByRole("dialog", { name: "Split by category" });
  await waitForSheetSettled(split);
  await split.getByRole("button", { name: "Back" }).click();
  await expect(sheet.getByLabel("Amount", { exact: true })).toHaveValue("80");
  await expect(button).toBeFocused();
});

test("a repeating expense and an income don't offer it", async ({ page, isMobile }) => {
  const tag = budgetTag();
  const rent = `Rent ${tag}`;
  const salary = `Salary ${tag}`;
  await withDb(async (client) => {
    await insertHouseholdCategory(client, { id: `e2e-csplit-r-${tag}`, name: rent });
    await insertHouseholdCategory(client, { id: `e2e-csplit-x-${tag}`, name: `Extra ${tag}` });
    await insertHouseholdCategory(client, { id: `e2e-csplit-s-${tag}`, name: salary, type: "INCOME" });
    const repeating = `e2e-csplit-rt-${tag}`;
    await insertHouseholdTransaction(client, { id: repeating, categoryId: `e2e-csplit-r-${tag}`, amount: 900, description: `Flat ${tag}` });
    await client.query(`UPDATE "Transaction" SET "isRecurring" = true, "recurrenceFrequency" = 'MONTHLY' WHERE id = $1`, [repeating]);
    await insertHouseholdTransaction(client, { id: `e2e-csplit-st-${tag}`, categoryId: `e2e-csplit-s-${tag}`, amount: 2000, type: "INCOME", description: `Pay ${tag}` });
  });
  for (const [description, category] of [[`Flat ${tag}`, rent], [`Pay ${tag}`, salary]]) {
    await page.goto("/dashboard/budget?tab=transactions");
    const sheet = await openEditSheet(page, isMobile, description, category);
    await expect(sheet.getByRole("button", { name: "Delete transaction" })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Split by category" })).toHaveCount(0);
  }
});
