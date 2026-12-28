import { describe, expect, it } from "vitest";
import {
  amountChangeOf,
  changeOf,
  hasMonthsToCompare,
  monthlyTotalsOf,
  previousCutoff,
  standOuts,
  totalsOf,
} from "@/lib/month-comparison";

describe("totalsOf", () => {
  it("sums each type and what's left of the income", () => {
    expect(
      totalsOf([
        { type: "INCOME", amount: 1000 },
        { type: "EXPENSE", amount: 300 },
        { type: "EXPENSE", amount: 200 },
        { type: "SAVINGS", amount: 100 },
      ]),
    ).toEqual({ income: 1000, expense: 500, savings: 100, left: 400 });
  });
});

describe("monthlyTotalsOf", () => {
  const entry = (type: "INCOME" | "EXPENSE" | "SAVINGS", amount: number, date: Date) => ({ type, amount, date });

  it("gives every month up to the viewed one, oldest first, across a year change", () => {
    const points = monthlyTotalsOf([], { monthKey: "2026-02", startDay: 1 });
    expect(points.map((p) => p.month)).toEqual(["2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02"]);
    expect(points[0]).toEqual({ month: "2025-09", income: 0, expense: 0, savings: 0, left: 0 });
  });

  it("cuts calendar months at midnight on the 1st and ignores what's outside the window", () => {
    const points = monthlyTotalsOf(
      [
        entry("EXPENSE", 1, new Date(2026, 3, 30, 23, 59)), // the month before the window
        entry("EXPENSE", 10, new Date(2026, 4, 1)), // its first moment
        entry("EXPENSE", 100, new Date(2026, 9, 31, 23, 59)), // its last
        entry("EXPENSE", 1000, new Date(2026, 10, 1)), // the month after
      ],
      { monthKey: "2026-10", startDay: 1 },
    );
    expect(points.map((p) => p.expense)).toEqual([10, 0, 0, 0, 0, 100]);
  });

  it("cuts months at the budget month start day", () => {
    // Day 25: October is 25 Sep to 24 Oct, so pay on 25 Sep is October's.
    const points = monthlyTotalsOf(
      [
        entry("EXPENSE", 1, new Date(2026, 7, 24)), // the 24th is still August
        entry("EXPENSE", 200, new Date(2026, 8, 24)),
        entry("INCOME", 3000, new Date(2026, 8, 25)),
        entry("EXPENSE", 400, new Date(2026, 9, 24)),
        entry("INCOME", 9999, new Date(2026, 9, 25)), // November's
      ],
      { monthKey: "2026-10", startDay: 25, months: 2 },
    );
    expect(points).toEqual([
      { month: "2026-09", income: 0, expense: 200, savings: 0, left: -200 },
      { month: "2026-10", income: 3000, expense: 400, savings: 0, left: 2600 },
    ]);
  });

  it("keeps a month with income only", () => {
    const points = monthlyTotalsOf([entry("INCOME", 500, new Date(2026, 8, 10))], {
      monthKey: "2026-10",
      startDay: 1,
      months: 2,
    });
    expect(points[0]).toEqual({ month: "2026-09", income: 500, expense: 0, savings: 0, left: 500 });
  });

  it("doesn't count savings as expenses, only out of what's left", () => {
    const points = monthlyTotalsOf(
      [
        entry("INCOME", 1000, new Date(2026, 9, 1)),
        entry("EXPENSE", 300, new Date(2026, 9, 2)),
        entry("SAVINGS", 200, new Date(2026, 9, 3)),
      ],
      { monthKey: "2026-10", startDay: 1, months: 1 },
    );
    expect(points).toEqual([{ month: "2026-10", income: 1000, expense: 300, savings: 200, left: 500 }]);
  });
});

describe("hasMonthsToCompare", () => {
  const month = (income: number, expense: number, savings = 0) => ({ income, expense, savings, left: income - expense - savings });

  it("needs two months with income or expenses", () => {
    expect(hasMonthsToCompare([month(0, 0), month(100, 50)])).toBe(false);
    expect(hasMonthsToCompare([month(100, 0), month(0, 0), month(0, 50)])).toBe(true);
  });

  it("doesn't count a month with only savings", () => {
    expect(hasMonthsToCompare([month(0, 0, 200), month(100, 50)])).toBe(false);
  });
});

