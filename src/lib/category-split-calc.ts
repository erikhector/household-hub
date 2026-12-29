// GAP-101: the rules for moving part of an expense to another budget
// category. Pure, so both budgets' actions, their pages (whether to offer it)
// and the form's preview share one definition.

/** Whether an expense can be split by category. Not one with member shares
 * (they add up to its amount), nor a payment linked to a recurring item or a
 * planned bill (the link says that whole amount paid it). `isRecurring` rules
 * a row out on its own: it can be set without a link, and computeSafeToSpend
 * takes the latest such amount as the category's expected bill, which a split
 * would shrink. Nor a refund (GAP-90): its amount is negative, and moving
 * part of it means logging a second refund. */
export function canSplitByCategory(row: {
  type: "INCOME" | "EXPENSE" | "SAVINGS";
  amount: number;
  isRecurring: boolean;
  recurringTemplateId: string | null;
  plannedExpenseId: string | null;
  /** The personal budget has no shares and leaves this out. */
  splits?: readonly unknown[];
}): boolean {
  return (
    row.type === "EXPENSE" &&
    row.amount > 0 &&
    !row.isRecurring &&
    row.recurringTemplateId === null &&
    row.plannedExpenseId === null &&
    (row.splits?.length ?? 0) === 0
  );
}

/** `amount` divided into what moves and what stays, both whole cents so they
 * add up to it exactly. Null when either part would be nothing. */
export function divideExpense(amount: number, toMove: number): { moved: number; kept: number } | null {
  const movedCents = Math.round(toMove * 100);
  const keptCents = Math.round(amount * 100) - movedCents;
  // Written so that NaN (a blank or misread field) is null too.
  if (!(movedCents > 0 && keptCents > 0)) return null;
  return { moved: movedCents / 100, kept: keptCents / 100 };
}
