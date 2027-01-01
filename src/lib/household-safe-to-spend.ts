// The household budget's "safe to spend" number for the current month, for
// Home, the MCP budget tool and the weekly digest email. The budget page
// computes the same number inline from data it already loads for its tabs;
// this loads only what the number needs (this month and the 12-month
// lookback's transactions, active recurring templates with their
// acknowledgements, planned bills and limited categories) and feeds the very
// same pure calculators, so the places agree. If the inputs below change in
// src/app/dashboard/budget/page.tsx, change them here too.

import { prisma } from "@/lib/prisma";
import {
  addMonths,
  normalizeStartDay,
  parseMonthKey,
  periodBounds,
  periodKeyOf,
  RECURRING_LOOKBACK_MONTHS,
  toMonthKey,
} from "@/lib/budget-date-utils";
import { ackPeriodKeyWindow, computeTemplateStatuses, getPeriodBounds } from "@/lib/recurring-template-calc";
import { getPlannedExpenseStatus, plannedItemType } from "@/lib/planned-expense-calc";
import { categoryEnvelopes } from "@/lib/budget-category-limit";
import { computeSafeToSpend, type SafeToSpendResult, type SafeToSpendStatus } from "@/lib/safe-to-spend-calc";

/**
 * The full result, breakdown included, which the weekly digest needs to tell
 * an unused budget from a real zero.
 *
 * `budgetMonthStartDay` is the household's (UX-134): the number is for the
 * budget period `now` falls in, 25 Sep to 24 Oct when the month starts on the
 * 25th. Left out it is the calendar month.
 */
export async function loadHouseholdSafeToSpendResult(
  householdId: string,
  now: Date = new Date(),
  budgetMonthStartDay?: number,
): Promise<SafeToSpendResult> {
  const startDay = normalizeStartDay(budgetMonthStartDay);
  const monthKey = periodKeyOf(now, startDay);
  const { start: monthStart, end: monthEnd } = periodBounds(monthKey, startDay);
  const lookbackStart = periodBounds(
    toMonthKey(addMonths(parseMonthKey(monthKey), -RECURRING_LOOKBACK_MONTHS)),
    startDay,
  ).start;
  // GAP-116: on to the end of the quarter, like the budget page.
  const lookbackEnd = getPeriodBounds(monthStart, "QUARTERLY", startDay).end;

  const [transactions, templates, acks, plannedExpenses, categories] = await Promise.all([
    prisma.transaction.findMany({
      where: { householdId, date: { gte: lookbackStart, lt: lookbackEnd } },
      select: {
        categoryId: true,
        category: { select: { name: true } },
        type: true,
        amount: true,
        date: true,
        isRecurring: true,
        recurringTemplateId: true,
      },
    }),
    prisma.recurringTemplate.findMany({
      where: { householdId, active: true },
      select: {
        id: true,
        name: true,
        categoryId: true,
        type: true,
        amount: true,
        frequency: true,
        active: true,
        createdAt: true,
      },
    }),
    // PERF-37: only acks inside the lookback window, like the transactions.
    prisma.recurringTemplateAck.findMany({
      where: { recurringTemplate: { householdId }, periodKey: ackPeriodKeyWindow(lookbackStart) },
      select: { recurringTemplateId: true, periodKey: true },
    }),
    prisma.plannedExpense.findMany({
      where: {
        householdId,
        OR: [{ transaction: { is: null } }, { transaction: { is: { date: { gte: monthStart } } } }],
      },
      select: {
        id: true,
        name: true,
        amount: true,
        dueDate: true,
        categoryId: true,
        category: { select: { type: true } },
        transaction: { select: { date: true } },
      },
    }),
    // UX-138: the limited categories, whose unspent remainder is held back.
    prisma.budgetCategory.findMany({
      where: { householdId, type: "EXPENSE", monthlyLimit: { not: null } },
      select: { id: true, type: true, monthlyLimit: true, rolloverEnabled: true, createdAt: true },
    }),
  ]);

  const sumThisMonth = (type: "INCOME" | "EXPENSE" | "SAVINGS") =>
    transactions
      .filter((t) => t.type === type && t.date >= monthStart && t.date < monthEnd)
      .reduce((sum, t) => sum + t.amount, 0);

  const templateStatusRows = computeTemplateStatuses({
    templates,
    transactions: transactions.map((t) => ({ recurringTemplateId: t.recurringTemplateId, date: t.date })),
    acks,
    referenceDate: monthStart,
    monthEnd,
    startDay,
  });

  return computeSafeToSpend({
    transactions: transactions.map((t) => ({
      categoryId: t.categoryId,
      categoryName: t.category.name,
      type: t.type,
      amount: t.amount,
      date: t.date,
      isRecurring: t.isRecurring,
    })),
    monthStart,
    monthEnd,
    categoryLimits: categoryEnvelopes({ categories, transactions, monthStart, monthEnd, startDay }),
    incomeSoFar: sumThisMonth("INCOME"),
    expenseSoFar: sumThisMonth("EXPENSE"),
    savingsSoFar: sumThisMonth("SAVINGS"),
    templates: templateStatusRows.map((row) => ({
      id: row.template.id,
      name: row.template.name,
      categoryId: row.template.categoryId,
      type: row.template.type,
      amount: row.template.amount,
      status: row.status,
    })),
    plannedExpenses: plannedExpenses.map((p) => ({
      id: p.id,
      name: p.name,
      amount: p.amount,
      categoryId: p.categoryId,
      type: plannedItemType(p.category.type),
      status: getPlannedExpenseStatus(
        { dueDate: p.dueDate, paidAt: p.transaction?.date ?? null },
        monthStart,
        monthEnd,
      ),
    })),
  });
}

/** Just the number and its status, the small shape Home caches. */
export async function loadHouseholdSafeToSpend(
  householdId: string,
  now?: Date,
  budgetMonthStartDay?: number,
): Promise<{ amount: number; status: SafeToSpendStatus }> {
  const { safeToSpend, status } = await loadHouseholdSafeToSpendResult(householdId, now, budgetMonthStartDay);
  return { amount: safeToSpend, status };
}
