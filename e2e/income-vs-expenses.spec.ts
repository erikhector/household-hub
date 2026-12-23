import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  budgetTag,
  insertHouseholdCategory,
  insertHouseholdTransaction,
  insertPersonalCategory,
  insertPersonalTransaction,
} from "./budget-seed";
import { withDb } from "./db";
import { E2E_MEMBER, E2E_MEMBER_SV, E2E_USER, E2E_USER_SV, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import {
  collectErrors,
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectTargetsApart,
  expectTouchTargets,
  LOCALES,
} from "./ui";

// GAP-98: "Income vs expenses" on both budgets' Insights: everything logged
// in the 6 months ending at the viewed one, one-offs included. A far-off
// year keeps other specs' rows out of its totals; the rows are removed again
// so theirs stay clean too.

const EARLIER = "2036-05";
const VIEWED = "2036-06";
const day = (month: string, d: number) => new Date(`${month}-${String(d).padStart(2, "0")}T00:00:00Z`);

const T = {
  en: {
    title: "Income vs expenses",
    table: "Income and expenses by month",
    earlier: "May 36",
    viewed: "Jun 36",
    income: "Income",
    expenses: "Expenses",
    left: "Not spent or saved",
    see: "See May 36",
    month: "May 2036",
    insights: "Insights",
    hide: "Hide amounts",
    money: (n: string) => n,
  },
  sv: {
    title: "Inkomster mot utgifter",
    table: "Inkomster och utgifter per månad",
    earlier: "maj 36",
    viewed: "juni 36",
    income: "Inkomster",
    expenses: "Utgifter",
    left: "Varken spenderat eller sparat",
    see: "Visa maj 36",
    month: "maj 2036",
    insights: "Insikter",
    hide: "Dölj belopp",
    money: (n: string) => n.replace(",", "\u00a0").replace(".", ","),
  },
} as const;

let tag = "";

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  tag = budgetTag();
});

test.afterEach(async () => {
  await withDb(async (client) => {
    // Splits go with their transaction.
    for (const table of ["Transaction", "BudgetCategory", "PersonalTransaction", "PersonalBudgetCategory"]) {
      await client.query(`DELETE FROM "${table}" WHERE id LIKE $1`, [`e2e-ive-%${tag}`]);
    }
  });
});

/** One-off income and expenses in both months, and savings in the earlier. */
async function seedHousehold() {
  await withDb(async (client) => {
    const cat = (name: string) => `e2e-ive-${name}-${tag}`;
    await insertHouseholdCategory(client, { id: cat("in"), name: `Pay ${tag}`, type: "INCOME" });
    await insertHouseholdCategory(client, { id: cat("out"), name: `Food ${tag}` });
    await insertHouseholdCategory(client, { id: cat("save"), name: `Buffer ${tag}`, type: "SAVINGS" });
    const rows = [
      ["a", "in", "INCOME", 30000, day(EARLIER, 3)],
      ["b", "out", "EXPENSE", 12500.5, day(EARLIER, 10)],
      ["c", "save", "SAVINGS", 2000, day(EARLIER, 11)],
      ["d", "in", "INCOME", 31000, day(VIEWED, 3)],
      ["e", "out", "EXPENSE", 33250.25, day(VIEWED, 10)],
    ] as const;
    for (const [id, category, type, amount, date] of rows) {
      await insertHouseholdTransaction(client, { id: `e2e-ive-${id}-${tag}`, categoryId: cat(category), type, amount, date });
    }
  });
}

/** The user's own income and spending, and a bill shared 50/50 each month
 * that the other member paid. */
async function seedPersonal(userId: string) {
  await withDb(async (client) => {
    const cat = (name: string) => `e2e-ive-${name}-${tag}`;
    await insertPersonalCategory(client, { id: cat("pin"), name: `Pay ${tag}`, type: "INCOME", userId });
    await insertPersonalCategory(client, { id: cat("pout"), name: `Fun ${tag}`, userId });
    await insertHouseholdCategory(client, { id: cat("rent"), name: `Rent ${tag}` });
    for (const [n, month] of [EARLIER, VIEWED].entries()) {
      await insertPersonalTransaction(client, { id: `e2e-ive-pi${n}-${tag}`, categoryId: cat("pin"), type: "INCOME", amount: 20000, date: day(month, 2), userId });
      await insertPersonalTransaction(client, { id: `e2e-ive-po${n}-${tag}`, categoryId: cat("pout"), amount: 1500, date: day(month, 4), userId });
      const rent = `e2e-ive-r${n}-${tag}`;
      await insertHouseholdTransaction(client, { id: rent, categoryId: cat("rent"), amount: 9000, date: day(month, 5) });
      await client.query(
        `INSERT INTO "TransactionSplit" (id, "transactionId", "householdMemberId", "amountOwed", "amountPaid")
         VALUES ($1, $3, $4, 4500, 4500), ($2, $3, $5, 4500, 4500)`,
        [`${rent}-1`, `${rent}-2`, rent, E2E_MEMBER, E2E_MEMBER_SV],
      );
    }
  });
}

