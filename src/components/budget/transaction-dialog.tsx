"use client";

import { useMemo, useRef, useState, type FormEvent } from "react";
import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";
import { Split, Trash2 } from "lucide-react";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  checkSplitForm,
  savedOrDefaultPaid,
  savedOrSeededShares,
  seedShares,
  type SplitSeed,
  type SplitSeedMember,
} from "@/components/budget/split-amounts";
import { BudgetFormError, keepFormOnReset, useBudgetFormAction } from "@/components/budget/budget-form";
import { CategoryChip } from "@/components/budget/category-chip";
import { SplitByCategoryForm, splitTargets } from "@/components/budget/split-by-category-form";
import { SplitEditor } from "@/components/budget/split-editor";
import { SharedSplitFields, useSharedSplit } from "@/components/budget/shared-split-section";
import type { ShareableHousehold } from "@/components/personal-budget/log-shared-expense-dialog";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { dateInPeriod, periodBounds, periodKeyOf } from "@/lib/budget-date-utils";
import { useBudgetStartDay } from "@/components/budget/budget-period-context";
import { toLocalDateKey } from "@/lib/local-date";
import { format } from "@/lib/i18n/format";
import { groupCategoriesForLogging, defaultLoggingCategoryId } from "@/lib/recent-categories";
import type { ActionState } from "@/lib/actions/auth";
import { plannedTexts, type BudgetDict } from "@/components/budget/budget-dict";
import type { PlannedItemType } from "@/lib/planned-expense-calc";
import type { CategoryRow } from "@/components/budget/category-manager";
import { PendingLabel } from "@/components/ui/pending-label";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import { parseMoney } from "@/lib/decimal-input";
import { asTyped } from "@/lib/refund-calc";
import type { BudgetMoneyFormat } from "@/lib/currency";

type RecurrenceFrequency = "WEEKLY" | "MONTHLY" | "YEARLY";

// Shared by both createTransactionAction/updateTransactionAction (household)
// and createPersonalTransactionAction/updatePersonalTransactionAction
// (personal) — injected as props (BUDGET-2) rather than imported directly,
// since the two Prisma model families stay separate by design (see
// docs/archive/PERSONAL_BUDGET_UNIFICATION.md §1).
export type TransactionFormAction = (
  prevState: ActionState,
  formData: FormData,
) => Promise<ActionState>;

/** `defaultSplitWeight`: HouseholdMember.defaultSplitWeight (GAP-93), what
 * a new split's shares start from. Optional so callers that never split
 * (the personal budget's empty member list) needn't pass it. */
export type MemberOption = SplitSeedMember & { displayName: string };

type TransactionSplitRow = {
  householdMemberId: string;
  amountOwed: number;
  /** What this member has paid towards the bill (TransactionSplit.amountPaid).
   * Optional because a recurring template's saved split (the other user of
   * this type, via TransactionTemplatePrefill) has shares but no payments. */
  amountPaid?: number;
};

export type TransactionRow = {
  id: string;
  categoryId: string;
  amount: number;
  description: string | null;
  date: Date;
  isRecurring: boolean;
  recurrenceFrequency: RecurrenceFrequency | null;
  splits: TransactionSplitRow[];
  /** GAP-101: from canSplitByCategory (src/lib/category-split-calc.ts),
   * worked out by the page, which knows what the row is linked to. */
  canSplitByCategory: boolean;
  /** GAP-90: from canBeRefund (src/lib/refund-calc.ts), likewise. */
  canBeRefund: boolean;
};

function buildInitialSplitAmounts(
  transaction: TransactionRow | undefined,
  prefillFromTemplate: TransactionTemplatePrefill | undefined,
  members: MemberOption[],
): Record<string, string> {
  // Editing an existing transaction's own split wins; otherwise fall back to
  // the recurring template's saved split (F2 — carrying it forward instead
  // of silently dropping it), then the household's default split (GAP-93;
  // even when none is saved) of whatever amount is known.
  const splits = transaction && transaction.splits.length > 0 ? transaction.splits : prefillFromTemplate?.splits;
  return savedOrSeededShares(splits, transaction?.amount ?? prefillFromTemplate?.amount ?? 0, members);
}

