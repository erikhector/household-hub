// A shared `dict` shape for the budget components that now serve both the
// household budget (dict.budget) and the personal budget (dict.personalBudget)
// pages — see BACKLOG.md's now-deleted BUDGET-2 entry and
// docs/archive/PERSONAL_BUDGET_UNIFICATION.md for the merge this supports.
// Both real dictionary namespaces are structurally compatible with this type
// (same field names/types for everything below), which is what lets either
// one be passed in directly with no adapter object.
//
// A few nested groups only exist on one side — household-only `split`
// sections (expense splitting has no personal-budget meaning) and
// personal-only `shared`/`logShared` sections (mirroring a split household
// bill has no household-budget meaning) — so those are optional here even
// though the object actually passed always either has or lacks the whole
// group, never a partial one. Every read of an optional group in these
// components is already behind a runtime condition that's false on the side
// whose dict lacks it (`canSplit`, `sharedRows.length`, …), so the optional
// chaining this forces is a type-checking formality, not a real "what if
// it's missing" case.
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import type { PlannedItemType } from "@/lib/planned-expense-calc";
import type { LimitAlertsDict } from "@/components/budget/limit-alerts";

type HouseholdPlannedDict = Dictionary["budget"]["planned"];
type PlannedSplitKey = "splitWays" | "splitLabel" | "sharesLabel" | "splitEvenly" | "useDefaultSplit" | "shareAriaLabel" | "sharesLeftHint" | "sharesOverWarning";

/** Planned bills' texts on either budget (budget.planned or
 * personalBudget.planned). The split texts are household-only, the same
 * optional-group convention as above: they're only read when a bill has
 * splits or the household has more than one member, never on the personal
 * budget. */
export type PlannedDict = Omit<HouseholdPlannedDict, PlannedSplitKey> &
  Partial<Pick<HouseholdPlannedDict, PlannedSplitKey>>;

