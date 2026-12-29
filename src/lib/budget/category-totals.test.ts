import { describe, expect, it } from "vitest";
import { categoryTotals, pausedTemplateRows, wentOutTotal, type CategoryTotalEntry } from "./category-totals";

const entry = (
  categoryId: string,
  categoryName: string,
  type: CategoryTotalEntry["type"],
  amount: number,
): CategoryTotalEntry => ({ categoryId, categoryName, type, amount });

describe("categoryTotals", () => {
  it("returns empty lists and zero sums for no entries", () => {
    expect(categoryTotals([])).toEqual({
      incomeByCategory: [],
      expenseByCategory: [],
      savingsByCategory: [],
      income: 0,
      expense: 0,
      savings: 0,
    });
  });

  it("groups entries by category id within each type and sums them", () => {
    const totals = categoryTotals([
      entry("food", "Food", "EXPENSE", 100),
      entry("food", "Food", "EXPENSE", 50),
      entry("salary", "Salary", "INCOME", 30000),
      entry("buffer", "Buffer", "SAVINGS", 2000),
      entry("buffer", "Buffer", "SAVINGS", 500),
    ]);
    expect(totals.expenseByCategory).toEqual([{ id: "food", name: "Food", total: 150 }]);
    expect(totals.incomeByCategory).toEqual([{ id: "salary", name: "Salary", total: 30000 }]);
    expect(totals.savingsByCategory).toEqual([{ id: "buffer", name: "Buffer", total: 2500 }]);
  });

  it("keeps each type in its own list even for the same category id", () => {
    const totals = categoryTotals([entry("misc", "Misc", "EXPENSE", 40), entry("misc", "Misc", "INCOME", 10)]);
    expect(totals.expenseByCategory).toEqual([{ id: "misc", name: "Misc", total: 40 }]);
    expect(totals.incomeByCategory).toEqual([{ id: "misc", name: "Misc", total: 10 }]);
  });

  it("sorts each list by total, largest first, keeping first-seen order on ties", () => {
    const totals = categoryTotals([
      entry("a", "A", "EXPENSE", 10),
      entry("b", "B", "EXPENSE", 300),
      entry("c", "C", "EXPENSE", 50),
      entry("d", "D", "EXPENSE", 50),
      entry("a", "A", "EXPENSE", 5),
    ]);
    expect(totals.expenseByCategory.map((c) => c.id)).toEqual(["b", "c", "d", "a"]);
  });

  it("sums income, expense and savings separately", () => {
    const totals = categoryTotals([
      entry("salary", "Salary", "INCOME", 25000),
      entry("gift", "Gift", "INCOME", 500),
      entry("rent", "Rent", "EXPENSE", 8000),
      entry("food", "Food", "EXPENSE", 3000.5),
      entry("buffer", "Buffer", "SAVINGS", 1000),
    ]);
    expect(totals.income).toBe(25500);
    expect(totals.expense).toBe(11000.5);
    expect(totals.savings).toBe(1000);
  });

  it("keeps a shared:-keyed entry a separate row from a same-named own category", () => {
    // The personal budget appends the member's shares of posted household
    // shared expenses keyed `shared:<name>` (see personal-budget-position.ts);
    // they must not merge into the user's own "Rent".
    const totals = categoryTotals([
      entry("own-rent", "Rent", "EXPENSE", 2000),
      entry("shared:Rent", "Rent (shared)", "EXPENSE", 4000),
      entry("shared:Rent", "Rent (shared)", "EXPENSE", 1000),
    ]);
    expect(totals.expenseByCategory).toEqual([
      { id: "shared:Rent", name: "Rent (shared)", total: 5000 },
      { id: "own-rent", name: "Rent", total: 2000 },
    ]);
    expect(totals.expense).toBe(7000);
  });
});

describe("wentOutTotal (GAP-90)", () => {
  it("leaves out a category refunds took below zero, so no share passes 100%", () => {
    const { expense, expenseByCategory } = categoryTotals([
      entry("rent", "Rent", "EXPENSE", 1000),
      entry("clothes", "Clothes", "EXPENSE", -400),
    ]);
    expect(expense).toBe(600);
    expect(wentOutTotal(expenseByCategory)).toBe(1000);
  });

  it("still nets a refund out of a category that stays above zero", () => {
    const { expenseByCategory } = categoryTotals([
      entry("rent", "Rent", "EXPENSE", 1000),
      entry("clothes", "Clothes", "EXPENSE", 650),
      entry("clothes", "Clothes", "EXPENSE", -400),
    ]);
    expect(wentOutTotal(expenseByCategory)).toBe(1250);
  });

  it("is zero with only refunds, or nothing", () => {
    expect(wentOutTotal([{ id: "clothes", name: "Clothes", total: -400 }])).toBe(0);
    expect(wentOutTotal([])).toBe(0);
  });
});

describe("pausedTemplateRows", () => {
  const template = (over: Partial<Parameters<typeof pausedTemplateRows>[0][number]> = {}) => ({
    id: "t1",
    name: "Gym",
    active: false,
    categoryId: "health",
    category: { name: "Health" },
    amount: 399,
    frequency: "MONTHLY" as const,
    dayOfMonth: 25,
    splits: [{ householdMemberId: "m1", amountOwed: 199.5, extra: "ignored" }],
    ...over,
  });

  it("keeps only inactive templates, in the given order", () => {
    const rows = pausedTemplateRows(
      [template({ id: "a" }), template({ id: "b", active: true }), template({ id: "c" })],
      { withSplits: true },
    );
    expect(rows.map((r) => r.id)).toEqual(["a", "c"]);
  });

  it("maps a template to a paused row with its category name and splits", () => {
    expect(pausedTemplateRows([template()], { withSplits: true })).toEqual([
      {
        id: "t1",
        name: "Gym",
        categoryId: "health",
        categoryName: "Health",
        amount: 399,
        frequency: "MONTHLY",
        dayOfMonth: 25,
        splits: [{ householdMemberId: "m1", amountOwed: 199.5 }],
      },
    ]);
  });

  it("leaves splits empty without withSplits", () => {
    const [row] = pausedTemplateRows([template()], { withSplits: false });
    expect(row.splits).toEqual([]);
  });

  it("treats a template without splits as having none", () => {
    const [row] = pausedTemplateRows([template({ splits: undefined })], { withSplits: true });
    expect(row.splits).toEqual([]);
  });
});
