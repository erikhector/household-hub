import { expect, test, type Locator, type Page } from "@playwright/test";
import { insertHouseholdCategory, insertPersonalCategory } from "./budget-seed";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_USER } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  gotoRevealed,
} from "./ui";

// UX-243: with last month open, "Log as-is" and "Mark as accounted for" act on
// last month's row, not on today's month, and Setup's Undo takes last month's
// mark back. Same actions on both budgets, so both are checked. Every page is
// opened with its month in the address, so a run that crosses midnight into a
// new month still reads the two it seeded.
const BUDGETS = [
  { budget: "household", path: "/dashboard/budget" },
  { budget: "personal", path: "/dashboard/personal-budget" },
] as const;

function monthKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

for (const { budget, path } of BUDGETS) {
  test.describe(`${budget} budget`, () => {
    let categoryId: string;
    let name: string;
    let lastMonth: string;
    let thisMonth: string;

    // A monthly item that already existed last month, so it's due in both.
    test.beforeEach(async () => {
      categoryId = uniqueId("e2e-cat-ux243");
      name = unique("Rent");
      const now = new Date();
      thisMonth = monthKey(now);
      lastMonth = monthKey(new Date(now.getFullYear(), now.getMonth() - 1, 1));
      const createdAt = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 2, 15)).toISOString().replace("Z", "");
      const [table, owner, ownerId, insertCategory] =
        budget === "household"
          ? (["RecurringTemplate", "householdId", E2E_HOUSEHOLD.id, insertHouseholdCategory] as const)
          : (["PersonalRecurringTemplate", "userId", E2E_USER.id, insertPersonalCategory] as const);
      await withDb(async (client) => {
        await insertCategory(client, { id: categoryId, name: unique("Housing") });
        await client.query(
          `INSERT INTO "${table}" (id, "${owner}", "categoryId", name, amount, type, frequency, "dayOfMonth", "createdAt")
           VALUES ($1, $2, $3, $4, 750, 'EXPENSE', 'MONTHLY', 1, $5)`,
          [uniqueId("e2e-tpl-ux243"), ownerId, categoryId, name, createdAt],
        );
      });
    });

    // Only what hangs off the category this test seeded (an item's marks go
    // with it), then the category.
    test.afterEach(async () => {
      const [prefix, owner, ownerId] =
        budget === "household" ? ["", "householdId", E2E_HOUSEHOLD.id] : ["Personal", "userId", E2E_USER.id];
      await withDb(async (client) => {
        for (const table of ["Transaction", "RecurringTemplate"]) {
          await client.query(`DELETE FROM "${prefix}${table}" WHERE "${owner}" = $1 AND "categoryId" = $2`, [
            ownerId,
            categoryId,
          ]);
        }
        await client.query(`DELETE FROM "${prefix}BudgetCategory" WHERE "${owner}" = $1 AND id = $2`, [
          ownerId,
          categoryId,
        ]);
      });
    });

    const more = (page: Page) => page.getByRole("main").getByRole("button", { name: `More actions for ${name}` });

    async function open(page: Page, month: string, tab?: string) {
      await gotoRevealed(page, `${path}?month=${month}${tab ? `&tab=${tab}` : ""}`);
    }

    /** Picks `action` in the item's ⋯ menu, on Overview or Setup. */
    async function pick(page: Page, action: string) {
      await expectHydrated(more(page));
      await more(page).click();
      await page.getByRole("menuitem", { name: action, exact: true }).click();
    }

    /** Gone from last month's Needs attention, still in this month's, both
     * read on a fresh page load. */
    async function expectOnlyDueThisMonth(page: Page) {
      await open(page, lastMonth);
      await expect(page.getByRole("heading", { name: /^Needs attention/ })).toBeVisible();
      await expect(more(page)).toHaveCount(0);
      await open(page, thisMonth);
      await expect(more(page)).toBeVisible();
    }

    test("Log as-is pays last month's item in last month", async ({ page, isMobile }) => {
      await open(page, lastMonth);
      await expect(more(page)).toBeVisible();
      if (isMobile) await expectTargetsApart(more(page).locator("xpath=.."));
      await expectNoHorizontalOverflow(page);
      await pick(page, "Log as-is");
      await expect(page.getByText(`${name} logged as-is for this period`)).toBeVisible();
      await expect(more(page)).toHaveCount(0);

      await expectOnlyDueThisMonth(page);

      const payment = page.getByRole("main").getByText(name).filter({ visible: true });
      await open(page, lastMonth, "transactions");
      await expect(payment.first()).toBeVisible();
      await open(page, thisMonth, "transactions");
      await expect(page.getByRole("main").getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
      await expect(payment).toHaveCount(0);
    });

    test("Mark as accounted for settles last month's item, and Setup's Undo brings it back", async ({ page }) => {
      await open(page, lastMonth);
      await pick(page, "Mark as accounted for");
      await expect(more(page)).toHaveCount(0);
      await expectOnlyDueThisMonth(page);

      // --- Undo on Setup, with last month open --------------------------------
      const row: Locator = page.getByRole("main").getByRole("listitem").filter({ has: more(page) });
      const undo = row.getByRole("button", { name: "Undo", exact: true });
      await open(page, lastMonth, "manage");
      await expectHydrated(undo);
      await undo.click();
      await expect(row.getByText("Due", { exact: true })).toBeVisible();
      await open(page, lastMonth);
      await expect(more(page)).toBeVisible();

      // --- Setup's own mark is last month's too --------------------------------
      await open(page, lastMonth, "manage");
      await expectRouterPatched(page);
      await pick(page, "Mark as accounted for");
      await expect(undo).toBeVisible();
      await expectOnlyDueThisMonth(page);
    });
  });
}
