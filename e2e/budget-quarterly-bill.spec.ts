import { expect, test, type Locator, type Page } from "@playwright/test";
import { budgetTag, insertHouseholdCategory, insertPersonalCategory } from "./budget-seed";
import { withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_USER } from "./seed";
import {
  addBillOrIncome,
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTouchTargets,
  pickComboboxOption,
  waitForDialogHistory,
} from "./ui";

// GAP-116: a bill that repeats every 3 months, on both budgets. Added through
// the recurring item dialog, it is Due at its full amount, counts as a third
// of it in the planned month (Insights' fixed costs), and once logged is no
// longer due. Only the category is seeded; the amounts are read on this
// bill's own rows, since other specs' items share the worker's household.
const BUDGETS = [
  { budget: "household", path: "/dashboard/budget" },
  { budget: "personal", path: "/dashboard/personal-budget" },
] as const;

let billName: string | undefined;

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

// Only the item this test made, and its payment, so no later spec finds a
// bill in its totals it didn't add.
test.afterEach(async () => {
  if (!billName) return;
  const name = billName;
  billName = undefined;
  await withDb(async (client) => {
    await client.query(`DELETE FROM "Transaction" WHERE "householdId" = $1 AND description = $2`, [E2E_HOUSEHOLD.id, name]);
    await client.query(`DELETE FROM "RecurringTemplate" WHERE "householdId" = $1 AND name = $2`, [E2E_HOUSEHOLD.id, name]);
    await client.query(`DELETE FROM "PersonalTransaction" WHERE "userId" = $1 AND description = $2`, [E2E_USER.id, name]);
    await client.query(`DELETE FROM "PersonalRecurringTemplate" WHERE "userId" = $1 AND name = $2`, [E2E_USER.id, name]);
  });
});

function repeatingRow(page: Page, name: string): Locator {
  return page
    .getByRole("main")
    .getByRole("region", { name: "Repeating" })
    .getByRole("listitem")
    .filter({ hasText: name });
}

for (const { budget, path } of BUDGETS) {
  test(`a ${budget} bill every 3 months is due, a third of it a month, and settled once logged`, async ({
    page,
    isMobile,
  }) => {
    const tag = budgetTag();
    const category = `Utilities ${tag}`;
    const name = `Water ${tag}`;
    billName = name;
    await withDb((client) =>
      budget === "household"
        ? insertHouseholdCategory(client, { id: `e2e-qb-${tag}`, name: category })
        : insertPersonalCategory(client, { id: `e2e-qb-${tag}`, name: category }),
    );
    const main = page.getByRole("main");

    // --- Add it -------------------------------------------------------------
    await page.goto(`${path}?tab=manage`);
    await addBillOrIncome(page, "Repeats regularly");
    const dialog = page.getByRole("dialog", { name: "Add recurring item" });
    await dialog.getByLabel("Name").fill(name);
    await dialog.getByLabel("Expected amount").fill("900");
    await dialog.getByRole("combobox", { name: "Category" }).fill(category);
    await pickComboboxOption(page.getByRole("option", { name: category, exact: true }));
    const frequency = dialog.getByRole("combobox", { name: "Frequency" });
    await frequency.click();
    await page.getByRole("option", { name: "Every 3 months", exact: true }).click();
    await expect(frequency).toContainText("Every 3 months");
    await dialog.getByRole("button", { name: "Add item" }).click();
    await expect(dialog).toBeHidden();
    await waitForDialogHistory(page);

    await page.reload();
    const row = repeatingRow(page, name);
    await expect(row).toContainText(/900\.00 · Every 3 months/);
    await expect(row.getByText("Due", { exact: true })).toBeVisible();
    if (isMobile) await expectTouchTargets(page);
    await expectNoHorizontalOverflow(page);

    // --- 300 a month in the fixed costs --------------------------------------
    await page.goto(`${path}?tab=insights`);
    await main.getByText("See what's in it").filter({ visible: true }).click();
    const fixedRow = main.getByText(name, { exact: true }).filter({ visible: true });
    await expect(fixedRow.locator("..")).toContainText("300.00");

    // --- Due on the Overview, and logged from there --------------------------
    await page.goto(path);
    const more = main.getByRole("button", { name: `More actions for ${name}` });
    await expect(more).toBeVisible();
    const log = more.locator("xpath=..").getByRole("button", { name: `Log ${name}`, exact: true });
    await expectHydrated(log);
    await expectRouterPatched(page);
    await log.click();
    const logDialog = page.getByRole("dialog", { name: "Add transaction" });
    await expect(logDialog.getByLabel("Amount", { exact: true })).toHaveValue("900");
    // "This repeats" carries the item's own frequency.
    await expect(logDialog.getByRole("combobox", { name: "Frequency" })).toContainText("Every 3 months");
    await logDialog.getByRole("button", { name: "Add transaction", exact: true }).click();
    await expect(logDialog).toBeHidden();
    await waitForDialogHistory(page);

    // --- No longer due, after a reload too -----------------------------------
    await page.reload();
    await expect(main.getByText("Safe to spend", { exact: true }).first()).toBeVisible();
    await expect(more).toHaveCount(0);
    await page.goto(`${path}?tab=manage`);
    await expect(repeatingRow(page, name).getByText("Logged", { exact: true })).toBeVisible();
    await expect(repeatingRow(page, name).getByText("Due", { exact: true })).toHaveCount(0);
  });
}
