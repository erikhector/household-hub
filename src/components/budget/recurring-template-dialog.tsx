"use client";

import { useActionState, useMemo, useState, type FormEvent, type RefObject } from "react";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { seedShares, shareRemainder, type SplitSeed } from "@/components/budget/split-amounts";
import { ShareRemainderNote, SplitResetButtons } from "@/components/budget/split-editor";
import { format } from "@/lib/i18n/format";
import type { ActionState } from "@/lib/actions/auth";
import type { BudgetDict } from "@/components/budget/budget-dict";
import type { CategoryRow } from "@/components/budget/category-manager";
import type { MemberOption } from "@/components/budget/transaction-dialog";
import { PendingLabel } from "@/components/ui/pending-label";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import { useKeptFormValues } from "@/components/shared/use-kept-form-values";
import { parseMoney } from "@/lib/decimal-input";

// Shared by both createRecurringTemplateAction/updateRecurringTemplateAction
// (household) and createPersonalRecurringTemplateAction/
// updatePersonalRecurringTemplateAction (personal) — see
// TransactionFormAction's identical doc comment
// (src/components/budget/transaction-dialog.tsx).
export type RecurringTemplateFormAction = (
  prevState: ActionState,
  formData: FormData,
) => Promise<ActionState>;

type RecurringTemplateSplitRow = { householdMemberId: string; amountOwed: number };

export type RecurringTemplateRow = {
  id: string;
  name: string;
  categoryId: string;
  amount: number;
  frequency: "WEEKLY" | "MONTHLY" | "YEARLY";
  dayOfMonth: number | null;
  // Opt-in split of this template's expected cost among household members —
  // see prisma/schema.prisma's RecurringTemplateSplit doc comment. Empty for
  // every template that hasn't opted in, same as TransactionRow.splits.
  splits: RecurringTemplateSplitRow[];
};

const initialState: ActionState = {};

function buildInitialSplitAmounts(
  template: RecurringTemplateRow | undefined,
  members: MemberOption[],
): Record<string, string> {
  if (template && template.splits.length > 0) {
    const byMember = new Map(template.splits.map((s) => [s.householdMemberId, s.amountOwed]));
    return Object.fromEntries(members.map((m) => [m.id, (byMember.get(m.id) ?? 0).toFixed(2)]));
  }
  return seedShares(template?.amount ?? 0, members);
}

