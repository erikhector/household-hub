// Pure period-key and status logic for recurring budget templates — see
// prisma/schema.prisma's RecurringTemplate/RecurringTemplateAck doc comments
// for the "accounted for" model. Kept dependency-free (no Prisma import) so
// it's unit-testable with plain fixtures, same convention as
// safe-to-spend-calc.ts (also in src/lib/) and
// settle-up-calc.ts (also in src/lib/). Used identically for both the
// household budget (RecurringTemplate) and the personal budget
// (PersonalRecurringTemplate) — callers just map their Prisma rows into the
// shapes below first.

import { addMonths, dateInPeriod, pad2, periodBounds, periodKeyOf, periodLabelDate, toMonthKey } from "@/lib/budget-date-utils";

/** Every cadence a recurring item can have, shortest first: what the budgets'
 * forms and assistant tools accept. */
export const TEMPLATE_FREQUENCIES = ["WEEKLY", "MONTHLY", "QUARTERLY", "YEARLY"] as const;

export type TemplateFrequency = (typeof TEMPLATE_FREQUENCIES)[number];

/**
 * ISO 8601 week number for a date: weeks start Monday, and week 1 is the
 * week containing the year's first Thursday.
 */
function getIsoWeek(date: Date): { isoYear: number; week: number } {
  // Copy and normalize to midnight UTC so DST/timezone don't shift the
  // day-of-week math below.
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  // getUTCDay(): 0 (Sun) - 6 (Sat) -> ISO 1 (Mon) - 7 (Sun).
  const isoDayOfWeek = d.getUTCDay() || 7;
  // Shift to the Thursday of this ISO week — its calendar year is the ISO
  // week-numbering year.
  d.setUTCDate(d.getUTCDate() + 4 - isoDayOfWeek);
  const isoYear = d.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86400000 + 1) / 7);
  return { isoYear, week };
}

/**
 * The period a date falls into for a given frequency, as a stable, sortable
 * string: "YYYY-MM" for MONTHLY, "YYYY-Qn" for QUARTERLY, "YYYY" for YEARLY,
 * ISO-week "YYYY-Www" for WEEKLY. Two dates share a period iff this returns the same string.
 *
 * UX-134: `startDay` is the household's budget month start day. A MONTHLY
 * period is then the budget period (25 Sep to 24 Oct is "2026-10" with day
 * 25, see budget-date-utils.ts). WEEKLY and YEARLY stay on ISO weeks and
 * calendar years: a payday doesn't move a week, and a yearly bill's year is
 * the year it is paid in.
 *
 * GAP-116: a QUARTERLY period is three budget months, so it does follow
 * `startDay`: 3 Oct and 25 Sep are both "2026-Q4" with day 25. The pages read
 * a status from the viewed period's first day, so a quarter that ignored the
 * start day would look for Q3 in October's view (it starts on 25 Sep) while
 * the bill logged on 3 Oct was Q4, and the bill would stay Due.
 */
export function getPeriodKey(date: Date, frequency: TemplateFrequency, startDay: number = 1): string {
  if (frequency === "YEARLY") return String(date.getFullYear());
  if (frequency === "MONTHLY") return periodKeyOf(date, startDay);
  if (frequency === "QUARTERLY") {
    const label = periodLabelDate(date, startDay);
    return `${label.getFullYear()}-Q${Math.floor(label.getMonth() / 3) + 1}`;
  }
  const { isoYear, week } = getIsoWeek(date);
  return `${isoYear}-W${pad2(week)}`;
}

/**
 * UX-243: the key a row is judged on in `monthKey`'s view, the same one
 * computeTemplateStatuses gets from the pages' `referenceDate` (the viewed
 * period's first day). "Mark as accounted for" and its Undo write this key,
 * so they change the row that was tapped: on 20 January a weekly item's row
 * is still on the week January starts in, not on today's.
 *
 * Without a month (the assistant tools have none) it's today's period.
 */