function hasSplit(
  transaction: TransactionRow | undefined,
  prefillFromTemplate: TransactionTemplatePrefill | undefined,
): boolean {
  if (transaction) return transaction.splits.length > 0;
  return !!prefillFromTemplate?.splits && prefillFromTemplate.splits.length > 0;
}

/** A new transaction's default date (F11): today, when the budget month
 * currently being browsed is the real current month, otherwise the 1st of
 * whichever month is being viewed — so adding a transaction while looking
 * back at a past month doesn't silently date it today, outside that month.
 * `monthKey` is optional so callers that don't track a viewed month (there
 * are none left after this fix, but keeps this from being a breaking
 * signature change) still get today's date, unaffected. */
function defaultDateForMonth(monthKey: string | undefined, startDay: number): Date {
  const now = new Date();
  if (!monthKey || monthKey === periodKeyOf(now, startDay)) return now;
  return periodBounds(monthKey, startDay).start;
}

/** UX-134: a new transaction's starting date. Logging an item from a Due
 * list starts on that item's due day, so it counts in the period it is due
 * in even when you get to it a week early or late; everything else starts
 * from defaultDateForMonth. A planned bill's due date only counts when it
 * falls in the viewed period: an overdue bill from an earlier one would
 * otherwise be logged back there and stay in this period's Due list. */
function newTransactionDate(
  monthKey: string | undefined,
  startDay: number,
  prefill: TransactionTemplatePrefill | undefined,
): Date {
  if (monthKey && prefill?.dayOfMonth) return dateInPeriod(monthKey, startDay, prefill.dayOfMonth);
  if (monthKey && prefill?.dueDate) {
    const due = new Date(
      prefill.dueDate.getUTCFullYear(),
      prefill.dueDate.getUTCMonth(),
      prefill.dueDate.getUTCDate(),
    );
    const { start, end } = periodBounds(monthKey, startDay);
    if (due >= start && due < end) return due;
  }
  return defaultDateForMonth(monthKey, startDay);
}

/** Seeds a new transaction's fields from a recurring template's "Log
 * transaction" action (RecurringTemplatesPanel) or a planned bill's "Log
 * payment" (PlannedExpensesPanel, BUDGET-8) — only meaningful when
 * `transaction` isn't set (never overrides editing an existing one). Exactly
 * one of `templateId`/`plannedExpenseId` is set: each becomes its hidden
 * form field, which is what links the new transaction to its source. Only a
 * template's payment starts with "This repeats" ticked; a planned bill is
 * one-off. */
export type TransactionTemplatePrefill = {
  templateId?: string;
  plannedExpenseId?: string;
  /** With `plannedExpenseId`: a bill or planned income, for the saved toast
   * ("marked as paid" or "marked as received"). */
  plannedType?: PlannedItemType;
  categoryId: string;
  amount: number;
  description?: string;
  frequency?: RecurrenceFrequency;
  /** The template's saved split (RecurringTemplateSplit), when it has one —
   * carried forward as this new transaction's default split (F2) instead of
   * opening with the split checkbox unchecked and the shares lost. */
  splits?: TransactionSplitRow[];
  /** UX-134: where the new transaction's date starts, so logging from a Due
   * list counts it in that period. A template's due day of the month... */
  dayOfMonth?: number | null;
  /** ...or a planned bill's or planned income's due date. */
  dueDate?: Date;
};