export function RecurringTemplateDialog({
  dict,
  categories,
  members,
  handle,
  finalFocus,
  template,
  createAction,
  updateAction,
  numberFormat,
}: {
  dict: BudgetDict;
  categories: CategoryRow[];
  /** Every member of the active household — the split UI is only offered
   * (and rendered) when there's more than one, mirroring TransactionDialog's
   * split section. Optional/defaulted to empty so the personal budget page
   * (which has no members at all, BUDGET-2) simply never sees the split
   * section, the same way a genuinely single-member household wouldn't. */
  members?: MemberOption[];
  // Opened through this handle by a trigger that stays in the page's own chunk, so
  // this dialog loads on first use (PERF-30, ui/lazy-dialog.tsx).
  handle: DialogHandle;
  /** Where focus goes on close when opened through `handle` alone (no
   * trigger to return to): the menu button it was opened from. */
  finalFocus?: RefObject<HTMLElement | null>;
  template?: RecurringTemplateRow;
  /** createRecurringTemplateAction/updateRecurringTemplateAction (household)
   * or createPersonalRecurringTemplateAction/updatePersonalRecurringTemplateAction
   * (personal) — see RecurringTemplateFormAction's doc comment. */
  createAction: RecurringTemplateFormAction;
  updateAction: RecurringTemplateFormAction;
  /** The caller's createMoneyFormat(locale, currencyCode), for the split
   * mismatch warning (UX-15). */
  numberFormat: Intl.NumberFormat;
}) {
  const isEdit = !!template;
  const memberOptions = members ?? [];
  const canSplit = memberOptions.length > 1;
  const [open, setOpen] = useState(false);
  const categoryItems = useMemo(
    () =>
      createComboboxItems(categories, {
        getValue: (c: CategoryRow) => c.id,
        getLabel: (c: CategoryRow) => c.name,
      }),
    [categories],
  );
  const [amount, setAmount] = useState(template ? String(template.amount) : "");
  const [splitEnabled, setSplitEnabled] = useState(
    canSplit && !!template && template.splits.length > 0,
  );
  const [splitAmounts, setSplitAmounts] = useState<Record<string, string>>(() =>
    buildInitialSplitAmounts(template, memberOptions),
  );
  // GAP-93 (UX-111's pattern, as in PlannedExpenseDialog): until a share is
  // edited, a new template's shares follow the amount, from the household's
  // default split (or an even one after "Split evenly"), since the
  // template's split is what every expense logged from it inherits. A saved
  // template's split is its own numbers, so it starts touched.
  const [sharesTouched, setSharesTouched] = useState(() => !!template && template.splits.length > 0);
  const [splitSeed, setSplitSeed] = useState<SplitSeed>("default");
  // UX-207 (UX-13's pattern): name and due day are the uncontrolled native
  // inputs, so they're the ones a save the server turns down would
  // otherwise wipe. Amount and the splits are controlled, and the category
  // Combobox and frequency Select hold their own state, which a form reset
  // doesn't touch.
  const kept = useKeptFormValues(["name", "dayOfMonth"]);
  // UX-183b: a missing name, category or amount is worded under its field
  // in the page's language (`noValidate` on the form), not by the browser.
  // UX-207: category is checked here too, as in TransactionDialog, so its
  // error sits under the field instead of coming back from the server at
  // the foot of the sheet.
  const req = useRequiredFields();
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    const blocked = req.check(event, [
      { name: "name", id: "rt-name", message: dict.nameRequired },
      { name: "categoryId", id: "rt-category", message: dict.categoryRequired },
      { name: "amount", id: "rt-amount", message: dict.amountRequired, numeric: true },
    ]);
    if (!blocked) kept.onSubmit(event);
  }
  const [state, formAction, pending] = useActionState(async (
    prevState: ActionState,
    formData: FormData,
  ) => {
    const action = isEdit ? updateAction : createAction;
    const result = await action(prevState, formData);
    if (!result.error) setOpen(false);
    return result;
  }, initialState);

  function reseedShares(total: string, seed: SplitSeed = splitSeed) {
    setSplitAmounts(seedShares(parseMoney(total) || 0, memberOptions, seed));
  }

  function handleAmountChange(next: string) {
    setAmount(next);
    if (!sharesTouched) reseedShares(next);
  }

  // Reruns on every open, not just mount — the "Add recurring item" trigger
  // is one persistent dialog instance reused across repeat add-then-close
  // cycles (unlike an edit dialog, which is remounted per row), so its
  // amount/split state needs resetting each time it reopens. Mirrors
  // TransactionDialog's resetForTransaction.
  function resetForTemplate() {
    setAmount(template ? String(template.amount) : "");
    setSplitEnabled(canSplit && !!template && template.splits.length > 0);
    setSplitAmounts(buildInitialSplitAmounts(template, memberOptions));
    setSharesTouched(!!template && template.splits.length > 0);
    setSplitSeed("default");
    kept.reset();
    req.clear();
  }

  const splitRemainder = shareRemainder(amount, splitAmounts);
  const splitMismatch = splitEnabled && splitRemainder !== 0;

  return (
    <Dialog
      handle={handle}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) resetForTemplate();
      }}
    >
      <DialogContent finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>
            {isEdit ? dict.recurring.editDialogTitle : dict.recurring.addDialogTitle}
          </DialogTitle>
        </DialogHeader>
        <form action={formAction} onSubmit={onSubmit} onInput={req.onInput} noValidate className="flex flex-col gap-4">
          {isEdit && <input type="hidden" name="id" value={template.id} />}
          <div className="flex flex-col gap-2">
            <Label htmlFor="rt-name">{dict.recurring.nameLabel}</Label>
            <Input
              id="rt-name"
              name="name"
              maxLength={120}
              aria-invalid={req.messageFor("name") ? true : undefined}
              aria-describedby={req.messageFor("name") ? fieldErrorId("rt-name") : undefined}
              autoComplete="off"
              enterKeyHint="next"
              placeholder={dict.recurring.namePlaceholder}
              defaultValue={kept.values.name ?? template?.name}
            />
            <FieldError fieldId="rt-name">{req.messageFor("name")}</FieldError>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="rt-category">{dict.categoryLabel}</Label>
            <Combobox
              items={categoryItems}
              name="categoryId"
              defaultValue={template?.categoryId}
              // Typing in the input doesn't carry the field's `name`, so
              // picking a category clears its error by hand.
              onValueChange={() => req.clearField("categoryId")}
            >
              <ComboboxInputGroup aria-invalid={req.messageFor("categoryId") ? true : undefined}>
                <ComboboxInput
                  id="rt-category"
                  autoComplete="off"
                  placeholder={dict.categoryPlaceholder}
                  aria-invalid={req.messageFor("categoryId") ? true : undefined}
                  aria-describedby={req.messageFor("categoryId") ? fieldErrorId("rt-category") : undefined}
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
            <FieldError fieldId="rt-category">{req.messageFor("categoryId")}</FieldError>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-2">
              <Label htmlFor="rt-amount">{dict.recurring.amountLabel}</Label>
              <DecimalInput
                id="rt-amount"
                name="amount"
                enterKeyHint="next"
                value={amount}
                onChange={(e) => handleAmountChange(e.target.value)}
                aria-invalid={req.messageFor("amount") ? true : undefined}
                aria-describedby={req.messageFor("amount") ? fieldErrorId("rt-amount") : undefined}
              />
              <FieldError fieldId="rt-amount">{req.messageFor("amount")}</FieldError>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="rt-day">{dict.recurring.dayOfMonthLabel}</Label>
              <Input
                id="rt-day"
                name="dayOfMonth"
                type="number"
                inputMode="numeric"
                autoComplete="off"
                // The split shares follow this field when splitting is on.
                enterKeyHint={splitEnabled ? "next" : "done"}
                min={1}
                max={31}
                step={1}
                placeholder={dict.recurring.dayOfMonthPlaceholder}
                defaultValue={kept.values.dayOfMonth ?? template?.dayOfMonth ?? undefined}
              />
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="rt-frequency">{dict.frequencyLabel}</Label>
            <Select name="frequency" defaultValue={template?.frequency ?? "MONTHLY"}>
              <SelectTrigger id="rt-frequency" className="w-full">
                <SelectValue>
                  {(v: string) =>
                    v === "WEEKLY"
                      ? dict.frequencyWeekly
                      : v === "YEARLY"
                        ? dict.frequencyYearly
                        : dict.frequencyMonthly
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="WEEKLY">{dict.frequencyWeekly}</SelectItem>
                <SelectItem value="MONTHLY">{dict.frequencyMonthly}</SelectItem>
                <SelectItem value="YEARLY">{dict.frequencyYearly}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {canSplit && (
            <div className="flex flex-col gap-3 rounded-lg border border-dashed p-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <Checkbox
                  name="splitEnabled"
                  checked={splitEnabled}
                  onChange={(e) => setSplitEnabled(e.target.checked)}
                />
                {dict.recurring.split?.toggleLabel}
              </label>
              {splitEnabled && (
                <div className="flex flex-col gap-3">
                  <SplitResetButtons
                    label={dict.recurring.split?.sharesLabel}
                    members={memberOptions}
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
                    splitEvenlyLabel={dict.recurring.split?.splitEvenlyButton}
                    useDefaultLabel={dict.recurring.split?.useDefaultSplitButton}
                  />
                  <div className="flex flex-col gap-2">
                    {memberOptions.map((m, i) => (
                      <div key={m.id} className="flex items-center gap-2">
                        <input type="hidden" name="splitMemberId" value={m.id} />
                        <span className="min-w-0 flex-1 truncate text-sm">{m.displayName}</span>
                        <DecimalInput
                          name="splitAmount"
                          enterKeyHint={i === memberOptions.length - 1 ? "done" : "next"}
                          className="w-24 shrink-0"
                          value={splitAmounts[m.id] ?? "0"}
                          onChange={(e) => {
                            setSplitAmounts((prev) => ({ ...prev, [m.id]: e.target.value }));
                            setSharesTouched(true);
                          }}
                          aria-label={format(dict.recurring.split?.amountAriaLabel ?? "", { name: m.displayName })}
                        />
                      </div>
                    ))}
                  </div>
                  <ShareRemainderNote
                    amount={amount}
                    remainder={splitRemainder}
                    numberFormat={numberFormat}
                    leftHint={dict.recurring.split?.sharesLeftHint ?? ""}
                    overWarning={dict.recurring.split?.sharesOverWarning ?? ""}
                  />
                </div>
              )}
            </div>
          )}
          {state.error && <p className="text-sm text-destructive">{state.error}</p>}
          <DialogFooter>
            <Button type="submit" disabled={pending || splitMismatch}>
              <PendingLabel pending={pending} busy={dict.recurring.saving} idle={isEdit ? dict.recurring.save : dict.recurring.add} />
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
