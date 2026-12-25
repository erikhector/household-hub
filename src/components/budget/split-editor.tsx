"use client";

// The per-member "share" + "paid" grid used by both ways of logging a split
// household expense — TransactionDialog (household budget) and
// LogSharedExpenseDialog (personal budget) — so a bill can be paid partly
// by several members (TransactionSplit.amountPaid, see its doc comment in
// schema.prisma). Before partial payments each dialog had its own copy of
// the share inputs plus a single "Paid by" select.
//
// Controlled: the parent owns the share/paid values (it resets them when the
// dialog opens or the household changes) and runs checkSplitForm itself to
// decide whether submit is allowed. This only renders the inputs, the live
// warnings, and the form fields the actions read: `splitMemberId`,
// `splitAmount` and `splitPaid`, aligned by index.

import { Button } from "@/components/ui/button";
import { DecimalInput } from "@/components/shared/decimal-input";
import { Label } from "@/components/ui/label";
import { checkSplitForm, hasDefaultSplit, type SplitSeedMember } from "@/components/budget/split-amounts";
import { format } from "@/lib/i18n/format";
import { parseMoney } from "@/lib/decimal-input";
import type { BudgetMoneyFormat } from "@/lib/currency";

export type SplitEditorDict = {
  sharesLabel: string;
  splitEvenlyButton: string;
  useDefaultSplitButton: string;
  shareColumn: string;
  paidColumn: string;
  amountAriaLabel: string;
  paidAriaLabel: string;
  sharesLeftHint: string;
  sharesOverWarning: string;
  overpaidWarning: string;
  leftDueHint: string;
};

export function SplitEditor({
  members,
  amount,
  shares,
  paid,
  onSharesChange,
  onPaidChange,
  onSplitEvenly,
  onUseDefault,
  numberFormat,
  dict,
  lastEnterKeyHint = "done",
}: {
  members: (SplitSeedMember & { displayName: string })[];
  /** The bill's total, as typed in the dialog's amount input. */
  amount: string;
  shares: Record<string, string>;
  paid: Record<string, string>;
  onSharesChange: (next: Record<string, string>) => void;
  onPaidChange: (next: Record<string, string>) => void;
  onSplitEvenly: () => void;
  /** GAP-93: re-seeds the shares from the household's default split. */
  onUseDefault: () => void;
  /** UX-15: the caller's useBudgetMoneyFormat(locale, currencyCode), so the
   * warnings read "12,50 kr" to a Swedish household rather than a bare
   * `toFixed(2)` "12.50". The inputs take "12,50" or "12.50" alike (UX-30,
   * DecimalInput), so totals are read with `parseMoney`. */
  numberFormat: BudgetMoneyFormat;
  dict: SplitEditorDict;
  /** The last field's Enter key: `next` when the form goes on below. */
  lastEnterKeyHint?: "done" | "next";
}) {
  const check = checkSplitForm(amount, shares, paid);

  return (
    <div className="flex flex-col gap-2">
      <SplitResetButtons
        label={dict.sharesLabel}
        members={members}
        onSplitEvenly={onSplitEvenly}
        onUseDefault={onUseDefault}
        splitEvenlyLabel={dict.splitEvenlyButton}
        useDefaultLabel={dict.useDefaultSplitButton}
      />
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1" />
        <span className="w-24 shrink-0">{dict.shareColumn}</span>
        <span className="w-24 shrink-0">{dict.paidColumn}</span>
      </div>
      {members.map((m, i) => (
        <div key={m.id} className="flex items-center gap-2">
          <input type="hidden" name="splitMemberId" value={m.id} />
          <span className="min-w-0 flex-1 wrap-anywhere text-sm">{m.displayName}</span>
          <DecimalInput
            name="splitAmount"
            enterKeyHint="next"
            className="w-24 shrink-0"
            value={shares[m.id] ?? "0"}
            onChange={(e) => onSharesChange({ ...shares, [m.id]: e.target.value })}
            aria-label={format(dict.amountAriaLabel, { name: m.displayName })}
          />
          <DecimalInput
            name="splitPaid"
            enterKeyHint={i === members.length - 1 ? lastEnterKeyHint : "next"}
            className="w-24 shrink-0"
            value={paid[m.id] ?? "0"}
            onChange={(e) => onPaidChange({ ...paid, [m.id]: e.target.value })}
            aria-label={format(dict.paidAriaLabel, { name: m.displayName })}
          />
        </div>
      ))}
      <ShareRemainderNote
        amount={amount}
        remainder={check.shareRemainder}
        numberFormat={numberFormat}
        leftHint={dict.sharesLeftHint}
        overWarning={dict.sharesOverWarning}
      />
      {check.overpaid && (
        <p className="text-xs text-destructive">
          {format(dict.overpaidWarning, {
            paid: numberFormat.formatTyped(check.paidTotal),
            amount: numberFormat.formatTyped(parseMoney(amount) || 0),
          })}
        </p>
      )}
      {!check.overpaid && check.leftDue > 0 && (
        <p className="text-xs text-muted-foreground">
          {format(dict.leftDueHint, { amount: numberFormat.formatTyped(check.leftDue) })}
        </p>
      )}
    </div>
  );
}