export type BudgetDict = {
  // Planned bills in the due strip and on the Manage tab, on both budgets.
  planned: PlannedDict;
  // Planned income: the same rows in an income category, with their own
  // words ("Expected", "Received"). Never split, so the split texts are
  // unused there.
  plannedIncome: PlannedDict;
  add: string;
  addTransactionDialogTitle: string;
  amountLabel: string;
  categoryLabel: string;
  categoryNoResults: string;
  categoryPlaceholder: string;
  categoryToggleLabel: string;
  // UX-109: the Add transaction sheet's category chips and its saved toast.
  categoryGroups: { expense: string; savings: string; income: string };
  addedToast: string;
  undoFailedToast: string;
  columnAmount: string;
  columnCategory: string;
  columnDate: string;
  columnDescription: string;
  dateLabel: string;
  // UX-183b: the budget dialogs' required-field messages, under the field.
  nameRequired: string;
  amountRequired: string;
  categoryRequired: string;
  dateRequired: string;
  deleteAriaLabel: string;
  descriptionLabel: string;
  descriptionPlaceholder: string;
  dueWidget: {
    allCaughtUpBody: string;
    allCaughtUpTitle: string;
    manageButton: string;
    log: string;
    logAriaLabel: string;
    moreAriaLabel: string;
    noTemplatesBody: string;
    nothingDueBody: string;
    title: string;
  };
  // UX-108: the near-or-over-limit rows that lead the Needs attention card.
  safeToSpend: LimitAlertsDict;
  editAriaLabel: string;
  editTransactionDialogTitle: string;
  emptyTransactions: string;
  // Phone pass (Oct 2026): a transaction row's swipe-left tray and its
  // Undo toast (SwipeRow, useUndoableDelete), and the toast when the
  // deferred delete then fails.
  swipe: {
    edit: string;
    delete: string;
    deletedToast: string;
    undo: string;
  };
  saveFailedToast: string;
  // Phone pass (Oct 2026): TransactionList's category filter.
  filter: {
    label: string;
    all: string;
    clear: string;
    empty: string;
  };
  // GAP-63: the search box above the list.
  search: {
    label: string;
    placeholder: string;
    clear: string;
    empty: string;
  };
  frequencyLabel: string;
  frequencyMonthly: string;
  frequencyWeekly: string;
  frequencyQuarterly: string;
  frequencyYearly: string;
  recurringLabel: string;
  // UX-179: the Add transaction sheet's "Repeats" switch.
  repeatsLabel: string;
  repeatsHint: string;
  // GAP-90: "This is a refund" and how a refund shows in the list.
  refundLabel: string;
  refundHint: string;
  refundBadge: string;
  refundAddedToast: string;
  save: string;
  // GAP-118: the Add transaction sheet's second button.
  saveAndAddAnother: string;
  saving: string;
  // GAP-101: the edit sheet's "Split by category", on both budgets.
  splitByCategory: {
    title: string;
    hint: string;
    amountLabel: string;
    categoryLabel: string;
    stays: string;
    amountRange: string;
    submit: string;
    back: string;
    movedToast: string;
    saveFirst: string;
  };
  // Household-only: TransactionDialog's/TransactionList's expense-split UI.
  split?: {
    amountAriaLabel: string;
    sharesLeftHint: string;
    sharesOverWarning: string;
    paidByBadge: string;
    sharesLabel: string;
    splitBadge: string;
    splitEvenlyButton: string;
    useDefaultSplitButton: string;
    toggleLabel: string;
    // SplitEditor's "share" + "paid" columns (partial payments) and the
    // transaction list's "left due" badge.
    shareColumn: string;
    paidColumn: string;
    paidAriaLabel: string;
    overpaidWarning: string;
    leftDueHint: string;
    leftDue: string;
    receivedByBadge: string;
    // SplitEditor's words for a refund: received rather than paid.
    refund: {
      paidColumn: string;
      paidAriaLabel: string;
      overpaidWarning: string;
      leftDueHint: string;
    };
  };
  // Personal-only: a household RecurringTemplate/Transaction split the user
  // has opted into, mirrored read-only into their personal budget — see
  // docs/archive/PERSONAL_HOUSEHOLD_BUDGET_LINK.md.
  shared?: {
    leftDue: string;
    paidBy: string;
    receivedBy: string;
    sharedBadge: string;
    viewInHouseholdBudget: string;
    yourShare: string;
  };
  // Personal-only: "Log a shared expense" / "Log payment" — see
  // LogSharedExpenseDialog (src/components/personal-budget/log-shared-expense-dialog.tsx),
  // which stays personal-only and takes the full Dictionary["personalBudget"]
  // itself, not this narrower type.
  logShared?: {
    logPayment: string;
  };
  // Budget redesign (Oct 2026): the Setup tab's Bills & income card.
  billsAndIncome: {
    title: string;
    subtitle: string;
    learnMore: string;
    learnMoreBody: string;
    add: string;
    addRepeating: string;
    addOneOffBill: string;
    addOneOffIncome: string;
    repeatingTitle: string;
    onceTitle: string;
    empty: string;
    /** In place of `empty` while there's no category at all (Add is off). */
    needsCategory: string;
    /** Under the Add menu's disabled one-off bill / one-off income item. */
    needsExpenseCategory: string;
    needsIncomeCategory: string;
  };
  recurring: {
    // Household-only: RecurringTemplatesPanel attributes "Mark accounted
    // for" to whoever ran it (F7) — meaningless for a single-user personal
    // budget, so personalBudget's dict omits both fields entirely. Their
    // presence doubles as the household/personal switch for that line (see
    // RecurringTemplatesPanel), same convention `members.length > 1` serves
    // for split UI.
    acknowledgedByLabel?: string;
    acknowledgedByUnknown?: string;
    acknowledgedToast: string;
    add: string;
    addDialogTitle: string;
    amountLabel: string;
    confirmDelete: {
      cancel: string;
      confirm: string;
      confirming: string;
      description: string;
      title: string;
    };
    dayOfMonthLabel: string;
    dayOfMonthPlaceholder: string;
    dueDayLabel: string;
    editDialogTitle: string;
    logAsIs: string;
    loggedAsIsToast: string;
    loggedToast: string;
    markAccountedFor: string;
    nameLabel: string;
    namePlaceholder: string;
    pause: string;
    pausedBadge: string;
    resume: string;
    resumeAriaLabel: string;
    save: string;
    saving: string;
    sectionAcknowledged: string;
    sectionDue: string;
    sectionPosted: string;
    // Household-only: RecurringTemplateDialog's/RecurringTemplatesPanel's
    // template-level expense-split UI, mirroring the top-level `split`
    // above.
    split?: {
      amountAriaLabel: string;
      sharesLeftHint: string;
      sharesOverWarning: string;
      sharesLabel: string;
      splitBadge: string;
      splitEvenlyButton: string;
      useDefaultSplitButton: string;
      toggleLabel: string;
    };
    undo: string;
    undoAriaLabel: string;
    undoToast: string;
  };
};

/** The texts for a planned item of this type: a bill's or planned income's. */
export function plannedTexts(dict: BudgetDict, type: PlannedItemType): PlannedDict {
  return type === "INCOME" ? dict.plannedIncome : dict.planned;
}
