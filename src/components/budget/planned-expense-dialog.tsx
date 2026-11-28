"use client";

import { useActionState, useMemo, useState, type FormEvent, type RefObject } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { DecimalInput } from "@/components/shared/decimal-input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  type DialogHandle,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxInputGroup,
  ComboboxItem,
  ComboboxTrigger,
  createComboboxItems,
} from "@/components/ui/combobox";
import { seedShares, shareRemainder, type SplitSeed } from "@/components/budget/split-amounts";
import { ShareRemainderNote, SplitResetButtons } from "@/components/budget/split-editor";
import { useKeptFormValues } from "@/components/shared/use-kept-form-values";
import { todayLocalDateKey } from "@/lib/local-date";
import { format } from "@/lib/i18n/format";
import type { ActionState } from "@/lib/actions/auth";
import { plannedTexts, type BudgetDict } from "@/components/budget/budget-dict";
import type { CategoryRow } from "@/components/budget/category-manager";
import type { MemberOption } from "@/components/budget/transaction-dialog";
import type { PlannedExpenseRow } from "@/components/budget/planned-expenses-panel";
import type { PlannedItemType } from "@/lib/planned-expense-calc";
import { PendingLabel } from "@/components/ui/pending-label";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import { parseMoney } from "@/lib/decimal-input";

// createPlannedExpenseAction / updatePlannedExpenseAction
// (src/app/dashboard/budget/planned-expense-actions.ts), or the personal
// budget's createPersonalPlannedExpenseAction /
// updatePersonalPlannedExpenseAction
// (src/app/dashboard/personal-budget/planned-expense-actions.ts).
export type PlannedExpenseFormAction = (
  prevState: ActionState,
  formData: FormData,
) => Promise<ActionState>;

const initialState: ActionState = {};

/** A saved due date back into the date input. Due dates are calendar days
 * stored at UTC noon (planned-expense-actions.ts's parseDueDate), so the UTC
 * date is the day the user picked, in any time zone. */
function dueDateInputValue(dueDate: Date): string {
  return dueDate.toISOString().slice(0, 10);
}

function buildInitialSplitAmounts(
  bill: PlannedExpenseRow | undefined,
  members: MemberOption[],
): Record<string, string> {
  if (bill && bill.splits.length > 0) {
    const byMember = new Map(bill.splits.map((s) => [s.householdMemberId, s.amountOwed]));
    return Object.fromEntries(members.map((m) => [m.id, (byMember.get(m.id) ?? 0).toFixed(2)]));
  }
  return seedShares(bill?.amount ?? 0, members);
}

