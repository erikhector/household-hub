import { describe, expect, it } from "vitest";
import { canSplitByCategory, divideExpense } from "@/lib/category-split-calc";

describe("divideExpense", () => {
  it.each([
    [500, 120, 380],
    [100.1, 33.37, 66.73],
    [0.3, 0.1, 0.2],
    [0.02, 0.01, 0.01],
  ])("divides %d into %d and %d", (amount, toMove, kept) => {
    expect(divideExpense(amount, toMove)).toEqual({ moved: toMove, kept });
  });

  it("rounds to the cent, so a total with float noise still divides cleanly", () => {
    expect(divideExpense(0.1 + 0.2, 0.1)).toEqual({ moved: 0.1, kept: 0.2 });
    expect(divideExpense(500, 120.004)).toEqual({ moved: 120, kept: 380 });
  });

  it.each([0, -5, 0.004, 500, 499.996, 501, Number.NaN])("refuses to move %d of 500", (toMove) => {
    expect(divideExpense(500, toMove)).toBeNull();
  });
});

describe("canSplitByCategory", () => {
  const plain = { type: "EXPENSE", amount: 500, isRecurring: false, recurringTemplateId: null, plannedExpenseId: null, splits: [] } as const;

  it("allows an ordinary expense, with or without a list of shares", () => {
    expect(canSplitByCategory(plain)).toBe(true);
    expect(canSplitByCategory({ ...plain, splits: undefined })).toBe(true);
  });

  it.each([
    ["income", { type: "INCOME" as const }],
    ["savings", { type: "SAVINGS" as const }],
    ["a repeating expense with no link", { isRecurring: true }],
    ["a recurring item's payment", { recurringTemplateId: "t" }],
    ["a planned bill's payment", { plannedExpenseId: "p" }],
    ["a refund (GAP-90)", { amount: -500 }],
    ["a shared expense", { splits: [{}] }],
  ])("refuses %s", (_name, change) => {
    expect(canSplitByCategory({ ...plain, ...change })).toBe(false);
  });
});
