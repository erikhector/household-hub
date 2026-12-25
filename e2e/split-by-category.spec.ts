import { expect, test, type Page } from "@playwright/test";
import {
  budgetTag,
  insertHouseholdCategory,
  insertHouseholdTransaction,
  insertPersonalCategory,
  insertPersonalTransaction,
} from "./budget-seed";
import { withDb } from "./db";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  expectTouchTargets,
  waitForDialogHistory,
} from "./ui";

// GAP-101: "Split by category" on an expense's edit sheet moves part of it to
// another category as an expense of its own, on both budgets. The month's
// total stays the same.
test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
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
  await page.getByRole("dialog", { name: "Split by category" }).getByRole("button", { name: "Back" }).click();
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
