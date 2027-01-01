"use client";

// Register a shared household expense straight from Personal Budget — see
// docs/archive/PERSONAL_HOUSEHOLD_BUDGET_LINK.md and createSharedExpenseFromPersonalBudgetAction's
// doc comment (src/app/dashboard/budget/transaction-actions.ts) for why this creates a
// real household Transaction (with a mandatory split) rather than a
// PersonalTransaction: the household budget stays the one ledger of record,
// this is just an alternate place to write to it. Only rendered (see
// BudgetTabs's `sharedExpenseHouseholds` prop, personal budget page only)
// when the user belongs to at least one household with more than one
// member — nothing to split otherwise.

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { createSharedExpenseFromPersonalBudgetAction } from "@/app/dashboard/budget/transaction-actions";
import {
  checkSplitForm,
  seedShares,
  type SplitSeed,
  type SplitSeedMember,
} from "@/components/budget/split-amounts";
import { BudgetFormError, keepFormOnReset, useBudgetFormAction } from "@/components/budget/budget-form";
import { SplitEditor } from "@/components/budget/split-editor";
import { parseMonthKey, toMonthKey } from "@/lib/budget-date-utils";
import { toLocalDateKey } from "@/lib/local-date";
import { format } from "@/lib/i18n/format";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { PendingLabel } from "@/components/ui/pending-label";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import { parseMoney } from "@/lib/decimal-input";
import type { BudgetMoneyFormat } from "@/lib/currency";
import type { TemplateFrequency } from "@/lib/recurring-template-calc";

/** `defaultSplitWeight` (GAP-93) seeds a new split's shares. */
type ShareableHouseholdMember = SplitSeedMember & { displayName: string };
export type ShareableHouseholdCategory = { id: string; name: string; type: "INCOME" | "EXPENSE" | "SAVINGS" };

export type ShareableHousehold = {
  id: string;
  name: string;
  /** The signed-in user's own HouseholdMember id in this household — used
   * to default the payment to themselves. */
  currentMemberId: string;
  members: ShareableHouseholdMember[];
  categories: ShareableHouseholdCategory[];
};

/** Seeds the dialog from a shared bill's due row ("Log payment" in
 * DueRecurringWidget, src/components/budget/due-recurring-widget.tsx): the
 * household and category are fixed, the amount/split come from the
 * template, and the template id is sent along so the new transaction marks
 * the bill as logged for the period. */
export type SharedExpensePrefill = {
  householdId: string;
  templateId: string;
  categoryId: string;
  /** The template's full expected amount (not this user's share). */
  amount: number;
  description: string;
  frequency: TemplateFrequency;
  /** Per-member shares saved on the template, keyed by HouseholdMember id. */
  splits: Record<string, number>;
};

/** Mirrors TransactionDialog's defaultDateForMonth (F11) — see its doc
 * comment (src/components/budget/transaction-dialog.tsx). */
function defaultDateForMonth(monthKey: string | undefined): Date {
  const now = new Date();
  if (!monthKey || monthKey === toMonthKey(now)) return now;
  return parseMonthKey(monthKey);
}

/** The signed-in member paid the whole amount, until told otherwise — same
 * default as TransactionDialog's buildInitialPaidAmounts. */
function defaultPaidAmounts(household: ShareableHousehold | undefined, amount: string) {
  return Object.fromEntries(
    (household?.members ?? []).map((m) => [m.id, m.id === household?.currentMemberId ? amount || "0" : "0"]),
  );
}

function seededShares(household: ShareableHousehold | undefined, total: string, seed: SplitSeed = "default") {
  return seedShares(parseMoney(total) || 0, household?.members ?? [], seed);
}

function prefillSplitAmounts(prefill: SharedExpensePrefill, household: ShareableHousehold | undefined) {
  return Object.fromEntries(
    (household?.members ?? []).map((m) => [m.id, (prefill.splits[m.id] ?? 0).toFixed(2)]),
  );
}