const cardOf = (page: Page, title: string) =>
  page.getByRole("main").locator('[data-slot="card"]').filter({ has: page.getByRole("heading", { name: title, exact: true }) });

/** The hidden table's row for a month: what a screen reader reads. */
const tableRow = (card: Locator, table: string, month: string) =>
  card.getByRole("table", { name: table }).getByRole("row").filter({ has: card.page().getByRole("rowheader", { name: month, exact: true }) });

for (const locale of LOCALES) {
  test.describe(`income vs expenses (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    const t = T[locale];
    const m = t.money;

    test("the household card shows each month and leads to the picked one", async ({ page, isMobile }) => {
      await seedHousehold();
      const errors = collectErrors(page);
      await page.goto(`/dashboard/budget?month=${VIEWED}&tab=insights`);
      const card = cardOf(page, t.title);
      await expect(card).toBeVisible();

      // Both months' totals in the accessible table; savings aren't expenses.
      await expect(tableRow(card, t.table, t.earlier).getByRole("cell")).toHaveText([m("30,000.00"), m("12,500.50")]);
      await expect(tableRow(card, t.table, t.viewed).getByRole("cell")).toHaveText([m("31,000.00"), m("33,250.25")]);

      // The viewed month is picked and needs no link to itself.
      const earlier = card.getByRole("button", { name: `${t.earlier}: ${t.income} ${m("30,000.00")}, ${t.expenses} ${m("12,500.50")}` });
      const viewed = card.getByRole("button", { name: new RegExp(`^${t.viewed}: `) });
      await expect(viewed).toHaveAttribute("aria-pressed", "true");
      await expect(card.getByText(/^[-−]2.250[.,]25$/).filter({ visible: true })).toBeVisible();
      await expect(card.getByRole("link")).toHaveCount(0);

      await expectHydrated(earlier);
      await earlier.click();
      await expect(earlier).toHaveAttribute("aria-pressed", "true");
      // Its values in the readout, and beside it what's left after the
      // 2,000 saved: 30,000 − 12,500.50 − 2,000.
      const shown = (text: string) => card.getByText(text, { exact: true }).filter({ visible: true });
      await expect(shown(m("15,499.50"))).toBeVisible();
      await expect(shown(t.left)).toBeVisible();
      const readoutRow = card.locator("div:has(> span + span)").filter({ hasText: t.income }).first();
      await expect(readoutRow).toContainText(t.earlier);
      await expect(readoutRow).toContainText(m("30,000.00"));
      await expect(readoutRow).toContainText(m("12,500.50"));

      if (isMobile) {
        await expectTouchTargets(page);
        await expectTargetsApart(earlier.locator("xpath=.."));
      }
      await expectNoHorizontalOverflow(page);

      await card.getByRole("link", { name: t.see, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`month=${EARLIER}&tab=insights$`));
      await expect(page.getByRole("main").getByText(t.month, { exact: true })).toBeVisible();
      // May alone has nothing to be compared with, so the card is gone
      // (UX-114), while the tab is still Insights.
      await expect(page.getByRole("tab", { name: t.insights, exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(card).toHaveCount(0);
      expect(errors).toEqual([]);
    });

    test("the personal card counts the user's share of a shared bill, and hides with the amounts", async ({ page }) => {
      await seedPersonal(locale === "sv" ? E2E_USER_SV.id : E2E_USER.id);
      await page.goto(`/dashboard/personal-budget?month=${VIEWED}&tab=insights`);
      const card = cardOf(page, t.title);
      // 1,500 of their own and 4,500 of the 9,000 bill, in both months.
      for (const month of [t.earlier, t.viewed]) {
        await expect(tableRow(card, t.table, month).getByRole("cell")).toHaveText([m("20,000.00"), m("6,000.00")]);
      }
      await expect(card.getByText(m("14,000.00"), { exact: true })).toBeVisible();

      const hide = page.getByRole("main").getByRole("button", { name: t.hide, exact: true });
      await expectHydrated(hide);
      await hide.click();
      await expect(tableRow(card, t.table, t.earlier).getByRole("cell")).toHaveText(["••••", "••••"]);
      await expect(card.getByRole("button", { name: `${t.earlier}: ${t.income} ••••, ${t.expenses} ••••` })).toBeVisible();
      await expect(card).not.toContainText(/\d[.,]\d{2}(?!\d)/);
    });

    test("fits a 320 px phone", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await seedHousehold();
      await page.goto(`/dashboard/budget?month=${VIEWED}&tab=insights`);
      const card = cardOf(page, t.title);
      const earlier = card.getByRole("button", { name: new RegExp(`^${t.earlier}: `) });
      await expectHydrated(earlier);
      await earlier.click();
      await expect(card.getByRole("link", { name: t.see, exact: true })).toBeVisible();
      await expectNoHorizontalOverflow(page);
    });
  });
}