export function viewedPeriodKey(
  monthKey: string | undefined,
  frequency: TemplateFrequency,
  startDay: number,
  now: Date,
): string {
  return getPeriodKey(monthKey ? periodBounds(monthKey, startDay).start : now, frequency, startDay);
}

/**
 * UX-243: the date a payment logged from a row in `monthKey`'s view gets, for
 * "Log as-is" and as the Log dialog's starting date. It always has the row's
 * own key (viewedPeriodKey), or the row would stay due after the payment: a
 * MONTHLY item's due day in the viewed period, else today if the viewed
 * period is the current one and today still counts for the row, else the
 * viewed period's first day.
 *
 * Without a month (the assistant tools have none) it's today.
 */
export function recurringLogDate(
  template: { frequency: TemplateFrequency; dayOfMonth?: number | null },
  monthKey: string | undefined,
  startDay: number,
  now: Date,
): Date {
  if (!monthKey) return now;
  const { frequency, dayOfMonth } = template;
  if (frequency === "MONTHLY" && dayOfMonth) return dateInPeriod(monthKey, startDay, dayOfMonth);
  const todayCounts =
    periodKeyOf(now, startDay) === monthKey &&
    getPeriodKey(now, frequency, startDay) === viewedPeriodKey(monthKey, frequency, startDay, now);
  return todayCounts ? now : periodBounds(monthKey, startDay).start;
}

/**
 * PERF-37: the Prisma `periodKey` filter for reading recurring-template acks.
 * An ack row exists for every template and every accounted-for period,
 * forever, but computeTemplateStatuses only ever looks one up by the key of
 * the viewed period (getPeriodKey of its reference date), and the viewed
 * period is never older than the loaders' RECURRING_LOOKBACK_MONTHS window
 * (`lookbackStart` is that window's first day). So acks older than the window
 * can't change any result and aren't read.
 *
 * Keys compare as strings: "YYYY-MM" (MONTHLY) is bounded by the month of
 * `lookbackStart` (with a payday start day that is at most one month looser
 * than the period key, never tighter); "YYYY", "YYYY-Qn" and "YYYY-Www" keys
 * of the viewed period always start with a later year than the bound's year (the
 * window is a full 12 months back), so `gte` keeps them.
 */
export function ackPeriodKeyWindow(lookbackStart: Date): { gte: string } {
  return { gte: toMonthKey(lookbackStart) };
}

/**
 * The half-open local-time range `[start, end)` covering the period that
 * `getPeriodKey(date, frequency)` puts `date` in: a date `d` satisfies
 * `start <= d < end` iff it shares that period key (for dates built from
 * local components, as the rest of this file assumes). Lets a caller bound a
 * database query to the current period instead of loading a template's whole
 * history and comparing keys in JS.
 */
export function getPeriodBounds(
  date: Date,
  frequency: TemplateFrequency,
  startDay: number = 1,
): { start: Date; end: Date } {
  const y = date.getFullYear();
  const m = date.getMonth();
  const day = date.getDate();
  if (frequency === "YEARLY") return { start: new Date(y, 0, 1), end: new Date(y + 1, 0, 1) };
  if (frequency === "MONTHLY") return periodBounds(periodKeyOf(date, startDay), startDay);
  if (frequency === "QUARTERLY") {
    // From the start of the quarter's first budget month to the end of its
    // third: 25 Sep to 24 Dec for Q4 with start day 25.
    const label = periodLabelDate(date, startDay);
    const first = new Date(label.getFullYear(), Math.floor(label.getMonth() / 3) * 3, 1);
    return {
      start: periodBounds(toMonthKey(first), startDay).start,
      end: periodBounds(toMonthKey(addMonths(first, 2)), startDay).end,
    };
  }
  // ISO weeks start Monday. Built from calendar components (not +7*24h) so a
  // DST change inside the week doesn't shift the boundary off midnight.
  const daysSinceMonday = (date.getDay() + 6) % 7;
  return {
    start: new Date(y, m, day - daysSinceMonday),
    end: new Date(y, m, day - daysSinceMonday + 7),
  };
}