export function LogSharedExpenseDialog({
  dict,
  households,
  monthKey,
  handle,
  prefill,
  numberFormat,
}: {
  dict: Dictionary["personalBudget"];
  /** Every household the signed-in user belongs to that has more than one
   * member — see PersonalBudgetPage's sharedExpenseHouseholds query. */
  households: ShareableHousehold[];
  /** "YYYY-MM" of the month currently being browsed — feeds a new
   * transaction's default date (F11). See TransactionDialog's identical
   * prop (src/components/budget/transaction-dialog.tsx). */
  monthKey?: string;
  // Opened through this handle by a trigger that stays in the page's own chunk, so
  // this dialog loads on first use (PERF-30, ui/lazy-dialog.tsx).
  handle: DialogHandle;
  prefill?: SharedExpensePrefill;
  /** The caller's useBudgetMoneyFormat(locale, currencyCode), for "Your share"
   * and SplitEditor's warnings (UX-15). */
  numberFormat: BudgetMoneyFormat;
}) {
  const [open, setOpen] = useState(false);
  const [householdId, setHouseholdId] = useState(prefill?.householdId ?? households[0]?.id ?? "");
  const household = households.find((h) => h.id === householdId) ?? households[0];
  const showHouseholdPicker = households.length > 1 && !prefill;

  const categoryItems = useMemo(
    () =>
      createComboboxItems(household?.categories ?? [], {
        getValue: (c: ShareableHouseholdCategory) => c.id,
        getLabel: (c: ShareableHouseholdCategory) => c.name,
      }),
    [household],
  );

  const [amount, setAmount] = useState(prefill ? String(prefill.amount) : "");
  const [date, setDate] = useState(() => toLocalDateKey(defaultDateForMonth(monthKey)));
  const [paidAmounts, setPaidAmounts] = useState<Record<string, string>>(() =>
    defaultPaidAmounts(household, prefill ? String(prefill.amount) : ""),
  );
  // See TransactionDialog's identical paidTouched.
  const [paidTouched, setPaidTouched] = useState(false);
  const [splitAmounts, setSplitAmounts] = useState<Record<string, string>>(() =>
    prefill ? prefillSplitAmounts(prefill, household) : seededShares(household, ""),
  );
  // UX-111: until a share is edited, the shares follow the amount (the
  // household's default split, GAP-93, or an even one) instead of sitting at
  // 0.00 with a mismatch error. A due bill's saved shares are the template's
  // own numbers, so they start touched and are never re-seeded.
  const [sharesTouched, setSharesTouched] = useState(!!prefill);
  // See TransactionDialog's identical splitSeed.
  const [splitSeed, setSplitSeed] = useState<SplitSeed>("default");
  // This signed-in user's own share of a prefilled due bill (F4) — never the
  // full amount above, which is the whole bill being logged. `undefined`
  // outside the "Log payment" prefill flow, where there's no single "your
  // share" to call out (the whole form is being filled from scratch).
  const myShare =
    prefill && household ? (prefill.splits[household.currentMemberId] ?? undefined) : undefined;

  // UX-183b: a missing amount or date is worded under its field in the
  // page's language (`noValidate` on the form), not by the browser.
  const req = useRequiredFields();
  const { state, formAction, pending, clearError } = useBudgetFormAction(async (prevState, formData) => {
    const result = await createSharedExpenseFromPersonalBudgetAction(prevState, formData);
    if (!result.error) {
      toast.success(format(dict.logShared.loggedToast, { household: household?.name ?? "" }));
    }
    return result;
  }, { open, close: () => setOpen(false) });

  function resetForHousehold(next: ShareableHousehold | undefined) {
    setAmount(prefill ? String(prefill.amount) : "");
    setDate(toLocalDateKey(defaultDateForMonth(monthKey)));
    setPaidAmounts(defaultPaidAmounts(next, prefill ? String(prefill.amount) : ""));
    setPaidTouched(false);
    setSplitAmounts(prefill ? prefillSplitAmounts(prefill, next) : seededShares(next, ""));
    setSharesTouched(!!prefill);
    setSplitSeed("default");
  }

  function selectHousehold(id: string) {
    setHouseholdId(id);
    resetForHousehold(households.find((h) => h.id === id));
  }

  function reseedShares(total: string, seed: SplitSeed = splitSeed) {
    setSplitAmounts(seededShares(household, total, seed));
  }

  const splitCheck = checkSplitForm(amount, splitAmounts, paidAmounts);
  const splitInvalid = splitCheck.shareMismatch || splitCheck.overpaid;

  function handleAmountChange(next: string) {
    setAmount(next);
    if (!sharesTouched) reseedShares(next);
    if (!paidTouched) setPaidAmounts(defaultPaidAmounts(household, next));
  }

  if (!household) return null;

  return (
    <Dialog
      handle={handle}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        req.clear();
        clearError();
        if (next) {
          const initial = households.find((h) => h.id === prefill?.householdId) ?? households[0];
          setHouseholdId(initial.id);
          resetForHousehold(initial);
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {prefill
              ? format(dict.logShared.paymentDialogTitle, { name: prefill.description })
              : dict.logShared.dialogTitle}
          </DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{dict.logShared.subtitle}</p>
        <form
          action={formAction}
          onSubmit={(event) =>
            void req.check(event, [
              { name: "amount", id: "shared-expense-amount", message: dict.amountRequired, numeric: true },
              { name: "date", id: "shared-expense-date", message: dict.dateRequired },
            ])
          }
          onReset={keepFormOnReset}
          onInput={req.onInput}
          noValidate
          className="flex flex-col gap-4"
        >
          <input type="hidden" name="householdId" value={household.id} />
          <input type="hidden" name="splitEnabled" value="on" />
          {prefill && (
            <>
              <input type="hidden" name="recurringTemplateId" value={prefill.templateId} />
              <input type="hidden" name="isRecurring" value="on" />
              <input type="hidden" name="recurrenceFrequency" value={prefill.frequency} />
            </>
          )}

          {showHouseholdPicker && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="shared-expense-household">{dict.logShared.householdLabel}</Label>
              <Select value={householdId} onValueChange={(v) => selectHousehold(String(v))}>
                <SelectTrigger id="shared-expense-household" className="w-full">
                  <SelectValue>
                    {(v: string) => households.find((h) => h.id === v)?.name ?? v}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {households.map((h) => (
                    <SelectItem key={h.id} value={h.id}>
                      {h.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          <div className="flex flex-col gap-2">
            <Label htmlFor="shared-expense-category">{dict.logShared.categoryLabel}</Label>
            <Combobox
              key={household.id}
              items={categoryItems}
              name="categoryId"
              defaultValue={prefill?.categoryId}
            >
              <ComboboxInputGroup>
                <ComboboxInput
                  id="shared-expense-category"
                  autoComplete="off"
                  placeholder={dict.logShared.categoryPlaceholder}
                />
                <ComboboxTrigger aria-label={dict.logShared.categoryToggleLabel} />
              </ComboboxInputGroup>
              <ComboboxContent emptyMessage={dict.logShared.categoryNoResults}>
                {(c: ShareableHouseholdCategory) => (
                  <ComboboxItem key={c.id} value={c.id}>
                    {c.name}
                  </ComboboxItem>
                )}
              </ComboboxContent>
            </Combobox>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-2">
              <Label htmlFor="shared-expense-amount">
                {/* F4: when prefilled from a due bill's "Log payment", this
                    field holds the whole bill's total (needed for the split
                    to balance below) — labelled explicitly as such so it
                    doesn't read as this user's own share. */}
                {prefill ? dict.logShared.amountLabelFull : dict.logShared.amountLabel}
              </Label>
              <DecimalInput
                id="shared-expense-amount"
                name="amount"
                enterKeyHint="next"
                value={amount}
                onChange={(e) => handleAmountChange(e.target.value)}
                aria-invalid={req.messageFor("amount") ? true : undefined}
                aria-describedby={req.messageFor("amount") ? fieldErrorId("shared-expense-amount") : undefined}
              />
              <FieldError fieldId="shared-expense-amount">{req.messageFor("amount")}</FieldError>
              {myShare !== undefined && (
                <p className="text-xs text-muted-foreground">
                  {dict.shared.yourShare}: {numberFormat.formatTyped(myShare)}
                </p>
              )}
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="shared-expense-date">{dict.logShared.dateLabel}</Label>
              <Input
                id="shared-expense-date"
                name="date"
                type="date"
                autoComplete="off"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                aria-invalid={req.messageFor("date") ? true : undefined}
                aria-describedby={req.messageFor("date") ? fieldErrorId("shared-expense-date") : undefined}
              />
              <FieldError fieldId="shared-expense-date">{req.messageFor("date")}</FieldError>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="shared-expense-description">{dict.logShared.descriptionLabel}</Label>
            <Input
              enterKeyHint="next"
              id="shared-expense-description"
              name="description"
              maxLength={200}
              autoComplete="off"
              placeholder={dict.logShared.descriptionPlaceholder}
              defaultValue={prefill?.description ?? ""}
            />
          </div>

          <div className="flex flex-col gap-3 rounded-lg border border-dashed p-3">
            <SplitEditor
              members={household.members}
              amount={amount}
              shares={splitAmounts}
              paid={paidAmounts}
              onSharesChange={(next) => {
                setSplitAmounts(next);
                setSharesTouched(true);
              }}
              onPaidChange={(next) => {
                setPaidAmounts(next);
                setPaidTouched(true);
              }}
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
              numberFormat={numberFormat}
              dict={dict.logShared}
            />
          </div>

          <BudgetFormError state={state} />
          <DialogFooter>
            <Button type="submit" disabled={pending || splitInvalid}>
              <PendingLabel pending={pending} busy={dict.logShared.saving} idle={dict.logShared.add} />
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
