import { describe, expect, it } from "vitest";
import { canBeRefund, isRefund, refundRefusal, storedAmount } from "@/lib/refund-calc";

describe("isRefund", () => {
  it("is an expense below zero, and nothing else", () => {
    expect(isRefund({ type: "EXPENSE", amount: -400 })).toBe(true);
    expect(isRefund({ type: "EXPENSE", amount: 400 })).toBe(false);
    expect(isRefund({ type: "EXPENSE", amount: 0 })).toBe(false);
    expect(isRefund({ type: "INCOME", amount: -400 })).toBe(false);
  });
});

describe("storedAmount", () => {
  it("puts the sign on a refund only, and never makes -0", () => {
    expect(storedAmount(400, true)).toBe(-400);
    expect(storedAmount(400, false)).toBe(400);
    expect(Object.is(storedAmount(0, true), 0)).toBe(true);
  });
});

describe("canBeRefund", () => {
  it("rules out a payment for a recurring item or a planned bill", () => {
    expect(canBeRefund({ recurringTemplateId: null, plannedExpenseId: null })).toBe(true);
    expect(canBeRefund({ recurringTemplateId: "t", plannedExpenseId: null })).toBe(false);
    expect(canBeRefund({ recurringTemplateId: null, plannedExpenseId: "p" })).toBe(false);
  });
});

describe("refundRefusal", () => {
  const plain = {
    refund: true,
    categoryType: "EXPENSE",
    repeats: false,
    recurringTemplateId: undefined,
    plannedExpenseId: null,
  } as const;

  it("lets an ordinary expense be a refund", () => {
    expect(refundRefusal(plain)).toBeNull();
  });

  it.each([
    ["an income category", { categoryType: "INCOME" as const }, "refundNeedsExpenseCategory"],
    ["a savings category", { categoryType: "SAVINGS" as const }, "refundNeedsExpenseCategory"],
    ["a repeating row", { repeats: true }, "refundPaysBill"],
    ["a recurring item's payment", { recurringTemplateId: "t" }, "refundPaysBill"],
    ["a planned bill's payment", { plannedExpenseId: "p" }, "refundPaysBill"],
  ])("refuses %s, but only when it's sent as a refund", (_name, change, error) => {
    expect(refundRefusal({ ...plain, ...change })).toBe(error);
    expect(refundRefusal({ ...plain, ...change, refund: false })).toBeNull();
  });
});