/**
 * A template's amount converted to its per-month equivalent, so
 * templates of every frequency can be summed on one scale (see
 * computeFixedMonthlySummary below): a WEEKLY amount is scaled by 52/12
 * weeks-per-month, a QUARTERLY one divided by 3 and a YEARLY one by 12;
 * MONTHLY passes through unchanged.
 */
export function monthlyEquivalentAmount(amount: number, frequency: TemplateFrequency): number {
  if (frequency === "WEEKLY") return (amount * 52) / 12;
  if (frequency === "QUARTERLY") return amount / 3;
  if (frequency === "YEARLY") return amount / 12;
  return amount;
}

export type FixedItemType = "INCOME" | "EXPENSE" | "SAVINGS";

export type FixedTemplateSummaryInput = {
  amount: number;
  frequency: TemplateFrequency;
  type: FixedItemType;
  active: boolean;
  /** When this template was created — see computeFixedMonthlySummary's doc
   * comment for why this gates inclusion per viewed month. */
  createdAt: Date;
};

export type FixedMonthlySummary = {
  monthlyIncome: number;
  monthlyExpense: number;
  monthlySavings: number;
};

/**
 * The "Fixed income & costs" headline numbers: every active template's
 * amount, normalized to a monthly equivalent (see monthlyEquivalentAmount)
 * and summed by type. SAVINGS is kept as its own total rather than folded
 * into income or expense — see TransactionType's doc comment in
 * schema.prisma for why it's excluded from both. A template created on or
 * after `monthEnd` is excluded too, so a past month's headline doesn't
 * inflate with templates that didn't exist yet ("not backward propagating"
 * — same createdAt cutoff as computeTemplateStatuses).
 */
export function computeFixedMonthlySummary(
  templates: FixedTemplateSummaryInput[],
  monthEnd: Date,
): FixedMonthlySummary {
  let monthlyIncome = 0;
  let monthlyExpense = 0;
  let monthlySavings = 0;

  for (const template of templates) {
    if (!template.active || template.createdAt >= monthEnd) continue;
    const monthly = monthlyEquivalentAmount(template.amount, template.frequency);
    if (template.type === "INCOME") monthlyIncome += monthly;
    else if (template.type === "EXPENSE") monthlyExpense += monthly;
    else monthlySavings += monthly;
  }

  return { monthlyIncome, monthlyExpense, monthlySavings };
}

export type RecurringMonthlyTotalsInput = {
  type: FixedItemType;
  amount: number;
  date: Date;
  recurringTemplateId: string | null;
};

export type RecurringMonthlyTotals = {
  /** "YYYY-MM" */
  month: string;
  income: number;
  expense: number;
  savings: number;
};

/**
 * How the household's logged fixed (recurring-template-linked) transactions
 * have actually trended over the last `monthsBack` months, one bucket per
 * calendar month ending at `referenceDate`'s month — always `monthsBack`
 * entries, even for months with no activity, so a trend chart gets a stable
 * x-axis. Transactions not linked to a recurring template (recurringTemplateId
 * null) are ignored: this tracks the planned/fixed side of the budget, not
 * every transaction.
 *
 * UX-134: with a `startDay` above 1 the buckets are budget periods, named
 * for the month they end in, and `referenceDate` is any date in the last one.
 */
