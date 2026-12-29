// "{Month} at a glance" (budget redesign, Oct 2026): the month so far against
// the month before, for the budget Overview's quick comparison. Pure, so it's
// unit-tested without Prisma, like safe-to-spend-calc.ts; both budget pages
// feed it their own transactions (the personal page adds the user's share of
// shared household bills, as its totals do).
//
// The comparison is like for like: while the viewed month is still running,
// the previous month is cut at the same day of its period (day 12 against
// day 12), since a month twelve days in would otherwise always look cheap
// against a whole one.

import { usualFor } from "@/lib/chart-calc";
import { addMonths, parseMonthKey, periodKeyOf, toMonthKey } from "@/lib/budget-date-utils";

export type MonthTotals = { income: number; expense: number; savings: number; left: number };

export type ComparisonEntry = { type: "INCOME" | "EXPENSE" | "SAVINGS"; amount: number; date: Date };

const DAY = 24 * 60 * 60 * 1000;

/** Income, expenses, savings and what's left of the income after both. */
export function totalsOf(entries: { type: ComparisonEntry["type"]; amount: number }[]): MonthTotals {
  let income = 0;
  let expense = 0;
  let savings = 0;
  for (const e of entries) {
    if (e.type === "INCOME") income += e.amount;
    else if (e.type === "EXPENSE") expense += e.amount;
    else savings += e.amount;
  }
  return { income, expense, savings, left: income - expense - savings };
}

// --- Income vs expenses (GAP-98) --------------------------------------------

/** How many months the Insights card "Income vs expenses" covers. */
const INCOME_VS_EXPENSES_MONTHS = 6;

/** The first of the `months` month keys ending at `monthKey`. */
export function firstMonthOf(monthKey: string, months: number = INCOME_VS_EXPENSES_MONTHS): string {
  return toMonthKey(addMonths(parseMonthKey(monthKey), -(months - 1)));
}

export type MonthlyTotals = MonthTotals & { month: string };

/** Each month's totals, oldest first, for the `months` budget months ending
 * at `monthKey`. A month runs from `startDay` (UX-134), as everywhere on the
 * budget pages; one with nothing logged is there with zeros, and an entry
 * outside the window is ignored. */
export function monthlyTotalsOf(
  entries: ComparisonEntry[],
  { monthKey, startDay, months = INCOME_VS_EXPENSES_MONTHS }: { monthKey: string; startDay: number; months?: number },
): MonthlyTotals[] {
  const first = parseMonthKey(firstMonthOf(monthKey, months));
  const byMonth = new Map<string, ComparisonEntry[]>(
    Array.from({ length: months }, (_, i) => [toMonthKey(addMonths(first, i)), []]),
  );
  for (const entry of entries) byMonth.get(periodKeyOf(entry.date, startDay))?.push(entry);
  return [...byMonth].map(([month, monthEntries]) => ({ month, ...totalsOf(monthEntries) }));
}

/** Whether at least two months have income or expenses: one alone is
 * nothing to compare. Savings don't count, since the card draws none. */
export function hasMonthsToCompare(points: MonthTotals[]): boolean {
  return points.filter((p) => p.income !== 0 || p.expense !== 0).length >= 2;
}

/** Where to cut the previous period so it covers as many days as the
 * current one has so far. `partial` is false for a month that's over (or
 * not started), which is compared with the whole previous month. */
export function previousCutoff({
  current,
  previous,
  today,
}: {
  current: { start: Date; end: Date };
  previous: { start: Date; end: Date };
  today: Date;
}): { end: Date; partial: boolean } {
  if (today < current.start || today >= current.end) return { end: previous.end, partial: false };
  // Days of the current period so far, today included.
  const daysSoFar = Math.floor((today.getTime() - current.start.getTime()) / DAY) + 1;
  const cut = new Date(previous.start.getTime() + daysSoFar * DAY);
  return cut >= previous.end ? { end: previous.end, partial: false } : { end: cut, partial: true };
}

export type Change = { direction: "more" | "less" | "same" | "new"; percent: number };

/** How `current` compares with `previous`, in whole percent. Within ±5% is
 * "same"; something from nothing is "new" (no percentage to give). Never more
 * than 100% less, which only refunds (GAP-90) could make it. */
export function changeOf(current: number, previous: number): Change {
  if (previous === 0) return current === 0 ? { direction: "same", percent: 0 } : { direction: "new", percent: 0 };
  const percent = Math.max(-100, Math.round(((current - previous) / Math.abs(previous)) * 100));
  if (Math.abs(percent) < 5) return { direction: "same", percent: Math.abs(percent) };
  return { direction: percent > 0 ? "more" : "less", percent: Math.abs(percent) };
}

export type AmountChange = { direction: "more" | "less" | "same"; amount: number };

/** How `current` compares with `previous` as an amount, for "left over":
 * a balance that can sit near zero or go negative, where a percentage
 * blows up (100 → 5 000 read "4900% more") or flips sign meaninglessly.
 * Within 5% of the larger of the two counts as "same", as in changeOf. */
export function amountChangeOf(current: number, previous: number): AmountChange {
  const diff = current - previous;
  const scale = Math.max(Math.abs(current), Math.abs(previous));
  if (scale === 0 || Math.abs(diff) < scale * 0.05) return { direction: "same", amount: Math.abs(diff) };
  return { direction: diff > 0 ? "more" : "less", amount: Math.abs(diff) };
}

export type StandOut = { name: string; direction: "more" | "less"; percent: number };

/** "What stands out": the expense category furthest above its usual and the
 * one furthest below it (usualFor, so a change under 10% never makes it,
 * and a running month is compared up to the same day), biggest first. At
 * most `limit` of them. */
export function standOuts(rows: { name: string; history?: number[]; historySoFar?: number[] }[], limit = 2): StandOut[] {
  const moves: StandOut[] = [];
  for (const row of rows) {
    const usual = usualFor(row);
    if (usual && usual.direction !== "same") moves.push({ name: row.name, direction: usual.direction, percent: usual.percent });
  }
  const top = (direction: StandOut["direction"]) =>
    moves.filter((m) => m.direction === direction).sort((a, b) => b.percent - a.percent)[0];
  return [top("more"), top("less")]
    .filter((m): m is StandOut => m !== undefined)
    .sort((a, b) => b.percent - a.percent)
    .slice(0, limit);
}