export function TransactionDialog({
  dict,
  categories,
  members,
  currentMemberId,
  monthKey,
  handle,
  transaction: storedTransaction,
  prefillFromTemplate,
  createAction,
  updateAction,
  onDelete,
  splitByCategoryAction,
  numberFormat,
  recentCategoryIds = [],
  filterCategoryId,
  onUndoCreate,
  sharedSplit,
}: {
  dict: BudgetDict;
  categories: CategoryRow[];
  /** Every member of the active household — the split UI is only offered
   * (and rendered) when there's more than one, per the feature's scope
   * ("for households with more than one member"). The personal budget page
   * always passes `[]` (BUDGET-2), which suppresses the split section the
   * same way a genuinely single-member household would. */
  members: MemberOption[];
  /** The signed-in user's own household member id, used to default a new
   * split's payment to themselves. The personal budget page passes `""` — never read,
   * since `members` is always empty there too. */
  currentMemberId: string;
  /** "YYYY-MM" of the month currently being browsed (page.tsx's `?month=`) —
   * feeds a new transaction's default date (F11, see defaultDateForMonth).
   * Ignored while editing an existing transaction, which always keeps its
   * own date. */
  monthKey?: string;
  // Opened through this handle by a trigger that stays in the page's own chunk, so
  // this dialog loads on first use (PERF-30, ui/lazy-dialog.tsx).
  handle: DialogHandle;
  transaction?: TransactionRow;
  prefillFromTemplate?: TransactionTemplatePrefill;
  /** createTransactionAction/updateTransactionAction (household) or
   * createPersonalTransactionAction/updatePersonalTransactionAction
   * (personal) — see TransactionFormAction's doc comment. */
  createAction: TransactionFormAction;
  updateAction: TransactionFormAction;
  /** Editing only: deletes `transaction` (the page's delete action, bound
   * to its id). Shown as "Delete transaction" at the end of the form —
   * on phones the row itself opens this sheet, so this is the row's named
   * Delete (the swipe is the quick path, DESIGN.md M7). */
  onDelete?: () => void;
  /** GAP-101, editing only: splitTransactionAction or its personal twin.
   * Offers "Split by category" on an expense that allows it. */
  splitByCategoryAction?: TransactionFormAction;
  /** The caller's useBudgetMoneyFormat(locale, currencyCode) — only read by
   * SplitEditor's warnings (UX-15). */
  numberFormat: BudgetMoneyFormat;
  /** UX-109: the categories used most recently (newest first). They lead
   * their group in the picker, and the first one is preselected on a new
   * transaction. */
  recentCategoryIds?: string[];
  /** UX-109: the Transactions tab's category filter, preselected on a new
   * transaction ahead of the last-used category. */
  filterCategoryId?: string | null;
  /** UX-109: deletes a transaction this dialog just created, for the saved
   * toast's Undo (deleteTransactionAction or its personal twin). */
  onUndoCreate?: (id: string) => Promise<ActionState>;
  /** UX-178: Personal Budget only. The households the user can split an
   * expense with (more than one member each), the personal dictionary the
   * split strings live in, and createSharedExpenseFromPersonalBudgetAction.
   * Offers a "Split with household" switch on a new transaction; on, the sheet
   * logs a household expense (the household's categories, paid by you, split
   * as chosen) instead of a personal one. Absent on the household budget. */
  sharedSplit?: {
    households: ShareableHousehold[];
    dict: Dictionary["personalBudget"];
    action: TransactionFormAction;
  };
}) {
  // GAP-90: a refund is stored negative but typed positive; the switch says
  // what it is.
  const transaction = useMemo(() => storedTransaction && asTyped(storedTransaction), [storedTransaction]);
  const savedAsRefund = !!storedTransaction && storedTransaction.amount < 0;
  const isEdit = !!transaction;
  const canSplit = members.length > 1;
  const startDay = useBudgetStartDay();
  const [open, setOpen] = useState(false);
  const amountRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLInputElement>(null);
  // GAP-118: which of the two buttons sent the form, set on click and read
  // once the save has gone through.
  const addAnotherRef = useRef(false);
  // GAP-101: the sheet's "Split by category" view. The split works on the
  // saved expense, so unsaved edits have to be saved first.
  const [splittingByCategory, setSplittingByCategory] = useState(false);
  const [saveBeforeSplit, setSaveBeforeSplit] = useState(false);
  const splitByCategoryRef = useRef<HTMLButtonElement>(null);
  const offerSplitByCategory =
    !!splitByCategoryAction &&
    !!transaction?.canSplitByCategory &&
    splitTargets(categories, transaction.categoryId).length > 0;
  const categoryGroups = useMemo(
    () => groupCategoriesForLogging(categories, recentCategoryIds),
    [categories, recentCategoryIds],
  );
  // What a category starts as: the one being edited, a template's, or (for a
  // plain new transaction) the filtered / last-used one.
  const initialCategoryId = () =>
    transaction?.categoryId ??
    prefillFromTemplate?.categoryId ??
    defaultLoggingCategoryId(categories, filterCategoryId, recentCategoryIds) ??
    "";
  const [categoryId, setCategoryId] = useState(initialCategoryId);
  const canShare = !!sharedSplit && sharedSplit.households.length > 0 && !isEdit && !prefillFromTemplate;
  const [amount, setAmount] = useState(
    transaction ? String(transaction.amount) : prefillFromTemplate ? String(prefillFromTemplate.amount) : "",
  );
  const shared = useSharedSplit(sharedSplit?.households ?? [], amount);
  // With no personal category there is nothing to log a personal expense
  // against, so a shared one is all the sheet can add.
  const sharedForced = canShare && categories.length === 0;
  const sharedOn = canShare && (shared.enabled || sharedForced);
  const [isRecurring, setIsRecurring] = useState(
    transaction?.isRecurring ?? !!prefillFromTemplate?.templateId,
  );
  // UX-179: a plain new transaction can be made to repeat monthly. Not on an
  // edit, nor on a payment logged from a recurring item or planned bill
  // (they have their own item), nor on a shared expense logged from here.
  const [repeats, setRepeats] = useState(false);
  // GAP-90: "This is a refund" is offered on an expense category (the
  // household's while "Split with household" is on), except on a payment for a
  // recurring item or a planned bill. The action refuses the same.
  const [refund, setRefund] = useState(savedAsRefund);
  const selectedCategory = sharedOn
    ? shared.household?.categories.find((c) => c.id === shared.categoryId)
    : categories.find((c) => c.id === categoryId);
  const canRefund =
    selectedCategory?.type === "EXPENSE" && (transaction ? transaction.canBeRefund : !prefillFromTemplate);
  const refundOn = canRefund && refund;
  // GAP-118: "Save & add another" is for catching up on spending. An edit, a
  // payment and a shared expense are each about one thing, so they close.
  const canAddAnother = !isEdit && !prefillFromTemplate && !sharedOn;
  const canRepeat = canAddAnother && !refundOn;
  const showRecurringBox =
    !refundOn && (isEdit ? !!transaction?.isRecurring : !!prefillFromTemplate?.templateId);
  const [date, setDate] = useState(() =>
    toLocalDateKey(transaction?.date ?? newTransactionDate(monthKey, startDay, prefillFromTemplate)),
  );
  const [splitEnabled, setSplitEnabled] = useState(canSplit && hasSplit(transaction, prefillFromTemplate));
  const [splitAmounts, setSplitAmounts] = useState<Record<string, string>>(() =>
    buildInitialSplitAmounts(transaction, prefillFromTemplate, members),
  );
  const [paidAmounts, setPaidAmounts] = useState<Record<string, string>>(() =>
    savedOrDefaultPaid(transaction?.splits, amount, members, currentMemberId),
  );
  // Until the user edits a payment, a new split's "paid" column follows the
  // amount field (see savedOrDefaultPaid), so typing the amount after
  // ticking "Split this expense" doesn't leave a stale 0 behind.
  const [paidTouched, setPaidTouched] = useState(false);
  // UX-111: likewise the shares follow the amount (the household's default
  // split of it, GAP-93, or an even one)
  // until one is edited, so ticking "Split this expense" after typing the
  // amount, or typing it afterwards, never shows 0.00 shares and a
  // mismatch error. A saved split (editing, or a template's) is the user's
  // own numbers, so it starts touched.
  const [sharesTouched, setSharesTouched] = useState(() => hasSplit(transaction, prefillFromTemplate));
  // GAP-93: what the untouched shares follow — the household's default
  // split, or an even one after "Split evenly" (so changing the amount
  // afterwards keeps it even rather than snapping back to the default).
  const [splitSeed, setSplitSeed] = useState<SplitSeed>("default");
  // UX-183b: a missing amount, category or date is worded under its field
  // in the page's language (`noValidate` on the form), not by the browser.
  const req = useRequiredFields();
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    req.check(event, [
      { name: "amount", id: "tx-amount", message: dict.amountRequired, numeric: true },
      { name: "categoryId", id: "tx-category-first", message: dict.categoryRequired },
      { name: "date", id: "tx-date", message: dict.dateRequired },
    ]);
  }
  const { state, formAction, pending, clearError } = useBudgetFormAction(async (prevState, formData) => {
    const action = sharedOn && sharedSplit ? sharedSplit.action : isEdit ? updateAction : createAction;
    const result = await action(prevState, formData);
    if (!result.error) {
      if (sharedOn && sharedSplit) {
        toast.success(format(sharedSplit.dict.logShared.loggedToast, { household: shared.household?.name ?? "" }));
      } else if (!isEdit && !prefillFromTemplate) {
        // UX-109: say what was saved and offer to take it back, since the
        // sheet closes on the new row and a mis-tapped chip is easy.
        const savedCategory = categories.find((c) => c.id === formData.get("categoryId"));
        const savedId = result.createdId;
        toast.success(
          format(formData.get("refund") === "on" ? dict.refundAddedToast : dict.addedToast, {
            amount: numberFormat.format(parseMoney(String(formData.get("amount")))),
            category: savedCategory?.name ?? "",
          }),
          // Undo removes only the row, which would leave the repeating item
          // behind showing Due, so a repeating save offers none; both are
          // removed from Transactions and Manage.
          savedId && onUndoCreate && formData.get("repeatsMonthly") !== "on"
            ? {
                action: {
                  label: dict.swipe.undo,
                  onClick: () => {
                    void onUndoCreate(savedId).then(
                      (undone) => {
                        if (undone.error) toast.error(dict.undoFailedToast);
                      },
                      (error) => {
                        unstable_rethrow(error);
                        toast.error(dict.undoFailedToast);
                      },
                    );
                  },
                },
              }
            : undefined,
        );
      }
      if (!isEdit && prefillFromTemplate) {
        // A planned bill is paid once, not "for this period" like a
        // recurring item; planned income is received rather than paid.
        const toastText = prefillFromTemplate.plannedExpenseId
          ? plannedTexts(dict, prefillFromTemplate.plannedType ?? "EXPENSE").loggedToast
          : dict.recurring.loggedToast;
        toast.success(format(toastText, { name: prefillFromTemplate.description ?? "" }));
      }
    }
    return result;
  }, {
    open,
    close: () => {
      if (addAnotherRef.current) startNextEntry();
      else setOpen(false);
    },
  });

  function openSplitByCategory(form: HTMLFormElement) {
    const typedDescription = String(new FormData(form).get("description") ?? "").trim();
    const edited =
      amount !== String(transaction?.amount) ||
      categoryId !== transaction?.categoryId ||
      date !== toLocalDateKey(transaction.date) ||
      refundOn ||
      typedDescription !== (transaction.description ?? "").trim() ||
      splitEnabled;
    setSaveBeforeSplit(edited);
    setSplittingByCategory(!edited);
  }

  function resetForTransaction() {
    setCategoryId(initialCategoryId());
    setDate(toLocalDateKey(transaction?.date ?? newTransactionDate(monthKey, startDay, prefillFromTemplate)));
    resetEntry();
  }

  // GAP-118: the sheet stays open for the next one. Several logged in a row
  // are mostly one day's, or one category's, so those two stay.
  function startNextEntry() {
    resetEntry();
    // Uncontrolled, and `keepFormOnReset` stops React emptying it.
    if (descriptionRef.current) descriptionRef.current.value = "";
    amountRef.current?.focus();
  }

  /** Everything but the date and the category. */
  function resetEntry() {
    setSplittingByCategory(false);
    setSaveBeforeSplit(false);
    setIsRecurring(transaction?.isRecurring ?? !!prefillFromTemplate?.templateId);
    setRepeats(false);
    setRefund(savedAsRefund);
    setAmount(
      transaction ? String(transaction.amount) : prefillFromTemplate ? String(prefillFromTemplate.amount) : "",
    );
    setSplitEnabled(canSplit && hasSplit(transaction, prefillFromTemplate));
    setSplitAmounts(buildInitialSplitAmounts(transaction, prefillFromTemplate, members));
    setSplitSeed("default");
    setPaidAmounts(
      savedOrDefaultPaid(
        transaction?.splits,
        transaction ? String(transaction.amount) : prefillFromTemplate ? String(prefillFromTemplate.amount) : "",
        members,
        currentMemberId,
      ),
    );
    setPaidTouched(false);
    setSharesTouched(hasSplit(transaction, prefillFromTemplate));
    clearError();
    req.clear();
    shared.reset();
  }

  function reseedShares(total: string, seed: SplitSeed = splitSeed) {
    setSplitAmounts(seedShares(parseMoney(total) || 0, members, seed));
  }

  // The category chips: the household's while "Split with household" is on.
  const sharedGroups = useMemo(
    () => groupCategoriesForLogging(shared.household?.categories ?? [], []),
    [shared.household],
  );
  const chipGroups = sharedOn ? sharedGroups : categoryGroups;
  const chipValue = sharedOn ? shared.categoryId : categoryId;
  const chipSelect = sharedOn ? shared.setCategoryId : setCategoryId;
  const firstChipId = chipGroups.flatMap((g) => g.categories)[0]?.id;

  const splitCheck = checkSplitForm(amount, splitAmounts, paidAmounts);
  const splitInvalid = sharedOn
    ? shared.invalid
    : splitEnabled && (splitCheck.shareMismatch || splitCheck.overpaid);

  function handleAmountChange(next: string) {
    setAmount(next);
    shared.onAmountChange(next);
    if (!sharesTouched) reseedShares(next);
    if (!isEdit && !paidTouched) {
      setPaidAmounts(savedOrDefaultPaid(undefined, next, members, currentMemberId));
    }
  }

  return (
    <Dialog
      handle={handle}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) resetForTransaction();
      }}
    >
      <DialogContent
        // UX-109: a new transaction opens on Amount with the number keypad,
        // even on a touch open (the sheet exists to type it).
        initialFocus={isEdit ? undefined : amountRef}
        focusOnTouch
      >
        <DialogHeader>
          <DialogTitle>
            {splittingByCategory
              ? dict.splitByCategory.title
              : isEdit
                ? dict.editTransactionDialogTitle
                : dict.addTransactionDialogTitle}
          </DialogTitle>
        </DialogHeader>
        {splittingByCategory && transaction && splitByCategoryAction && (
          <SplitByCategoryForm
            dict={dict}
            transaction={transaction}
            categories={categories}
            action={splitByCategoryAction}
            onSplit={() => setOpen(false)}
            onBack={() => {
              setSplittingByCategory(false);
              // Once the edit form is shown again.
              requestAnimationFrame(() => splitByCategoryRef.current?.focus());
            }}
            numberFormat={numberFormat}
          />
        )}
        <form hidden={splittingByCategory} action={formAction} onSubmit={onSubmit} onReset={keepFormOnReset} onInput={req.onInput} noValidate className="flex flex-col gap-4">
          {isEdit && <input type="hidden" name="id" value={transaction.id} />}
          {!isEdit && prefillFromTemplate?.templateId && (
            <input type="hidden" name="recurringTemplateId" value={prefillFromTemplate.templateId} />
          )}
          {!isEdit && prefillFromTemplate?.plannedExpenseId && (
            <input type="hidden" name="plannedExpenseId" value={prefillFromTemplate.plannedExpenseId} />
          )}
          <div className="flex flex-col gap-2">
            <Label htmlFor="tx-amount">{dict.amountLabel}</Label>
            <DecimalInput
              id="tx-amount"
              ref={amountRef}
              name="amount"
              enterKeyHint="next"
              value={amount}
              onChange={(e) => handleAmountChange(e.target.value)}
              aria-invalid={req.messageFor("amount") ? true : undefined}
              aria-describedby={req.messageFor("amount") ? fieldErrorId("tx-amount") : undefined}
            />
            <FieldError fieldId="tx-amount">{req.messageFor("amount")}</FieldError>
          </div>
          {canShare && sharedSplit && (
            <SharedSplitFields
              split={shared}
              amount={amount}
              forced={sharedForced}
              refund={refundOn}
              dict={sharedSplit.dict.logShared}
              numberFormat={numberFormat}
            />
          )}
          {/* UX-109: chips, not a combobox (see CategoryChip). Expenses
              lead, and recent categories lead their group; an empty save is
              stopped by `onSubmit` (UX-183b). */}
          {/* Keyed so a household switch starts the group unchecked. */}
          <fieldset key={sharedOn ? shared.household?.id : "personal"} className="flex min-w-0 flex-col gap-3">
            <legend className="mb-2 text-sm font-medium">{dict.categoryLabel}</legend>
            {chipGroups.map((group) => (
              <div key={group.type} className="flex flex-col gap-1.5">
                <p className="text-xs font-medium text-muted-foreground">
                  {dict.categoryGroups[group.type === "EXPENSE" ? "expense" : group.type === "SAVINGS" ? "savings" : "income"]}
                </p>
                <div className="flex flex-wrap gap-2">
                  {group.categories.map((c) => (
                    <CategoryChip
                      key={c.id}
                      label={c.name}
                      value={c.id}
                      checked={chipValue === c.id}
                      onChange={() => chipSelect(c.id)}
                      id={c.id === firstChipId ? "tx-category-first" : undefined}
                      aria-invalid={req.messageFor("categoryId") ? true : undefined}
                      aria-describedby={req.messageFor("categoryId") ? fieldErrorId("tx-category") : undefined}
                    />
                  ))}
                </div>
              </div>
            ))}
            <FieldError fieldId="tx-category">{req.messageFor("categoryId")}</FieldError>
          </fieldset>
          <div className="flex flex-col gap-2">
            <Label htmlFor="tx-date">{dict.dateLabel}</Label>
            <Input
              id="tx-date"
              name="date"
              type="date"
              autoComplete="off"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              aria-invalid={req.messageFor("date") ? true : undefined}
              aria-describedby={req.messageFor("date") ? fieldErrorId("tx-date") : undefined}
            />
            <FieldError fieldId="tx-date">{req.messageFor("date")}</FieldError>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="tx-description">{dict.descriptionLabel}</Label>
            <Input
              // The household's split editor follows this field when it's on.
              enterKeyHint={canSplit && splitEnabled ? "next" : "done"}
              id="tx-description"
              ref={descriptionRef}
              name="description"
              maxLength={200}
              autoComplete="off"
              placeholder={dict.descriptionPlaceholder}
              defaultValue={transaction?.description ?? prefillFromTemplate?.description ?? ""}
            />
          </div>
          {canRefund && (
            <div className="flex flex-col gap-1">
              <label className="flex items-center gap-2 text-sm font-medium max-sm:min-h-11 pointer-coarse:min-h-11">
                <Checkbox name="refund" checked={refund} onChange={(e) => setRefund(e.target.checked)} />
                {dict.refundLabel}
              </label>
              {refund && <p className="text-sm text-muted-foreground">{dict.refundHint}</p>}
            </div>
          )}
          {/* UX-179: "Repeats" brings repeating back to a new transaction,
              properly this time: saving also adds a monthly recurring item
              (Bills & income), listed, due and counted by name, with this
              month already Logged. */}
          {canRepeat && (
            <div className="flex flex-col gap-1">
              <label className="flex items-center gap-2 text-sm font-medium max-sm:min-h-11 pointer-coarse:min-h-11">
                <Checkbox
                  name="repeatsMonthly"
                  checked={repeats}
                  onChange={(e) => setRepeats(e.target.checked)}
                />
                {dict.repeatsLabel}
              </label>
              {repeats && <p className="text-sm text-muted-foreground">{dict.repeatsHint}</p>}
            </div>
          )}
          {/* UX-113: a new transaction can't be ticked "This repeats". The flag
              only fed a hidden fallback estimate in Safe to spend: nothing
              showed under Recurring items or "Due this period", so the
              number moved with no item to point at. A repeating bill is
              added under Manage > Recurring items, where it is listed, due
              and counted by name. The box stays where it still means
              something: a payment logged from a recurring item, and an
              existing transaction already flagged (so it can be cleared). */}
          {showRecurringBox && (
          <div className="flex flex-col gap-3 rounded-lg border border-dashed p-3">
            <label className="flex items-center gap-2 text-sm font-medium">
              <Checkbox
                name="isRecurring"
                checked={isRecurring}
                onChange={(e) => setIsRecurring(e.target.checked)}
              />
              {dict.recurringLabel}
            </label>
            {isRecurring && (
              <div className="flex flex-col gap-2">
                <Label htmlFor="tx-frequency">{dict.frequencyLabel}</Label>
                <Select
                  name="recurrenceFrequency"
                  defaultValue={
                    transaction?.recurrenceFrequency ?? prefillFromTemplate?.frequency ?? "MONTHLY"
                  }
                >
                  <SelectTrigger id="tx-frequency" className="w-full">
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
            )}
          </div>
          )}
          {canSplit && (
            <div className="flex flex-col gap-3 rounded-lg border border-dashed p-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <Checkbox
                  name="splitEnabled"
                  checked={splitEnabled}
                  onChange={(e) => setSplitEnabled(e.target.checked)}
                />
                {dict.split?.toggleLabel}
              </label>
              {splitEnabled && dict.split && (
                <SplitEditor
                  members={members}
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
                  dict={refundOn ? { ...dict.split, ...dict.split.refund } : dict.split}
                />
              )}
            </div>
          )}
          {offerSplitByCategory && (
            <div className="flex flex-col gap-2">
              <Button
                ref={splitByCategoryRef}
                type="button"
                variant="outline"
                className="self-start"
                disabled={pending}
                onClick={(e) => openSplitByCategory(e.currentTarget.form!)}
              >
                <Split className="size-4" />
                {dict.splitByCategory.title}
              </Button>
              {saveBeforeSplit && (
                <p role="alert" className="text-sm text-muted-foreground">
                  {dict.splitByCategory.saveFirst}
                </p>
              )}
            </div>
          )}
          <BudgetFormError state={state} />
          {/* In the form body rather than the footer, so it sits a whole
              footer away from Save (DESIGN.md M2) instead of beside it. */}
          {isEdit && onDelete && (
            <Button
              type="button"
              variant="ghost"
              className="self-start text-destructive hover:text-destructive"
              onClick={() => {
                // UX-49: the sheet closes and the row goes with an Undo
                // toast, instead of a second "can't be undone" sheet on top.
                setOpen(false);
                requestAnimationFrame(onDelete);
              }}
            >
              <Trash2 className="size-4" />
              {dict.deleteAriaLabel}
            </Button>
          )}
          <DialogFooter>
            {/* Not a submit button: Enter in a field presses the form's first
                one, and that should stay the plain save. */}
            {canAddAnother && (
              <Button
                type="button"
                variant="outline"
                disabled={pending || splitInvalid}
                onClick={(e) => {
                  addAnotherRef.current = true;
                  e.currentTarget.form?.requestSubmit();
                }}
              >
                <PendingLabel pending={pending} busy={dict.saving} idle={dict.saveAndAddAnother} />
              </Button>
            )}
            <Button
              type="submit"
              disabled={pending || splitInvalid}
              onClick={() => {
                addAnotherRef.current = false;
              }}
            >
              <PendingLabel pending={pending} busy={dict.saving} idle={isEdit ? dict.save : dict.add} />
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