export function computeRecurringMonthlyTotals({
  transactions,
  referenceDate,
  monthsBack,
  startDay = 1,
}: {
  transactions: RecurringMonthlyTotalsInput[];
  referenceDate: Date;
  monthsBack: number;
  startDay?: number;
}): RecurringMonthlyTotals[] {
  const months: RecurringMonthlyTotals[] = [];
  const label = periodLabelDate(referenceDate, startDay);
  for (let i = monthsBack - 1; i >= 0; i--) {
    const d = new Date(label.getFullYear(), label.getMonth() - i, 1);
    months.push({
      month: toMonthKey(d),
      income: 0,
      expense: 0,
      savings: 0,
    });
  }

  const byMonth = new Map(months.map((m) => [m.month, m]));
  for (const t of transactions) {
    if (!t.recurringTemplateId) continue;
    const key = periodKeyOf(t.date, startDay);
    const bucket = byMonth.get(key);
    if (!bucket) continue;
    if (t.type === "INCOME") bucket.income += t.amount;
    else if (t.type === "EXPENSE") bucket.expense += t.amount;
    else bucket.savings += t.amount;
  }

  return months;
}

export type RecurringBreakdownInput = {
  id: string;
  name: string;
  amount: number;
  frequency: TemplateFrequency;
  type: FixedItemType;
  active: boolean;
  /** Same cutoff as computeFixedMonthlySummary/computeTemplateStatuses. */
  createdAt: Date;
};

export type RecurringBreakdownItem = {
  id: string;
  name: string;
  /** monthlyEquivalentAmount(amount, frequency) — comparable across
   * templates of every frequency, same scale as computeFixedMonthlySummary. */
  monthlyAmount: number;
};

/**
 * Every active INCOME (or EXPENSE) template's monthly-equivalent amount, one
 * row per template, sorted largest-first — the per-item breakdown behind
 * computeFixedMonthlySummary's INCOME/EXPENSE totals, for a proportional-bar
 * visualization of what makes up the fixed budget (see
 * components/budget/category-breakdown.tsx). Shares computeFixedMonthlySummary's
 * "not backward propagating" createdAt cutoff so the two always agree on
 * which templates count for a given month.
 */
export function computeRecurringBreakdown(
  templates: RecurringBreakdownInput[],
  type: FixedItemType,
  monthEnd: Date,
): RecurringBreakdownItem[] {
  return templates
    .filter((t) => t.active && t.type === type && t.createdAt < monthEnd)
    .map((t) => ({ id: t.id, name: t.name, monthlyAmount: monthlyEquivalentAmount(t.amount, t.frequency) }))
    .sort((a, b) => b.monthlyAmount - a.monthlyAmount);
}

// Ratio of fixed monthly income below which a non-negative net counts as
// "tight" rather than "balanced" — same shape as safe-to-spend-calc.ts's
// TIGHT_THRESHOLD_RATIO, applied to the planned/fixed budget instead of
// month-to-date actuals.
const BALANCE_TIGHT_THRESHOLD_RATIO = 0.1;

export type BudgetBalanceStatus = "balanced" | "tight" | "deficit";

/**
 * Calmer three-way read on the fixed budget's net (monthlyIncome -
 * monthlyExpense), for copy/color in the UI — same idea as
 * safe-to-spend-calc.ts's SafeToSpendStatus: "deficit" once fixed costs
 * exceed fixed income, "tight" once what's left over drops under
 * BALANCE_TIGHT_THRESHOLD_RATIO of fixed income, "balanced" otherwise. With
 * no fixed income planned yet, a non-negative net reads as "balanced" rather
 * than guessing at a ratio.
 */
export function computeBudgetBalanceStatus({
  monthlyIncome,
  monthlyExpense,
}: {
  monthlyIncome: number;
  monthlyExpense: number;
}): BudgetBalanceStatus {
  const net = monthlyIncome - monthlyExpense;
  if (net < 0) return "deficit";
  if (monthlyIncome > 0 && net <= monthlyIncome * BALANCE_TIGHT_THRESHOLD_RATIO) return "tight";
  return "balanced";
}

type TemplateStatus = "posted" | "acknowledged" | "due";

export type RecurringTemplateInput = {
  id: string;
  frequency: TemplateFrequency;
  active: boolean;
  /** When this template was created — see computeTemplateStatuses's doc
   * comment for why this gates inclusion per viewed month. */
  createdAt: Date;
};

