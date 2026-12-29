// GAP-90: a refund is an EXPENSE row with a negative amount, so every sum
// over expenses nets it out: the category's spending goes down and Safe to
// spend goes up. Logged as income instead, it would inflate income and leave
// the category over its limit. A split refund stores its shares negated too
// (owed and paid), which reverses who owes whom (settle-up-calc.ts).
//
// People always type a positive amount and turn on "This is a refund"; only
// the actions put the sign on. Pure, so both budgets' actions, their pages,
// the dialog and the assistant's tools share one definition.

import type { ErrorKey } from "@/lib/actions/errors";

type TransactionKind = "INCOME" | "EXPENSE" | "SAVINGS";

export function isRefund(row: { type: TransactionKind; amount: number }): boolean {
  return row.type === "EXPENSE" && row.amount < 0;
}

/** A typed (positive) amount as it is stored. Subtracted rather than
 * negated: `-0` would be written and shown as "-0". */
export function storedAmount(typed: number, refund: boolean): number {
  return refund ? 0 - typed : typed;
}

/** storedAmount's reverse, for editing a saved row: a refund's amount, shares
 * and payments as they were typed, positive. Any other row comes back as it
 * is. */
export function asTyped<
  S extends { amountOwed: number; amountPaid?: number },
  T extends { amount: number; splits: S[] },
>(row: T & { splits: S[] }): T {
  if (row.amount >= 0) return row;
  return {
    ...row,
    amount: Math.abs(row.amount),
    splits: row.splits.map((s) => ({
      ...s,
      amountOwed: Math.abs(s.amountOwed),
      amountPaid: Math.abs(s.amountPaid ?? 0),
    })),
  };
}

/** Whether a saved row could be turned into a refund. Not a payment for a
 * recurring item or a planned bill: the link says that amount paid it. */
export function canBeRefund(row: { recurringTemplateId: string | null; plannedExpenseId: string | null }): boolean {
  return row.recurringTemplateId === null && row.plannedExpenseId === null;
}

/** Why a row sent as a refund can't be one, or null when it can (or isn't
 * sent as one). `repeats` covers "This repeats" and "Repeats": Safe to spend
 * reads such a row as the bill to expect next month. */
export function refundRefusal({
  refund,
  categoryType,
  repeats,
  recurringTemplateId,
  plannedExpenseId,
}: {
  refund: boolean;
  categoryType: TransactionKind;
  repeats: boolean;
  recurringTemplateId: string | null | undefined;
  plannedExpenseId: string | null | undefined;
}): ErrorKey | null {
  if (!refund) return null;
  if (categoryType !== "EXPENSE") return "refundNeedsExpenseCategory";
  if (repeats || recurringTemplateId || plannedExpenseId) return "refundPaysBill";
  return null;
}
