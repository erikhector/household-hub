import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  budgetTag,
  insertHouseholdCategory,
  insertHouseholdTransaction,
  insertPersonalCategory,
  insertPersonalTransaction,
} from "./budget-seed";
import { withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_MEMBER, E2E_MEMBER_SV, E2E_USER, E2E_USER_SV, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTouchTargets,
  gotoRevealed,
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

/** Everything in `parts` is whole, inside `row` and clear of `amount`. */
async function expectNothingCovered(row: Locator, amount: Locator, parts: Locator[], where: string) {
  const outer = (await row.boundingBox())!;
  const money = (await amount.boundingBox())!;
  expect(money.x + money.width, `${where}: the amount ends inside the row`).toBeLessThanOrEqual(outer.x + outer.width);
  for (const part of parts) {
    await expect(part).toBeVisible();
    const name = `${where}: "${await part.textContent()}"`;
    expect(await part.evaluate((el) => el.scrollWidth - el.clientWidth), `${name} is not cut off`).toBeLessThanOrEqual(0);
    const box = (await part.boundingBox())!;
    expect(box.x + box.width, `${name} ends inside the row`).toBeLessThanOrEqual(outer.x + outer.width);
    const beside = box.y < money.y + money.height && box.y + box.height > money.y;
    if (beside) expect(box.x + box.width, `${name} stops before the amount`).toBeLessThanOrEqual(money.x);
  }
}

test.describe("a shared refund's row in Swedish", () => {
  test.use({ storageState: STORAGE_STATE_SV });

  // M9: the refund and shared badges together, in the longer language, took
  // the room of who got the money, and with zoomed text covered the amount.
  test("shows both badges, who received it and the amount in full", async ({ page, isMobile }) => {
    const tag = budgetTag();
    const category = `Kläder ${tag}`;
    const returned = `Returnerad jacka ${tag}`;
    const ids = { category: `e2e-refund-sc-${tag}`, tx: `e2e-refund-st-${tag}`, own: `e2e-refund-sp-${tag}` };
    await withDb(async (client) => {
      // Personal Budget shows its onboarding until there's a category.
      await insertPersonalCategory(client, { id: ids.own, name: `Eget ${tag}`, userId: E2E_USER_SV.id });
      await insertHouseholdCategory(client, { id: ids.category, name: category });
      await insertHouseholdTransaction(client, { id: ids.tx, categoryId: ids.category, amount: -2300, description: returned });
      await client.query(
        `INSERT INTO "TransactionSplit" (id, "transactionId", "householdMemberId", "amountOwed", "amountPaid")
         VALUES ($1, $3, $4, -1150, -2300), ($2, $3, $5, -1150, 0)`,
        [`e2e-refund-sa-${tag}`, `e2e-refund-sb-${tag}`, ids.tx, E2E_MEMBER, E2E_MEMBER_SV],
      );
    });
    try {
      const { width, height } = page.viewportSize()!;
      const sizes = isMobile
        ? [
            { width, zoom: 100 },
            { width: 360, zoom: 100 },
            { width: 320, zoom: 100 },
            { width, zoom: 200 },
          ]
        : [{ width, zoom: 100 }];
      for (const budget of ["personal", "household"] as const) {
        await page.setViewportSize({ width, height });
        await gotoRevealed(page, `/dashboard/${budget === "personal" ? "personal-budget" : "budget"}?tab=transactions`);
        const row = page
          .getByRole("main")
          .getByRole(isMobile ? "listitem" : "row")
          .filter({ hasText: budget === "personal" ? category : returned });
        const amount = row.getByText(budget === "personal" ? /\+1[\s\u00a0\u202f]150,00/ : /\+2[\s\u00a0\u202f]300,00/);
        const parts = [row.getByText("Pengar tillbaka", { exact: true }), row.getByText("Delad", { exact: true })];
        // The household's own row names who got it in the badge's title.
        if (budget === "personal") parts.push(row.getByText(`Mottaget av ${E2E_USER.displayName}`));
        for (const size of sizes) {
          await test.step(`${budget}, ${size.width} px, ${size.zoom}% text`, async () => {
            await page.setViewportSize({ width: size.width, height });
            await page.evaluate((zoom) => {
              document.documentElement.style.fontSize = `${zoom}%`;
            }, size.zoom);
            await expectNothingCovered(row, amount, parts, `${budget}, ${size.width} px, ${size.zoom}% text`);
          });
        }
      }
    } finally {
      await withDb(async (client) => {
        await client.query(`DELETE FROM "Transaction" WHERE id = $1 AND "householdId" = $2`, [ids.tx, E2E_HOUSEHOLD.id]);
        await client.query(`DELETE FROM "BudgetCategory" WHERE id = $1 AND "householdId" = $2`, [ids.category, E2E_HOUSEHOLD.id]);
        await client.query(`DELETE FROM "PersonalBudgetCategory" WHERE id = $1 AND "userId" = $2`, [ids.own, E2E_USER_SV.id]);
      });
    }
  });
});