export type TemplateTransactionInput = {
  recurringTemplateId: string | null;
  date: Date;
};

export type TemplateAckInput = {
  recurringTemplateId: string;
  periodKey: string;
};

export type TemplateStatusRow<T extends RecurringTemplateInput> = {
  template: T;
  periodKey: string;
  status: TemplateStatus;
};

/**
 * For every active template that already existed by the viewed period,
 * determines this period's status: "posted" if a transaction was logged
 * from it for the current period, else "acknowledged" if it was explicitly
 * checked off without one, else unconditionally "due" — a template's period
 * always shows in that period's view regardless of day-of-month, and is
 * cleared purely by a transaction or ack. Inactive (paused) templates are
 * omitted entirely — see RecurringTemplate.active's doc comment. A template
 * created after `monthEnd` is also omitted — it shouldn't "backward
 * propagate" into a budget view of a month before it existed (see
 * RecurringTemplateInput.createdAt).
 */
export function computeTemplateStatuses<T extends RecurringTemplateInput>({
  templates,
  transactions,
  acks,
  referenceDate,
  monthEnd,
  startDay = 1,
}: {
  templates: T[];
  transactions: TemplateTransactionInput[];
  acks: TemplateAckInput[];
  referenceDate: Date;
  /** Exclusive upper bound of the viewed period (e.g. budget-date-utils.ts's
   * getMonthEnd) — a template created on or after this never shows for this
   * period. */
  monthEnd: Date;
  /** UX-134: the household's budget month start day, so a MONTHLY template
   * is "posted" by a transaction in the same budget period (and a QUARTERLY
   * one by a transaction in the same three). `referenceDate`
   * is the period's start, which sits in the period either way. */
  startDay?: number;
}): TemplateStatusRow<T>[] {
  const ackedPeriods = new Set(acks.map((a) => `${a.recurringTemplateId}:${a.periodKey}`));

  return templates
    .filter((template) => template.active && template.createdAt < monthEnd)
    .map((template) => {
      const periodKey = getPeriodKey(referenceDate, template.frequency, startDay);

      const posted = transactions.some(
        (t) =>
          t.recurringTemplateId === template.id &&
          getPeriodKey(t.date, template.frequency, startDay) === periodKey,
      );

      const status: TemplateStatus = posted
        ? "posted"
        : ackedPeriods.has(`${template.id}:${periodKey}`)
          ? "acknowledged"
          : "due";

      return { template, periodKey, status };
    });
}

/**
 * Concrete due dates for a MONTHLY template with a `dayOfMonth`, for every
 * month that overlaps [from, to] (both inclusive, compared as UTC days).
 * Used by the read-only calendar feed (GAP-3, src/lib/calendar-feed.ts),
 * the only place a template's due day has to become an actual date rather
 * than the "due on the 3rd" display hint it is everywhere else.
 *
 * A day past the end of a short month (31 in April, 29–31 in February) is
 * clamped to that month's last day, so a bill "due on the 31st" still shows
 * up once every month instead of silently skipping months — the same way
 * banks treat end-of-month standing orders.
 *
 * Works in UTC throughout: the results are emitted as floating all-day
 * dates, so the server's own time zone must not shift them.
 */
export function expandMonthlyDueDates(dayOfMonth: number, from: Date, to: Date): Date[] {
  const fromDay = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const toDay = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || fromDay > toDay) return [];

  const dates: Date[] = [];
  let year = from.getUTCFullYear();
  let month = from.getUTCMonth();
  for (;;) {
    const firstOfMonth = Date.UTC(year, month, 1);
    if (firstOfMonth > toDay) break;
    // Day 0 of the next month is the last day of this one.
    const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const due = Date.UTC(year, month, Math.min(dayOfMonth, daysInMonth));
    if (due >= fromDay && due <= toDay) dates.push(new Date(due));
    month += 1;
    if (month === 12) {
      month = 0;
      year += 1;
    }
  }
  return dates;
}
