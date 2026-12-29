import type { CategoryTotal } from "@/components/budget/category-breakdown";
import type { PausedRecurringTemplateRow } from "@/components/budget/recurring-templates-panel";

// MAINT-131: the per-category totals and the paused-template rows both budget
// pages build, kept in one place so a fix to one (a new transaction type, a
// sort tie-break) can't silently miss the other. The household page
// (src/app/dashboard/budget/page.tsx) and the personal budget's position
// (src/lib/personal-budget-position.ts) each map their own rows to entries
// first; the personal side also appends the member's shares of posted
// household shared expenses, keyed `shared:<name>` so they stay their own
// rows.

type TransactionType = "INCOME" | "EXPENSE" | "SAVINGS";

/** One amount to count toward a category's total, already normalized by the
 * caller from whatever row it came from (a Transaction, a
 * PersonalTransaction, a shared share). Entries with the same `categoryId`
 * are summed into one row named by the first entry's `categoryName`. */
export type CategoryTotalEntry = {
  categoryId: string;
  categoryName: string;
  type: TransactionType;
  amount: number;
};

export type CategoryTotals = {
  incomeByCategory: CategoryTotal[];
  expenseByCategory: CategoryTotal[];
  /** Neither income nor a cost (see TransactionType's doc comment in
   * schema.prisma), so tracked separately rather than folded into either. */
  savingsByCategory: CategoryTotal[];
  income: number;
  expense: number;
  savings: number;
};

function totalsOfType(entries: readonly CategoryTotalEntry[], type: TransactionType): CategoryTotal[] {
  const totals = new Map<string, CategoryTotal>();
  for (const e of entries) {
    if (e.type !== type) continue;
    const existing = totals.get(e.categoryId);
    if (existing) {
      existing.total += e.amount;
    } else {
      totals.set(e.categoryId, { id: e.categoryId, name: e.categoryName, total: e.amount });
    }
  }
  // Largest first. Array.prototype.sort is stable, so equal totals keep the
  // order their category first appeared in.
  return [...totals.values()].sort((a, b) => b.total - a.total);
}

const sum = (rows: CategoryTotal[]) => rows.reduce((acc, c) => acc + c.total, 0);

/** Groups entries by category within each type, sorts each list by total
 * (descending) and sums each list. */
export function categoryTotals(entries: readonly CategoryTotalEntry[]): CategoryTotals {
  const incomeByCategory = totalsOfType(entries, "INCOME");
  const expenseByCategory = totalsOfType(entries, "EXPENSE");
  const savingsByCategory = totalsOfType(entries, "SAVINGS");
  return {
    incomeByCategory,
    expenseByCategory,
    savingsByCategory,
    income: sum(incomeByCategory),
    expense: sum(expenseByCategory),
    savings: sum(savingsByCategory),
  };
}

/** What went out, for each category's share of it. Not `expense`: a category
 * refunds took below zero (GAP-90) lowers that, and shares of it could pass
 * 100%. */
export function wentOutTotal(expenseByCategory: readonly CategoryTotal[]): number {
  return expenseByCategory.reduce((acc, c) => acc + Math.max(0, c.total), 0);
}

type TemplateForPausedRow = {
  id: string;
  name: string;
  active: boolean;
  categoryId: string;
  category: { name: string };
  amount: number;
  frequency: PausedRecurringTemplateRow["frequency"];
  dayOfMonth: number | null;
  splits?: readonly { householdMemberId: string; amountOwed: number }[];
};

/** The "Paused" section's rows: every inactive template, in the order given.
 * Paused templates get their own section instead of a status, since
 * "due/acknowledged/posted" is meaningless while a template isn't running.
 * `withSplits` is false on the personal budget, which has nothing to split
 * (its rows always carry `splits: []`). */
export function pausedTemplateRows(
  templates: readonly TemplateForPausedRow[],
  { withSplits }: { withSplits: boolean },
): PausedRecurringTemplateRow[] {
  return templates
    .filter((t) => !t.active)
    .map((t) => ({
      id: t.id,
      name: t.name,
      categoryId: t.categoryId,
      categoryName: t.category.name,
      amount: t.amount,
      frequency: t.frequency,
      dayOfMonth: t.dayOfMonth,
      splits: withSplits
        ? (t.splits ?? []).map((s) => ({ householdMemberId: s.householdMemberId, amountOwed: s.amountOwed }))
        : [],
    }));
}