// Add or edit a planned bill (BUDGET-8). Modelled on RecurringTemplateDialog,
// including its share-only split section: nothing is paid yet, so there's no
// "Paid" column (SplitEditor's) to fill in. Who paid is recorded later, on
// the transaction "Log payment" creates. Serves the personal budget too,
// where `members` is empty, so the split section never shows, and planned
// income (`kind`), which is never split either.
export function PlannedExpenseDialog({
  dict,
  kind,
  categories,
  members,
  handle,
  finalFocus,
  bill,
  createAction,
  updateAction,
  numberFormat,
}: {
  /** dict.budget or dict.personalBudget. */
  dict: BudgetDict;
  /** A bill or planned income: picks the texts. */
  kind: PlannedItemType;
  /** Categories of `kind` only — the actions reject savings, and the
   * category is what makes an item a bill or income. */
  categories: CategoryRow[];
  /** Every member of the household; the split section only shows with more
   * than one, like RecurringTemplateDialog's. */
  members: MemberOption[];
  // Opened through this handle by a trigger that stays in the page's own chunk, so
  // this dialog loads on first use (PERF-30, ui/lazy-dialog.tsx).
  handle: DialogHandle;
  /** Where focus goes on close when opened through `handle` alone (no
   * trigger to return to): the menu button it was opened from. */
  finalFocus?: RefObject<HTMLElement | null>;
  bill?: PlannedExpenseRow;
  createAction: PlannedExpenseFormAction;
  updateAction: PlannedExpenseFormAction;
  /** createMoneyFormat(locale, currencyCode), for the split mismatch line. */
  numberFormat: Intl.NumberFormat;
}) {
  const t = plannedTexts(dict, kind);
  const isEdit = !!bill;
  const canSplit = members.length > 1;
  const [open, setOpen] = useState(false);
  const categoryItems = useMemo(
    () =>
      createComboboxItems(categories, {
        getValue: (c: CategoryRow) => c.id,
        getLabel: (c: CategoryRow) => c.name,
      }),
    [categories],
  );
  const [amount, setAmount] = useState(bill ? String(bill.amount) : "");
  const [dueDate, setDueDate] = useState(() => (bill ? dueDateInputValue(bill.dueDate) : todayLocalDateKey()));
  const [splitEnabled, setSplitEnabled] = useState(canSplit && !!bill && bill.splits.length > 0);
  const [splitAmounts, setSplitAmounts] = useState<Record<string, string>>(() =>
    buildInitialSplitAmounts(bill, members),
  );
  // Until the user edits a share, the shares follow the amount (the
  // household's default split, GAP-93, or an even one), so ticking "Split
  // this bill" before typing the amount doesn't leave every share at 0.
  const [sharesTouched, setSharesTouched] = useState(false);
  // See TransactionDialog's identical splitSeed.
  const [splitSeed, setSplitSeed] = useState<SplitSeed>("default");
  // UX-13: name and category are the uncontrolled fields, so they're the
  // ones a save the server turns down would otherwise wipe (the rest are
  // controlled and survive the form reset on their own).
  const kept = useKeptFormValues(["name", "categoryId"]);
  // UX-183b: a missing name, category, amount or due date is worded under
  // its field in the page's language (`noValidate` on the form), not by the
  // browser. UX-207 added category, as in TransactionDialog.
  const req = useRequiredFields();
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    const blocked = req.check(event, [
      { name: "name", id: "pe-name", message: dict.nameRequired },
      { name: "categoryId", id: "pe-category", message: dict.categoryRequired },
      { name: "amount", id: "pe-amount", message: dict.amountRequired, numeric: true },
      { name: "dueDate", id: "pe-due-date", message: dict.dateRequired },
    ]);
    if (!blocked) kept.onSubmit(event);
  }
  const [state, formAction, pending] = useActionState(async (
    prevState: ActionState,
    formData: FormData,
  ) => {
    const action = isEdit ? updateAction : createAction;
    const result = await action(prevState, formData);
    if (!result.error) {
      setOpen(false);
      toast.success(format(t.savedToast, { name: String(formData.get("name") ?? "") }));
    }
    return result;
  }, initialState);

  function reseedShares(total: string, seed: SplitSeed = splitSeed) {
    setSplitAmounts(seedShares(parseMoney(total) || 0, members, seed));
  }

  // The "Add planned bill" dialog is one instance reused across opens, so
  // its controlled fields are reset on every open (RecurringTemplateDialog's
  // resetForTemplate does the same).
  function resetForBill() {
    setAmount(bill ? String(bill.amount) : "");
    setDueDate(bill ? dueDateInputValue(bill.dueDate) : todayLocalDateKey());
    setSplitEnabled(canSplit && !!bill && bill.splits.length > 0);
    setSplitAmounts(buildInitialSplitAmounts(bill, members));
    setSharesTouched(!!bill && bill.splits.length > 0);
    setSplitSeed("default");
    kept.reset();
    req.clear();
  }

  function handleAmountChange(next: string) {
    setAmount(next);
    if (!sharesTouched) reseedShares(next);
  }

  const splitRemainder = shareRemainder(amount, splitAmounts);
  const splitMismatch = splitEnabled && splitRemainder !== 0;

  return (
    <Dialog
      handle={handle}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) resetForBill();
      }}
    >
      <DialogContent finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>{isEdit ? t.editDialogTitle : t.addDialogTitle}</DialogTitle>
        </DialogHeader>
        <form action={formAction} onSubmit={onSubmit} onInput={req.onInput} noValidate className="flex flex-col gap-4">
          {isEdit && <input type="hidden" name="id" value={bill.id} />}
          <div className="flex flex-col gap-2">
            <Label htmlFor="pe-name">{t.nameLabel}</Label>
            <Input
              enterKeyHint="done"
              id="pe-name"
              name="name"
              maxLength={100}
              aria-invalid={req.messageFor("name") ? true : undefined}
              aria-describedby={req.messageFor("name") ? fieldErrorId("pe-name") : undefined}
              autoComplete="off"
              placeholder={t.namePlaceholder}
              defaultValue={kept.values.name ?? bill?.name}
            />
            <FieldError fieldId="pe-name">{req.messageFor("name")}</FieldError>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="pe-category">{t.categoryLabel}</Label>
            <Combobox
              items={categoryItems}
              name="categoryId"
              defaultValue={kept.values.categoryId ?? bill?.categoryId}
              // Typing in the input doesn't carry the field's `name`, so
              // picking a category clears its error by hand.
              onValueChange={() => req.clearField("categoryId")}
            >
              <ComboboxInputGroup aria-invalid={req.messageFor("categoryId") ? true : undefined}>
                <ComboboxInput
                  id="pe-category"
                  placeholder={dict.categoryPlaceholder}
                  aria-invalid={req.messageFor("categoryId") ? true : undefined}
                  aria-describedby={req.messageFor("categoryId") ? fieldErrorId("pe-category") : undefined}
                />
                <ComboboxTrigger aria-label={dict.categoryToggleLabel} />
              </ComboboxInputGroup>
              <ComboboxContent emptyMessage={dict.categoryNoResults}>
                {(c: CategoryRow) => (
                  <ComboboxItem key={c.id} value={c.id}>
                    {c.name}
                  </ComboboxItem>
                )}
              </ComboboxContent>
            </Combobox>
            <FieldError fieldId="pe-category">{req.messageFor("categoryId")}</FieldError>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-2">
              <Label htmlFor="pe-amount">{t.amountLabel}</Label>
              <DecimalInput
                id="pe-amount"
                name="amount"
                value={amount}
                onChange={(e) => handleAmountChange(e.target.value)}
                aria-invalid={req.messageFor("amount") ? true : undefined}
                aria-describedby={req.messageFor("amount") ? fieldErrorId("pe-amount") : undefined}
              />
              <FieldError fieldId="pe-amount">{req.messageFor("amount")}</FieldError>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="pe-due-date">{t.dueDateLabel}</Label>
              <Input
                id="pe-due-date"
                name="dueDate"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                aria-invalid={req.messageFor("dueDate") ? true : undefined}
                aria-describedby={req.messageFor("dueDate") ? fieldErrorId("pe-due-date") : undefined}
              />
              <FieldError fieldId="pe-due-date">{req.messageFor("dueDate")}</FieldError>
            </div>
          </div>
          {canSplit && (
            <div className="flex flex-col gap-3 rounded-lg border border-dashed p-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <Checkbox
                  name="splitEnabled"
                  checked={splitEnabled}
                  onChange={(e) => setSplitEnabled(e.target.checked)}
                />
                {t.splitLabel}
              </label>
              {splitEnabled && (
                <div className="flex flex-col gap-3">
                  <SplitResetButtons
                    label={t.sharesLabel}
                    members={members}
                    onSplitEvenly={() => {
                      setSplitSeed("even");
                      reseedShares(amount, "even");
                      setSharesTouched(false);
                    }}
                    onUseDefault={() => {
                      setSplitSeed("default");
                      reseedShares(amount, "default");
                      setSharesTouched(false);
                    }}
                    splitEvenlyLabel={t.splitEvenly}
                    useDefaultLabel={t.useDefaultSplit}
                  />
                  <div className="flex flex-col gap-2">
                    {members.map((m) => (
                      <div key={m.id} className="flex items-center gap-2">
                        <input type="hidden" name="splitMemberId" value={m.id} />
                        <span className="min-w-0 flex-1 truncate text-sm" title={m.displayName}>
                          {m.displayName}
                        </span>
                        <DecimalInput
                          name="splitAmount"
                          className="w-24 shrink-0"
                          value={splitAmounts[m.id] ?? "0"}
                          onChange={(e) => {
                            setSplitAmounts((prev) => ({ ...prev, [m.id]: e.target.value }));
                            setSharesTouched(true);
                          }}
                          aria-label={t.shareAriaLabel && format(t.shareAriaLabel, { name: m.displayName })}
                        />
                      </div>
                    ))}
                  </div>
                  {t.sharesLeftHint && t.sharesOverWarning && (
                    <ShareRemainderNote
                      amount={amount}
                      remainder={splitRemainder}
                      numberFormat={numberFormat}
                      leftHint={t.sharesLeftHint}
                      overWarning={t.sharesOverWarning}
                    />
                  )}
                </div>
              )}
            </div>
          )}
          {state.error && (
            <p role="alert" className="text-sm text-destructive">
              {state.error}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={pending || splitMismatch}>
              <PendingLabel pending={pending} busy={t.saving} idle={t.save} />
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
