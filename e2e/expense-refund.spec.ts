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
  expectTouchTargets,
  openAllCategories,
  waitForDialogHistory,
} from "./ui";

// GAP-90: "This is a refund" on Add transaction, on both budgets. The money
// comes off the category's spending, and the row says what it is.
test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

/** A row of the Activity list: phones have buttons, desktop a table. */
function txRow(page: Page, isMobile: boolean, description: string) {
  const main = page.getByRole("main");
  return (isMobile ? main.getByRole("button") : main.getByRole("row")).filter({ hasText: description });
}

/** The category's row under "Expenses by category" on Insights. */
async function categorySpent(page: Page, path: string, category: string) {
  await page.goto(`${path}?tab=insights`);
  await openAllCategories(page);
  return page.getByRole("main").getByRole("link").filter({ hasText: category });
}

for (const budget of ["household", "personal"] as const) {
  const path = budget === "household" ? "/dashboard/budget" : "/dashboard/personal-budget";

  test(`${budget} budget: a refund lowers the category's spending and stays a refund`, async ({ page, isMobile }) => {
    const tag = budgetTag();
    const clothes = `Clothes ${tag}`;
    const salary = `Salary ${tag}`;
    const returned = `Returned jacket ${tag}`;
    await withDb(async (client) => {
      const category = budget === "household" ? insertHouseholdCategory : insertPersonalCategory;
      const transaction = budget === "household" ? insertHouseholdTransaction : insertPersonalTransaction;
      await category(client, { id: `e2e-refund-c-${tag}`, name: clothes });
      await category(client, { id: `e2e-refund-s-${tag}`, name: salary, type: "INCOME" });
      await transaction(client, { id: `e2e-refund-t-${tag}`, categoryId: `e2e-refund-c-${tag}`, amount: 650 });
    });
    await expect(await categorySpent(page, path, clothes)).toContainText("650.00");

    await page.goto(`${path}?tab=transactions`);
    const add = page.getByRole("button", { name: "Add transaction" }).first();
    await expectHydrated(add);
    await expectRouterPatched(page);
    await add.click();
    const sheet = page.getByRole("dialog", { name: "Add transaction" });
    await sheet.getByLabel("Amount", { exact: true }).fill("400");
    const refund = sheet.getByRole("checkbox", { name: "This is a refund" });
    // Only an expense category can have one.
    await sheet.getByText(salary, { exact: true }).click();
    await expect(refund).toHaveCount(0);
    await sheet.getByText(clothes, { exact: true }).click();
    const repeats = sheet.getByRole("checkbox", { name: "Repeats" });
    await expect(repeats).toBeVisible();
    if (isMobile) {
      await expectTouchTargets(page);
      // Just the two switches: expectTargetsApart on the whole sheet also
      // counts whatever has scrolled under its sticky footer.
      const refundRow = (await sheet.locator("label").filter({ hasText: "This is a refund" }).boundingBox())!;
      const repeatsRow = (await sheet.locator("label").filter({ hasText: "Repeats" }).boundingBox())!;
      expect(repeatsRow.y - (refundRow.y + refundRow.height)).toBeGreaterThanOrEqual(8);
    }
    await refund.check();
    await expect(sheet.getByText("Lowers what you've spent in the category.")).toBeVisible();
    // A refund can't repeat.
    await expect(repeats).toHaveCount(0);
    await sheet.getByLabel("Description").fill(returned);
    await expectNoHorizontalOverflow(page);
    await sheet.getByRole("button", { name: "Add transaction" }).click();
    await expect(page.getByText(new RegExp(`^Added a refund of .*400\\.00.* to ${clothes}$`))).toBeVisible();

    const row = txRow(page, isMobile, returned);
    await expect(row).toContainText("+400.00");
    await expect(row.getByText("Refund", { exact: true })).toBeVisible();
    await waitForDialogHistory(page);
    await page.reload();
    await expect(row).toContainText("+400.00");
    await expect(row.getByText("Refund", { exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expect(await categorySpent(page, path, clothes)).toContainText("250.00");

    // Editing shows it as it was typed, and saving keeps it a refund.
    await page.goto(`${path}?tab=transactions`);
    const opener = isMobile ? row : row.getByRole("button", { name: "Edit transaction" });
    await expectHydrated(opener);
    await expectRouterPatched(page);
    await opener.click();
    const edit = page.getByRole("dialog", { name: "Edit transaction" });
    await expect(edit.getByRole("checkbox", { name: "This is a refund" })).toBeChecked();
    await expect(edit.getByLabel("Amount", { exact: true })).toHaveValue("400");
    await edit.getByLabel("Amount", { exact: true }).fill("300");
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(row).toContainText("+300.00");
    await waitForDialogHistory(page);
    await expect(await categorySpent(page, path, clothes)).toContainText("350.00");
  });
}