describe("previousCutoff", () => {
  const current = { start: new Date(2026, 9, 1), end: new Date(2026, 10, 1) };
  const previous = { start: new Date(2026, 8, 1), end: new Date(2026, 9, 1) };

  it("cuts last month at the same day while this one is running", () => {
    // 12 Oct: twelve days so far, so 1–12 Sep.
    expect(previousCutoff({ current, previous, today: new Date(2026, 9, 12, 15) })).toEqual({
      end: new Date(2026, 8, 13),
      partial: true,
    });
  });

  it("compares a finished month with the whole previous one", () => {
    expect(previousCutoff({ current, previous, today: new Date(2026, 10, 4) })).toEqual({
      end: previous.end,
      partial: false,
    });
  });

  it("uses the whole previous month on the current month's last day", () => {
    // 31 days so far against a 30-day September.
    expect(previousCutoff({ current, previous, today: new Date(2026, 9, 31, 9) })).toEqual({
      end: previous.end,
      partial: false,
    });
  });
});

describe("changeOf", () => {
  it("gives the change in whole percent", () => {
    expect(changeOf(1180, 1000)).toEqual({ direction: "more", percent: 18 });
    expect(changeOf(500, 1000)).toEqual({ direction: "less", percent: 50 });
  });

  it("calls a change under 5% the same", () => {
    expect(changeOf(1030, 1000)).toEqual({ direction: "same", percent: 3 });
    expect(changeOf(0, 0)).toEqual({ direction: "same", percent: 0 });
  });

  it("calls something from nothing new", () => {
    expect(changeOf(200, 0)).toEqual({ direction: "new", percent: 0 });
  });

  it("never says more than 100% less when refunds take the month below zero (GAP-90)", () => {
    expect(changeOf(-300, 1000)).toEqual({ direction: "less", percent: 100 });
  });

  it("measures a negative previous value by its size", () => {
    // Left over went from −200 to 100: up by 150% of 200.
    expect(changeOf(100, -200)).toEqual({ direction: "more", percent: 150 });
  });
});

describe("standOuts", () => {
  const row = (name: string, history: number[]) => ({ id: name, name, total: history[history.length - 1], history });

  it("picks the biggest rise and the biggest fall against usual, biggest first", () => {
    expect(
      standOuts([
        row("Groceries", [500, 500, 565]), // +13%
        row("Fun", [100, 100, 160]), // +60%
        row("Eating out", [400, 400, 240]), // −40%
        row("Rent", [1000, 1000, 1000]), // same
      ]),
    ).toEqual([
      { name: "Fun", direction: "more", percent: 60 },
      { name: "Eating out", direction: "less", percent: 40 },
    ]);
  });

  it("is empty with nothing to compare", () => {
    expect(standOuts([{ name: "A" }])).toEqual([]);
  });

  it("compares a running month up to the same day", () => {
    // Whole months say Groceries is down 50%; by the same day it's up 100%.
    expect(standOuts([{ name: "Groceries", history: [400, 400, 200], historySoFar: [100, 100, 200] }])).toEqual([
      { name: "Groceries", direction: "more", percent: 100 },
    ]);
  });
});

describe("amountChangeOf", () => {
  it("gives the change as an amount, never a percentage that blows up", () => {
    // 100 → 5 000 was "4900% more" as a percentage.
    expect(amountChangeOf(5000, 100)).toEqual({ direction: "more", amount: 4900 });
    expect(amountChangeOf(-200, 1000)).toEqual({ direction: "less", amount: 1200 });
    expect(amountChangeOf(100, -200)).toEqual({ direction: "more", amount: 300 });
  });

  it("calls a change within 5% of the larger amount the same", () => {
    expect(amountChangeOf(1030, 1000)).toEqual({ direction: "same", amount: 30 });
    expect(amountChangeOf(0, 0)).toEqual({ direction: "same", amount: 0 });
  });
});
