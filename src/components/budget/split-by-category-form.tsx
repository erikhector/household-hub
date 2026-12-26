"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { DecimalInput } from "@/components/shared/decimal-input";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { PendingLabel } from "@/components/ui/pending-label";
import { BudgetFormError, keepFormOnReset, useBudgetFormAction } from "@/components/budget/budget-form";
import { CategoryChip } from "@/components/budget/category-chip";
import type { BudgetDict } from "@/components/budget/budget-dict";
import type { CategoryRow } from "@/components/budget/category-manager";
import type { TransactionFormAction, TransactionRow } from "@/components/budget/transaction-dialog";
import { divideExpense } from "@/lib/category-split-calc";
import type { BudgetMoneyFormat } from "@/lib/currency";
import { parseMoney } from "@/lib/decimal-input";
import { format } from "@/lib/i18n/format";

/** The categories an expense can be split into: the other expense ones. */
export function splitTargets(categories: CategoryRow[], currentCategoryId: string): CategoryRow[] {
  return categories.filter((c) => c.type === "EXPENSE" && c.id !== currentCategoryId);
}

/**
 * GAP-101: "Split by category", the edit sheet's second view. Moves part of
 * a saved expense to another category as an expense of its own, so the total
 * is unchanged. Shown in the same dialog instead of one stacked on top.
 */
export function SplitByCategoryForm({
  dict,
  transaction,
  categories,
  action,
  onSplit,
  onBack,
  numberFormat,
}: {
  dict: BudgetDict;
  transaction: TransactionRow;
  categories: CategoryRow[];
  /** splitTransactionAction or splitPersonalTransactionAction. */
  action: TransactionFormAction;
  /** Closes the dialog. */
  onSplit: () => void;
  onBack: () => void;
  numberFormat: BudgetMoneyFormat;
}) {
  const t = dict.splitByCategory;
  const [amount, setAmount] = useState("");
  const amountRef = useRef<HTMLInputElement>(null);
  // As when adding a transaction (UX-109): the view exists to type this.
  // MAINT-139: from the top. The edit form's button sits at its end, and its
  // scroll carried over to this view: focusing then scrolled only as far as
  // putting the field at the sheet's top edge, under the grabber, with the
  // hint and the label out of sight.
  useEffect(() => {
    amountRef.current?.closest('[data-slot="dialog-body"]')?.scrollTo({ top: 0, behavior: "instant" });
    amountRef.current?.focus({ preventScroll: true });
  }, []);

  const targets = splitTargets(categories, transaction.categoryId);
  const currentName = categories.find((c) => c.id === transaction.categoryId)?.name ?? "";
  const divided = divideExpense(transaction.amount, parseMoney(amount));

  const req = useRequiredFields();
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    req.check(event, [
      {
        name: "amount",
        id: "split-amount",
        message: dict.amountRequired,
        numeric: true,
        // A format problem ("1,200") is left to the action, which words it.
        invalid: (value) =>
          Number.isNaN(parseMoney(value)) || divideExpense(transaction.amount, parseMoney(value))
            ? undefined
            : format(t.amountRange, { amount: numberFormat.formatTyped(transaction.amount) }),
      },
      { name: "categoryId", id: "split-category-first", message: dict.categoryRequired },
    ]);
  }

  const { state, formAction, pending } = useBudgetFormAction(
    async (prevState, formData) => {
      const result = await action(prevState, formData);
      if (!result.error) {
        toast.success(
          format(t.movedToast, {
            amount: numberFormat.format(parseMoney(String(formData.get("amount")))),
            category: targets.find((c) => c.id === formData.get("categoryId"))?.name ?? "",
          }),
        );
        // Here rather than as `close`, which leaves a sheet opened since
        // alone: this row's edit sheet would still hold the amount from
        // before the split, and saving it would bring the moved money back.
        onSplit();
      }
      return result;
    },
    { open: true, close: () => {} },
  );

  return (
    <form
      action={formAction}
      onSubmit={onSubmit}
      onReset={keepFormOnReset}
      onInput={req.onInput}
      noValidate
      className="flex flex-col gap-4"
    >
      <input type="hidden" name="id" value={transaction.id} />
      <p className="text-sm text-muted-foreground">{t.hint}</p>
      <div className="flex flex-col gap-2">
        <Label htmlFor="split-amount">{t.amountLabel}</Label>
        <DecimalInput
          id="split-amount"
          ref={amountRef}
          name="amount"
          enterKeyHint="done"
          // A refused amount takes focus again, maybe from far down the
          // chips. Room for the label and the grabber's tap area above it.
          className="scroll-mt-9"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          aria-invalid={req.messageFor("amount") ? true : undefined}
          aria-describedby={req.messageFor("amount") ? fieldErrorId("split-amount") : "split-amount-stays"}
        />
        <FieldError fieldId="split-amount">{req.messageFor("amount")}</FieldError>
        <p id="split-amount-stays" className="text-sm text-muted-foreground tabular-nums">
          {/* formatTyped: shown even with amounts hidden, like the split
              editor's lines, since it says what the field above does. */}
          {format(t.stays, {
            amount: numberFormat.formatTyped(divided?.kept ?? transaction.amount),
            category: currentName,
          })}
        </p>
      </div>
      <fieldset className="flex min-w-0 flex-col gap-3">
        <legend className="mb-2 text-sm font-medium">{t.categoryLabel}</legend>
        <div className="flex flex-wrap gap-2">
          {targets.map((c, index) => (
            <CategoryChip
              key={c.id}
              label={c.name}
              value={c.id}
              id={index === 0 ? "split-category-first" : undefined}
              aria-invalid={req.messageFor("categoryId") ? true : undefined}
              aria-describedby={req.messageFor("categoryId") ? fieldErrorId("split-category") : undefined}
            />
          ))}
        </div>
        <FieldError fieldId="split-category">{req.messageFor("categoryId")}</FieldError>
      </fieldset>
      <BudgetFormError state={state} />
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={onBack}>
          {t.back}
        </Button>
        <Button type="submit" disabled={pending}>
          <PendingLabel pending={pending} busy={dict.saving} idle={t.submit} />
        </Button>
      </DialogFooter>
    </form>
  );
}