/**
 * The share grid's heading and its reset button(s), shared by SplitEditor
 * and the two share-only grids (RecurringTemplateDialog,
 * PlannedExpenseDialog). With no default split saved it's the one "Split
 * evenly" button it always was. GAP-93: once the household has a default
 * split, "Use default split" comes first (it's what the shares started
 * from) and "Split evenly" stays one tap away beside it, for the odd bill
 * that is shared down the middle. Both wrap under the label when a long
 * Swedish label doesn't fit beside it at 412 px.
 */
export function SplitResetButtons({
  label,
  members,
  onSplitEvenly,
  onUseDefault,
  splitEvenlyLabel,
  useDefaultLabel,
}: {
  label: string | undefined;
  members: SplitSeedMember[];
  onSplitEvenly: () => void;
  onUseDefault: () => void;
  splitEvenlyLabel: string | undefined;
  useDefaultLabel: string | undefined;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Label>{label}</Label>
      <div className="flex flex-wrap gap-2">
        {hasDefaultSplit(members) && (
          <Button type="button" variant="outline" size="xs" onClick={onUseDefault}>
            {useDefaultLabel}
          </Button>
        )}
        <Button type="button" variant="outline" size="xs" onClick={onSplitEvenly}>
          {splitEvenlyLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * The running "176 of 476 left to split" under a share grid, updated on
 * every keystroke, so splitting a bill by hand doesn't mean doing the
 * subtraction yourself. Still-to-split is muted rather than red: it's the
 * normal state halfway through typing, not a mistake (submit stays
 * disabled until it's 0 either way). Over-split is red, since some share
 * has to come down. Silent only at exactly 0 (see shareRemainder for why
 * a single cent still counts). Shared by SplitEditor and the two dialogs
 * with their own share-only grid (RecurringTemplateDialog,
 * PlannedExpenseDialog). The live region is always mounted so screen
 * readers announce the change, not only the first appearance.
 */
export function ShareRemainderNote({
  amount,
  remainder,
  numberFormat,
  leftHint,
  overWarning,
}: {
  /** The bill's total, as typed in the dialog's amount input. */
  amount: string;
  /** shareRemainder(amount, shares). */
  remainder: number;
  numberFormat: BudgetMoneyFormat;
  /** "{amount} of {total} left to split." */
  leftHint: string;
  /** "The shares are {amount} more than the {total} total." */
  overWarning: string;
}) {
  const total = numberFormat.formatTyped(parseMoney(amount) || 0);
  return (
    <div aria-live="polite">
      {remainder > 0 && (
        <p className="text-xs text-muted-foreground">
          {format(leftHint, { amount: numberFormat.formatTyped(remainder), total })}
        </p>
      )}
      {remainder < 0 && (
        <p className="text-xs text-destructive">
          {format(overWarning, { amount: numberFormat.formatTyped(-remainder), total })}
        </p>
      )}
    </div>
  );
}
