import { Suspense } from "react";
import { ChevronDown } from "lucide-react";
import { prisma } from "@/lib/prisma";
import { canSplitByCategory } from "@/lib/category-split-calc";
import { loadBudgetTabsData } from "@/lib/budget/load-budget-tabs-data";
import { categoryTotals, pausedTemplateRows } from "@/lib/budget/category-totals";
import { requireHousehold } from "@/lib/session";
import { getDictionary, getLocale, type Dictionary, type Locale } from "@/lib/i18n/get-dictionary";
import { getHideAmounts } from "@/lib/get-hide-amounts";
import { BudgetRequestFailedMessage } from "@/components/budget/budget-form";
import { HideAmountsProvider } from "@/components/budget/hide-amounts-context";
import { BudgetPageHeader } from "@/components/budget/budget-page-header";
import { format } from "@/lib/i18n/format";
import { ExportButton } from "@/components/export/export-button";
import { BudgetTabs } from "@/components/budget/budget-tabs";
import { LazyDialogErrorMessage } from "@/components/ui/lazy-dialog";
import { BudgetOnboarding } from "@/components/budget/budget-onboarding";
import { CategoryManager } from "@/components/budget/category-manager";
import {
  CostAnalyzer,
  type ItemPriceTrend,
  type MonthlySpendPoint,
} from "@/components/budget/cost-analyzer";
import {
  computeBasketStoreComparison,
  computeCheapestStoreComparisons,
} from "@/lib/cheapest-store-calc";
import { computeExpiredWaste } from "@/lib/inventory/expired-waste";
import { computeStockValue } from "@/lib/inventory/stock-value";
import { FixedBudgetSummary } from "@/components/budget/fixed-budget-summary";
import {
  HouseholdBalances,
  type RepaymentRow,
  type UnpaidBillRow,
} from "@/components/budget/household-balances";
import { PeriodSummary } from "@/components/budget/period-summary";
import { MonthAtAGlance } from "@/components/budget/month-at-a-glance";
import { IncomeVsExpenses } from "@/components/budget/income-vs-expenses";
import { monthlyTotalsOf, previousCutoff, standOuts, totalsOf } from "@/lib/month-comparison";
import { SavingsGoals } from "@/components/budget/savings-goals";
import { savingsGoalRows } from "@/lib/savings-goal-calc";
import { categoriesNearLimit, categoryEnvelopes, withCategoryLimits } from "@/lib/budget-category-limit";
import { withCategoryRollover } from "@/lib/budget-rollover-calc";
import type { RecurringTemplateListRow } from "@/components/budget/recurring-templates-panel";
import { BillsAndIncomePanel } from "@/components/budget/bills-and-income-panel";
import { TransactionList } from "@/components/budget/transaction-list";
import { localDateKey } from "@/lib/budget-transaction-days";
import { budgetHref, resolveCategoryFilter } from "@/lib/budget-url";
import { recentCategoryIds } from "@/lib/recent-categories";
import type { PlannedExpenseRow } from "@/components/budget/planned-expenses-panel";
import {
  createPlannedExpenseAction,
  deletePlannedExpenseAction,
  updatePlannedExpenseAction,
} from "@/app/dashboard/budget/planned-expense-actions";
import { getPlannedExpenseStatus, isPlannedItemCounted, plannedItemType } from "@/lib/planned-expense-calc";
import {
  createTransactionAction,
  deleteTransactionAction,
  splitTransactionAction,
  updateTransactionAction,
} from "@/app/dashboard/budget/transaction-actions";
import {
  acknowledgeTemplatePeriodAction,
  createRecurringTemplateAction,
  deleteRecurringTemplateAction,
  logRecurringTemplateAction,
  setRecurringTemplateActiveAction,
  unacknowledgeTemplatePeriodAction,
  updateRecurringTemplateAction,
} from "@/app/dashboard/budget/recurring-actions";
import { deleteSettlementAction, recordSettlementAction } from "@/app/dashboard/budget/settlement-actions";
import { computeSafeToSpend } from "@/lib/safe-to-spend-calc";
import { dailyAllowance, projectMonthEnd, SPEND_HISTORY_MONTHS, withSpendHistory } from "@/lib/chart-calc";
import { resolveBudgetHouseholdView } from "@/lib/budget-household-view";
import { ReadOnlyHouseholdBanner } from "@/components/budget/read-only-household-banner";
import {
  computeBudgetBalanceStatus,
  computeFixedMonthlySummary,
  computeRecurringBreakdown,
  computeRecurringMonthlyTotals,
  computeTemplateStatuses,
} from "@/lib/recurring-template-calc";
import {
  addMonths,
  getMonthEnd,
  getMonthStart,
  isMonthKey,
  normalizeStartDay,
  parseMonthKey,
  periodBounds,
  periodKeyOf,
  toMonthKey,
} from "@/lib/budget-date-utils";
import { computeNetBalances, remainingDue, simplifyDebts } from "@/lib/settle-up-calc";
import { swishNumbersForPayer } from "@/lib/swish";
import { HOUSEHOLD_BASE_CURRENCY } from "@/lib/currency";
import {
  createCategoryAction,
  createStarterCategoriesAction,
  deleteCategoryAction,
  updateCategoryAction,
} from "./category-actions";
import { PageTitle } from "@/components/dashboard/page-title";

// An item needs at least this many recorded prices before its trend is
// considered meaningful enough to show — see REQUIREMENTS.md's "Cost
// analyzer" subsection.
const MIN_PRICE_POINTS_FOR_TREND = 3;
// Cap the monthly spending chart to the most recent N months so it stays
// readable once a household has years of price history.
const MAX_SPENDING_MONTHS = 12;
// PERF-12: how far back the cost analyzer reads PriceHistory — the current
// month plus the 11 before it, which is exactly the spending chart's span.
const PRICE_HISTORY_WINDOW_MONTHS = MAX_SPENDING_MONTHS;
// Same cap, for the "Fixed income & costs" trend chart.
const MAX_FIXED_TREND_MONTHS = 12;
// How far back (in months) computeSafeToSpend and computeTemplateStatuses
// need to see past the month currently being viewed: the former looks for a
// category's most recent `isRecurring` transaction dated *before* that
// month to estimate a bill that hasn't posted yet, and the latter needs a
// YEARLY RecurringTemplate's whole calendar year to tell whether it's
// already been paid (see SCALE-F, BACKLOG.md). 12 months covers every
// WEEKLY/MONTHLY/YEARLY cadence in the common case — a YEARLY template paid
// *later* in the same calendar year than the month being viewed is the one
// edge case this trades away, the same trade-off MAX_FIXED_TREND_MONTHS's
// trailing window already makes for the fixed-cost trend chart below.
// GAP-21's category rollover reads the same window: its carry never reaches
// further back than January of the viewed month's year (at most 11 months;
// see src/lib/budget-rollover-calc.ts), so it needs no query of its own.
const RECURRING_LOOKBACK_MONTHS = 12;

// SCALE-J: the cost analyzer (PriceHistory, below) is the one section of
// this page with no data dependency on anything BudgetTabsSection computes
// — it doesn't touch Transaction, RecurringTemplate or HouseholdMember at
// all — so it gets its own Suspense boundary/query instead of sitting in
// BudgetTabsSection's Promise.all. Previously it was fetched with a plain
// `await` *after* that Promise.all resolved (see git history), so a slow
// PriceHistory query added its own latency on top of every other query's
// instead of overlapping with them; isolating it here both runs it
// concurrently with BudgetTabsSection's own fetch and, since it's read by
// only this one component, lets Insights render everything else the moment
// BudgetTabsSection's own data is ready without waiting on this query too.
async function CostAnalyzerSection({
  householdId,
  dict,
  locale,
  hideAmounts,
  currencyCode,
}: {
  householdId: string;
  dict: Dictionary["budget"]["costAnalyzer"];
  locale: Locale;
  hideAmounts: boolean;
  currencyCode: string | null;
}) {
  // `store` (GAP-6) is optional and mostly null on older rows — it's only
  // ever set when the household typed one in on a receipt scan/register
  // (see applyReceiptScanAction/registerReceiptAction).
  //
  // GAP-17: alongside it, items whose expiry date fell in this or last
  // month and has already passed — the only rows computeExpiredWaste can
  // ever count. Same Suspense boundary and household scope rather than its
  // own section, since it's one small read on InventoryItem.
  //
  // GAP-33: and every item currently in stock, for the "on hand now" value
  // shown next to it — two columns per row, same scope again.
  //
  // GAP-34: and the inventory ids of every unchecked row on the household's
  // ACTIVE lists — the "basket" the whole-list store comparison prices.
  // Only the ids: the prices come from priceHistoryRows, already fetched.
  const now = new Date();
  const thisMonthStart = getMonthStart(now);
  const lastMonthStart = addMonths(thisMonthStart, -1);
  const priceHistoryWindowStart = addMonths(thisMonthStart, -(PRICE_HISTORY_WINDOW_MONTHS - 1));
  const [priceHistoryRows, expiredCandidates, inStockItems, pendingListItems] = await Promise.all([
    // PERF-12: only the trailing PRICE_HISTORY_WINDOW_MONTHS, not every
    // purchase since the household started. Every figure below is "recent"
    // by definition (the spending bars show 12 months, a trend is first →
    // latest price, a store comparison the last price per store), so older
    // rows only made this query, and the JS passes over it, grow forever.
    prisma.priceHistory.findMany({
      where: { inventoryItem: { householdId }, date: { gte: priceHistoryWindowStart } },
      include: { inventoryItem: { select: { id: true, name: true } } },
      orderBy: { date: "asc" },
    }),
    prisma.inventoryItem.findMany({
      where: { householdId, expiresAt: { gte: lastMonthStart, lt: now } },
      select: {
        id: true,
        name: true,
        quantity: true,
        expiresAt: true,
        expiresAtEstimated: true,
        lastKnownPrice: true,
        updatedAt: true,
      },
    }),
    prisma.inventoryItem.findMany({
      where: { householdId, quantity: { gt: 0 } },
      select: { quantity: true, lastKnownPrice: true },
    }),
    prisma.shoppingListItem.findMany({
      where: {
        purchased: false,
        inventoryItemId: { not: null },
        shoppingList: { householdId, status: "ACTIVE" },
      },
      select: { inventoryItemId: true },
    }),
  ]);
  // This month is the recap itself, last month one line of context — no
  // further back, since the snapshot it's derived from decays (a restock
  // re-estimates the date; see expired-waste.ts's doc comment).
  const expiredThisMonth = computeExpiredWaste(expiredCandidates, thisMonthStart, getMonthEnd(now), now);
  const expiredLastMonth = computeExpiredWaste(expiredCandidates, lastMonthStart, thisMonthStart, now);
  const stockValue = computeStockValue(inStockItems);

  const monthlyTotals = new Map<string, number>();
  for (const row of priceHistoryRows) {
    const key = toMonthKey(row.date);
    monthlyTotals.set(key, (monthlyTotals.get(key) ?? 0) + row.price);
  }
  const monthlySpending: MonthlySpendPoint[] = [...monthlyTotals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-MAX_SPENDING_MONTHS)
    .map(([month, total]) => ({ month, total }));

  const pointsByItem = new Map<string, ItemPriceTrend>();
  for (const row of priceHistoryRows) {
    const point = { date: row.date, price: row.price };
    const existing = pointsByItem.get(row.inventoryItemId);
    if (existing) {
      existing.points.push(point);
    } else {
      pointsByItem.set(row.inventoryItemId, {
        id: row.inventoryItemId,
        name: row.inventoryItem.name,
        points: [point],
        changePercent: 0,
      });
    }
  }
  // GAP-6: which store was cheapest "last time" for an item bought at ≥2
  // distinct stores — independent of MIN_PRICE_POINTS_FOR_TREND above, since
  // two rows at two different stores is already a meaningful comparison
  // even if it isn't (yet) enough purchase history for a trend line. See
  // computeCheapestStoreComparisons's doc comment for the "last recorded
  // price per store, not lowest ever" rule this follows.
  const storeRows = priceHistoryRows.map((row) => ({
    inventoryItemId: row.inventoryItemId,
    itemName: row.inventoryItem.name,
    price: row.price,
    store: row.store,
    date: row.date,
  }));
  const storeComparisons = computeCheapestStoreComparisons(storeRows);
  // GAP-34: the same rows, summed per store over what's on the list right
  // now. null (→ empty state) under MIN_BASKET_ITEMS qualifying items.
  const basketComparison = computeBasketStoreComparison(
    storeRows,
    pendingListItems.flatMap((item) => (item.inventoryItemId ? [item.inventoryItemId] : [])),
  );

  const itemTrends: ItemPriceTrend[] = [...pointsByItem.values()]
    .filter((item) => item.points.length >= MIN_PRICE_POINTS_FOR_TREND)
    .map((item) => {
      const first = item.points[0].price;
      const last = item.points[item.points.length - 1].price;
      const changePercent = first === 0 ? 0 : ((last - first) / first) * 100;
      return { ...item, changePercent };
    })
    .sort((a, b) => b.points.length - a.points.length);

  return (
    <CostAnalyzer
      monthlySpending={monthlySpending}
      itemTrends={itemTrends}
      storeComparisons={storeComparisons}
      basketComparison={basketComparison}
      expiredThisMonth={expiredThisMonth}
      expiredLastMonth={expiredLastMonth}
      stockValue={stockValue}
      dict={dict}
      locale={locale}
      hideAmounts={hideAmounts}
      currencyCode={currencyCode}
    />
  );
}

function CostAnalyzerSkeleton({ label }: { label: string }) {
  return (
    <div className="flex animate-pulse flex-col gap-4" role="status" aria-label={label}>
      <div className="list-bleed h-40 rounded-lg border bg-muted/40" />
      <div className="list-bleed grid gap-3 sm:grid-cols-2">
        {Array.from({ length: 2 }).map((_, i) => (
          <div key={i} className="h-28 rounded-lg border bg-muted/40" />
        ))}
      </div>
    </div>
  );
}

// SCALE-J: everything else on this page — Overview's Safe to spend/due
// widget, Manage's recurring templates + categories, the Transactions tab
// and Insights' period summary/fixed-cost trend/balances — funnels into one
// client component (BudgetTabs) that needs categories/safeToSpend/
// dueTemplates/members as plain props (not further Suspense-streamable
// ReactNode) to decide what to render at all, so unlike the cost analyzer
// above there's no clean way to split these into independently-streamed
// pieces without restructuring BudgetTabs itself (shared with the personal
// budget page) into accepting every one of those as its own Suspense slot —
// judged not worth the risk/complexity for this pass. They're kept together
// in one Suspense boundary instead, still a real win over the previous
// all-or-nothing page: the static title above and the read-only banner (no
// DB dependency, see BudgetPage) now render immediately, and this section's
// own query batch runs concurrently with CostAnalyzerSection's instead of
// blocking on it.
async function BudgetTabsSection({
  householdId,
  userId,
  dict,
  locale,
  hideAmounts,
  currencyCode,
  monthStart,
  monthEnd,
  monthKey,
  currentMonthKey,
  startDay,
  recurringLookbackStart,
  trendWindowStart,
  trendWindowEnd,
  now,
  readOnly,
  canChangeCurrency,
  householdParam,
  householdName,
  openPrices,
}: {
  householdId: string;
  userId: string;
  dict: Dictionary;
  locale: Locale;
  hideAmounts: boolean;
  // GAP-13: the *viewed* household's display currency (see BudgetPage).
  currencyCode: string | null;
  monthStart: Date;
  monthEnd: Date;
  monthKey: string;
  // UX-134: today's period key and the household's budget month start day.
  currentMonthKey: string;
  startDay: number;
  recurringLookbackStart: Date;
  trendWindowStart: Date;
  trendWindowEnd: Date;
  now: Date;
  readOnly: boolean;
  // UX-73: owner of the household on screen, and not in F1's read-only view.
  canChangeCurrency: boolean;
  householdParam: string | undefined;
  // UX-110: the viewed household's name, for the onboarding copy.
  householdName: string;
  // `?prices=1`: open Insights' grocery-prices disclosure, for a price-spike
  // notification's link.
  openPrices: boolean;
}) {
  const {
    categories,
    monthTransactions,
    recurringLookbackTransactions,
    fixedTrendTransactions,
    householdMembers,
    recurringTemplates,
    recurringTemplateAcks,
    splitTransactions,
    memberSettlements,
    memberSettlementSums,
    savingsTotals,
    plannedExpenses,
    latestTransactions,
  } = await loadBudgetTabsData({
    householdId,
    monthStart,
    monthEnd,
    recurringLookbackStart,
    trendWindowStart,
    trendWindowEnd,
  });

  const categoryRows = categories.map((c) => ({
    id: c.id,
    name: c.name,
    type: c.type,
    monthlyLimit: c.monthlyLimit,
    rolloverEnabled: c.rolloverEnabled,
    goalAmount: c.goalAmount,
    goalDate: c.goalDate,
  }));

  // defaultSplitWeight: GAP-93, seeds every new split in the dialogs below.
  const memberOptions = householdMembers.map((m) => ({
    id: m.id,
    displayName: m.user.displayName,
    defaultSplitWeight: m.defaultSplitWeight,
  }));
  const currentMemberId = householdMembers.find((m) => m.userId === userId)?.id ?? "";

  // monthTransactions is already scoped to [monthStart, monthEnd) by the
  // query above — fed to TransactionList and categoryTotals. The
  // fixed-trend/template-status calcs and the settle-up balances further
  // down each need their own broader window, so they read from
  // recurringLookbackTransactions/fixedTrendTransactions/splitTransactions
  // instead (see their query comments above).
  const transactionRows = monthTransactions.map((t) => ({
    id: t.id,
    categoryId: t.categoryId,
    categoryName: t.category.name,
    type: t.type,
    amount: t.amount,
    description: t.description,
    date: t.date,
    isRecurring: t.isRecurring,
    recurrenceFrequency: t.recurrenceFrequency,
    splits: t.splits.map((s) => ({
      householdMemberId: s.householdMemberId,
      amountOwed: s.amountOwed,
      amountPaid: s.amountPaid,
    })),
    canSplitByCategory: canSplitByCategory(t),
  }));

  // --- Household expense splitting: "who owes whom" -----------------------
  // See REQUIREMENTS.md's "Household expense splitting" subsection. Only
  // meaningful once a household has more than one member; all netting/
  // debt-simplification logic lives in src/lib/settle-up-calc.ts so it's
  // unit-testable without Prisma, same convention as src/lib/safe-to-spend-calc.ts.
  // Covers every split bill and repayment the household has (see
  // splitTransactions's query comment), not just the viewed month: a debt
  // carries over until it's cleared instead of silently resetting each month.
  const hasSplitting = memberOptions.length > 1;
  const settlements = hasSplitting
    ? simplifyDebts(
        computeNetBalances(
          splitTransactions.map((t) => ({ amount: t.amount, splits: t.splits })),
          memberSettlementSums.map((m) => ({
            fromMemberId: m.fromMemberId,
            toMemberId: m.toMemberId,
            amount: m._sum.amount ?? 0,
          })),
        ),
      )
    : [];
  // GAP-7: Swish numbers for the transfers the signed-in member has to pay.
  // Swish only moves SEK. A household that has picked a display currency
  // (GAP-13) is taken at its word, so the link disappears for anything but
  // SEK; one that hasn't keeps the pre-GAP-13 assumption that amounts are in
  // HOUSEHOLD_BASE_CURRENCY, so the link still shows exactly as before.
  const swishNumbers = swishNumbersForPayer({
    settlements,
    payerMemberId: currentMemberId,
    members: householdMembers.map((m) => ({ id: m.id, swishNumber: m.user.swishNumber })),
    currencyCode: currencyCode ?? HOUSEHOLD_BASE_CURRENCY,
  });
  const unpaidBills: UnpaidBillRow[] = splitTransactions
    .map((t) => ({
      id: t.id,
      name: t.description || t.category.name,
      date: t.date,
      leftDue: remainingDue({ amount: t.amount, splits: t.splits }),
    }))
    .filter((t) => t.leftDue > 0);
  const repayments: RepaymentRow[] = memberSettlements.map((m) => ({
    id: m.id,
    fromMemberId: m.fromMemberId,
    toMemberId: m.toMemberId,
    amount: m.amount,
    date: m.date,
  }));

  // Savings is neither income nor a cost (see TransactionType's doc comment
  // in schema.prisma) — tracked separately rather than folded into income or
  // expense. See src/lib/budget/category-totals.ts (MAINT-131).
  const { incomeByCategory, expenseByCategory, savingsByCategory, income, expense, savings } = categoryTotals(
    monthTransactions.map((t) => ({
      categoryId: t.categoryId,
      categoryName: t.category.name,
      type: t.type,
      amount: t.amount,
    })),
  );

  // --- Recurring templates --------------------------------------------------
  // See src/lib/recurring-template-calc.ts's doc comments for the "accounted for"
  // model. Paused (inactive) templates get their own section in the panel
  // instead of a status, since "due/acknowledged/posted" is meaningless
  // while a template isn't running. Fed recurringLookbackTransactions (not
  // monthTransactions) since a YEARLY template's period can span months
  // outside the one being viewed — see RECURRING_LOOKBACK_MONTHS's doc
  // comment above.
  const activeRecurringTemplates = recurringTemplates.filter((t) => t.active);
  const templateStatusRows = computeTemplateStatuses({
    templates: activeRecurringTemplates,
    transactions: recurringLookbackTransactions.map((t) => ({
      recurringTemplateId: t.recurringTemplateId,
      date: t.date,
    })),
    acks: recurringTemplateAcks,
    referenceDate: monthStart,
    monthEnd,
    startDay,
  });

  // --- Planned bills (BUDGET-8) ---------------------------------------------
  const plannedExpenseRows: PlannedExpenseRow[] = plannedExpenses.map((p) => ({
    id: p.id,
    name: p.name,
    amount: p.amount,
    dueDate: p.dueDate,
    categoryId: p.categoryId,
    categoryName: p.category.name,
    type: plannedItemType(p.category.type),
    status: getPlannedExpenseStatus(
      { dueDate: p.dueDate, paidAt: p.transaction?.date ?? null },
      monthStart,
      monthEnd,
    ),
    paidAt: p.transaction?.date ?? null,
    splits: p.splits.map((s) => ({ householdMemberId: s.householdMemberId, amountOwed: s.amountOwed })),
  }));

  // --- Safe to spend --------------------------------------------------------
  // "Remaining after expenses and savings" — see REQUIREMENTS.md's "Safe to
  // spend" subsection: this month's income so far minus expenses and
  // savings so far, minus every recurring item (bill or saving) still due
  // this month, plus the older transaction-based estimate for categories
  // without a recurring item. All pure logic lives in computeSafeToSpend
  // (@/lib/safe-to-spend-calc.ts) so it's unit-testable without Prisma; fed
  // recurringLookbackTransactions (not monthTransactions) since that estimate
  // needs to look further back than the viewed month to find a category's
  // most recent recurring transaction — see RECURRING_LOOKBACK_MONTHS's doc
  // comment above.
  const limitEnvelopes = categoryEnvelopes({
    categories,
    transactions: recurringLookbackTransactions,
    monthStart,
    monthEnd,
    startDay,
  });
  const {
    safeToSpend,
    breakdown: safeToSpendBreakdown,
    expectedRecurring,
    status: safeToSpendStatus,
  } = computeSafeToSpend({
    transactions: recurringLookbackTransactions.map((t) => ({
      categoryId: t.categoryId,
      categoryName: t.category.name,
      type: t.type,
      amount: t.amount,
      date: t.date,
      isRecurring: t.isRecurring,
    })),
    monthStart,
    monthEnd,
    incomeSoFar: income,
    expenseSoFar: expense,
    savingsSoFar: savings,
    templates: templateStatusRows.map((row) => ({
      id: row.template.id,
      name: row.template.name,
      categoryId: row.template.categoryId,
      type: row.template.type,
      amount: row.template.amount,
      status: row.status,
    })),
    plannedExpenses: plannedExpenseRows.map(({ id, name, amount, status, type, categoryId }) => ({
      id,
      name,
      amount,
      status,
      type,
      categoryId,
    })),
    // UX-138: what is still unspent of each limit is held back too.
    categoryLimits: limitEnvelopes,
  });
  // UX-39: where that number lands at month end at this month's everyday
  // pace — null unless the viewed month is the current one.
  const safeToSpendProjection = projectMonthEnd({
    safeToSpend,
    transactions: monthTransactions,
    monthStart,
    monthEnd,
    today: now,
    excludeCategoryIds: new Set(limitEnvelopes.map((e) => e.id)),
  });
  const safeToSpendDaily = dailyAllowance({ safeToSpend, monthStart, monthEnd, today: now });
  const recurringTemplateRows: RecurringTemplateListRow[] = templateStatusRows.map((row) => {
    // F7: who ran "Mark accounted for" for this period, if it was
    // acknowledged rather than posted — resolved from the matching
    // RecurringTemplateAck row's createdByUserId via the household-member
    // list already fetched above, same plain-string-id-to-name lookup
    // InventoryItem.updatedByUserId's UI uses.
    const ack =
      row.status === "acknowledged"
        ? recurringTemplateAcks.find(
            (a) => a.recurringTemplateId === row.template.id && a.periodKey === row.periodKey,
          )
        : undefined;
    const acknowledgedByName = ack?.createdByUserId
      ? (householdMembers.find((m) => m.userId === ack.createdByUserId)?.user.displayName ?? null)
      : null;

    return {
      id: row.template.id,
      name: row.template.name,
      categoryId: row.template.categoryId,
      categoryName: row.template.category.name,
      amount: row.template.amount,
      frequency: row.template.frequency,
      dayOfMonth: row.template.dayOfMonth,
      status: row.status,
      acknowledgedByName,
      splits: row.template.splits.map((s) => ({
        householdMemberId: s.householdMemberId,
        amountOwed: s.amountOwed,
      })),
    };
  });
  const pausedRecurringTemplateRows = pausedTemplateRows(recurringTemplates, { withSplits: true });

  // --- Fixed income & costs summary -----------------------------------------
  // The "core of the budget" headline — see computeFixedMonthlySummary's doc
  // comment. Fed every template (active and paused; the calc filters active
  // itself) rather than just activeRecurringTemplates, so it stays symmetric
  // with computeTemplateStatuses's own internal filtering above. Both calcs
  // also filter out templates created on or after monthEnd internally, so a
  // past month's view doesn't backward-propagate templates that didn't exist
  // yet.
  const fixedMonthlySummary = computeFixedMonthlySummary(recurringTemplates, monthEnd);
  // fixedTrendTransactions's query above already selects exactly this shape
  // and window (trailing MAX_FIXED_TREND_MONTHS months ending at `now`,
  // template-linked only), so it's passed straight through with no mapping.
  const fixedMonthlyTotals = computeRecurringMonthlyTotals({
    transactions: fixedTrendTransactions,
    referenceDate: now,
    monthsBack: MAX_FIXED_TREND_MONTHS,
    startDay,
  });
  // Per-item breakdown behind the totals above, folded away under the
  // trend — same shape/component as PeriodSummary's per-category breakdown
  // (see category-breakdown.tsx).
  const fixedIncomeBreakdown = computeRecurringBreakdown(recurringTemplates, "INCOME", monthEnd).map(
    (item) => ({ id: item.id, name: item.name, total: item.monthlyAmount }),
  );
  const fixedExpenseBreakdown = computeRecurringBreakdown(recurringTemplates, "EXPENSE", monthEnd).map(
    (item) => ({ id: item.id, name: item.name, total: item.monthlyAmount }),
  );
  const budgetBalanceStatus = computeBudgetBalanceStatus(fixedMonthlySummary);

  // --- Setup tab: bills & income + categories --------------------------------
  // Grouped together — both are setup/maintenance actions you reach for far
  // less often than logging a transaction, so they share one tab instead of
  // categories being duplicated across the page (see budget-tabs.tsx's doc
  // comment). The tab's value stays "manage" so old links keep working.
  const manage = (
    <div className="flex flex-col gap-6">
      <BillsAndIncomePanel
        templates={recurringTemplateRows}
        pausedTemplates={pausedRecurringTemplateRows}
        plannedRows={plannedExpenseRows}
        categories={categoryRows}
        members={memberOptions}
        currentMemberId={currentMemberId}
        monthKey={monthKey}
        dict={dict.budget}
        locale={locale}
        currencyCode={currencyCode}
        onTogglePause={setRecurringTemplateActiveAction}
        onDeleteTemplate={deleteRecurringTemplateAction}
        onAcknowledge={acknowledgeTemplatePeriodAction}
        onUnacknowledge={unacknowledgeTemplatePeriodAction}
        createTemplateAction={createRecurringTemplateAction}
        updateTemplateAction={updateRecurringTemplateAction}
        createPlannedAction={createPlannedExpenseAction}
        updatePlannedAction={updatePlannedExpenseAction}
        onDeletePlanned={deletePlannedExpenseAction}
        createTransactionAction={createTransactionAction}
        updateTransactionAction={updateTransactionAction}
      />
      <CategoryManager
        categories={categoryRows}
        dict={dict.budget}
        createAction={createCategoryAction}
        updateAction={updateCategoryAction}
        deleteAction={deleteCategoryAction}
      />
    </div>
  );

  const transactionsTab = (
    <div className="flex flex-col gap-6">
      <TransactionList
        transactions={transactionRows}
        categories={categoryRows}
        members={memberOptions}
        currentMemberId={currentMemberId}
        dict={dict.budget}
        locale={locale}
        currencyCode={currencyCode}
        todayKey={localDateKey(now)}
        onDelete={deleteTransactionAction}
        createAction={createTransactionAction}
        updateAction={updateTransactionAction}
        splitByCategoryAction={splitTransactionAction}
        readOnly={readOnly}
      />
      {/* Below the list (phone pass, Oct 2026): exporting is rare, and at
          the top it was the first thing on the tab, above the rows people
          came for. The export route always exports the active household,
          so it's hidden while another household is on screen rather than
          handing back a different household's CSV. */}
      {!readOnly && transactionRows.length > 0 && (
        <div className="flex justify-start">
          <ExportButton href="/dashboard/budget/export" label={dict.export.button} />
        </div>
      )}
    </div>
  );

  // UX-108: the rows Insights draws "Expenses by category" from, also what
  // the Overview's near-or-over-limit list reads, so both agree. GAP-12
  // limits, GAP-21 rollover (read from the lookback window rather than
  // monthTransactions), UX-39 sparkline history.
  const expenseRows = withSpendHistory(
    withCategoryRollover(
      withCategoryLimits(expenseByCategory, categories),
      categories,
      recurringLookbackTransactions,
      monthStart,
      startDay,
    ),
    recurringLookbackTransactions,
    monthStart,
    "EXPENSE",
    SPEND_HISTORY_MONTHS,
    startDay,
    // Design review (Oct 2026): "vs usual" compares up to the same day.
    now,
  );
  const limitAlerts = categoriesNearLimit(expenseRows).map((alert) => ({
    ...alert,
    href: resolveCategoryFilter(alert.id, categoryRows)
      ? budgetHref("/dashboard/budget", { month: monthKey, household: householdParam, tab: "transactions", category: alert.id })
      : null,
  }));

  // "{Month} at a glance", leading Insights (design review, Oct 2026: it
  // made the Overview too long, M6): this month against the one
  // before, cut at the same day while this one is running (previousCutoff).
  // The lookback window already holds last month, so no extra query.
  const previousPeriod = periodBounds(toMonthKey(addMonths(parseMonthKey(monthKey), -1)), startDay);
  const cutoff = previousCutoff({ current: { start: monthStart, end: monthEnd }, previous: previousPeriod, today: now });
  const monthNameFormat = new Intl.DateTimeFormat(locale, { month: "long" });
  const glance = (
    <MonthAtAGlance
      current={{ income, expense, savings, left: income - expense - savings }}
      previous={totalsOf(
        recurringLookbackTransactions.filter((t) => t.date >= previousPeriod.start && t.date < cutoff.end),
      )}
      partial={cutoff.partial}
      monthName={monthNameFormat.format(parseMonthKey(monthKey))}
      previousMonthName={monthNameFormat.format(addMonths(parseMonthKey(monthKey), -1))}
      standOuts={standOuts(expenseRows)}
      dict={dict.budget.glance}
      locale={locale}
      hideAmounts={hideAmounts}
      currencyCode={currencyCode}
    />
  );

  // GAP-98: everything logged in the 6 months ending at the viewed one, from
  // the same lookback window.
  const incomeVsExpenses = monthlyTotalsOf(recurringLookbackTransactions, { monthKey, startDay });

  // Selected month's income/expense/savings breakdown, on Insights. It used
  // to sit on Overview too, where it repeated Safe to spend's totals as four
  // more stat cards (phone pass, Oct 2026).
  const periodSummary = (
    <PeriodSummary
      income={income}
      expense={expense}
      savings={savings}
      incomeByCategory={incomeByCategory}
      // GAP-12: attach each category's monthly limit (and add capped
      // categories with nothing spent yet) for the capped-bar rendering.
      // Kept out of expenseByCategory itself, which also feeds the
      // expense total above. GAP-21: rollover-enabled rows then get their
      // carried balance from earlier months, read from the lookback window
      // (see RECURRING_LOOKBACK_MONTHS) rather than monthTransactions.
      // UX-39: each row's "vs usual" history comes from the same window.
      expenseByCategory={expenseRows}
      savingsByCategory={savingsByCategory}
      // P3: each of the viewer's own categories drills into Transactions,
      // filtered to it, for the same month.
      categoryHref={(id) =>
        resolveCategoryFilter(id, categoryRows)
          ? budgetHref("/dashboard/budget", { month: monthKey, household: householdParam, tab: "transactions", category: id })
          : null
      }
      dict={dict.budget.summary}
      locale={locale}
      hideAmounts={hideAmounts}
      currencyCode={currencyCode}
    />
  );

  // GAP-22: progress towards each SAVINGS category's goal, as of today
  // (`now`, not the viewed month — see SavingsGoals's doc comment).
  const savingsGoals = (
    <SavingsGoals
      goals={savingsGoalRows(
        categories,
        new Map(savingsTotals.map((row) => [row.categoryId, row._sum.amount ?? 0])),
        now,
      )}
      dict={dict.budget.savingsGoals}
      locale={locale}
      hideAmounts={hideAmounts}
      currencyCode={currencyCode}
    />
  );

  // UX-114: who owes whom is the one thing here somebody has to act on (it
  // carries "Clear debt"). Budget redesign (Oct 2026): when there is a debt
  // it moves to the Overview, under Needs attention, where the Personal
  // Budget's "Settle up" link lands; it used to lead Insights, two tabs from
  // where anyone looks. With nothing owed it stays last on Insights, where
  // it's just a record (and the repayment history).
  const hasDebt = settlements.length > 0 || unpaidBills.length > 0;
  const balances = hasSplitting ? (
    <HouseholdBalances
      settlements={settlements}
      unpaidBills={unpaidBills}
      repayments={repayments}
      members={memberOptions}
      currentMemberId={currentMemberId}
      swishNumbers={swishNumbers}
      dict={dict.budget.balances}
      locale={locale}
      currencyCode={currencyCode}
      onRecordRepayment={recordSettlementAction}
      onDeleteRepayment={deleteSettlementAction}
    />
  ) : null;
  const insights = (
    <div className="flex flex-col gap-6">
      {glance}
      {periodSummary}
      <IncomeVsExpenses
        points={incomeVsExpenses}
        monthKey={monthKey}
        basePath="/dashboard/budget"
        householdParam={householdParam}
        dict={dict.budget.incomeVsExpenses}
        locale={locale}
        currencyCode={currencyCode}
      />
      <FixedBudgetSummary
        monthlyIncome={fixedMonthlySummary.monthlyIncome}
        monthlyExpense={fixedMonthlySummary.monthlyExpense}
        monthlySavings={fixedMonthlySummary.monthlySavings}
        monthlyTotals={fixedMonthlyTotals}
        balanceStatus={budgetBalanceStatus}
        incomeBreakdown={fixedIncomeBreakdown}
        expenseBreakdown={fixedExpenseBreakdown}
        addIncomeHref={budgetHref("/dashboard/budget", { month: monthKey, household: householdParam, tab: "transactions" })}
        dict={dict.budget.fixedSummary}
        locale={locale}
        hideAmounts={hideAmounts}
        currencyCode={currencyCode}
      />
      {/* Budget redesign (Oct 2026): up to six cards about groceries,
          prices, stores, stock and waste — useful, but not what people open
          a budget's Insights for — so they sit behind one disclosure instead
          of doubling the tab's length. SCALE-J: its own Suspense
          boundary/query — see CostAnalyzerSection's doc comment above. */}
      <details className="group flex flex-col" open={openPrices}>
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 self-start text-sm font-medium text-primary [&::-webkit-details-marker]:hidden">
          <ChevronDown className="size-4 transition-transform group-open:rotate-180" aria-hidden />
          {dict.budget.costAnalyzer.disclosure}
        </summary>
        <div className="pt-3">
          <Suspense fallback={<CostAnalyzerSkeleton label={dict.common.loading} />}>
            <CostAnalyzerSection
              householdId={householdId}
              dict={dict.budget.costAnalyzer}
              locale={locale}
              hideAmounts={hideAmounts}
              currencyCode={currencyCode}
            />
          </Suspense>
        </div>
      </details>
      {!hasDebt && balances}
    </div>
  );

  return (
    <LazyDialogErrorMessage message={dict.errors.generic}>
      <BudgetTabs
        dict={dict.budget}
        locale={locale}
        currencyCode={currencyCode}
        monthKey={monthKey}
        currentMonthKey={currentMonthKey}
        budgetMonthStartDay={startDay}
        basePath="/dashboard/budget"
        householdParam={householdParam}
        readOnly={readOnly}
        categories={categoryRows}
        safeToSpendAmount={safeToSpend}
        safeToSpendStatus={safeToSpendStatus}
        safeToSpendBreakdown={safeToSpendBreakdown}
        safeToSpendExpectedRecurring={expectedRecurring}
        safeToSpendProjection={safeToSpendProjection}
        safeToSpendDaily={safeToSpendDaily}
        limitAlerts={limitAlerts}
        settleUp={hasDebt ? balances : null}
        dueTemplates={recurringTemplateRows.filter((r) => r.status === "due")}
        hasRecurringTemplates={activeRecurringTemplates.length > 0}
        hadRecurringTemplatesInMonth={recurringTemplateRows.length > 0}
        plannedDue={plannedExpenseRows.filter((r) => isPlannedItemCounted(r.status, r.type))}
        members={memberOptions}
        currentMemberId={currentMemberId}
        createTransactionAction={createTransactionAction}
        updateTransactionAction={updateTransactionAction}
        deleteTransactionAction={deleteTransactionAction}
        recentCategoryIds={recentCategoryIds(latestTransactions)}
        onAcknowledgeTemplate={acknowledgeTemplatePeriodAction}
        onLogTemplateAsIs={logRecurringTemplateAction}
        savingsGoals={savingsGoals}
        onboarding={<BudgetOnboarding
            dict={dict.budget}
            body={format(dict.budget.onboarding.body, { household: householdName })}
            currency={{
              currencyCode,
              canChange: canChangeCurrency,
              locale,
              dict: dict.budget.onboarding,
              currencyDict: dict.household.currency,
            }}
            createCategoryAction={createCategoryAction}
            createStarterCategoriesAction={createStarterCategoriesAction}
          />}
        manage={manage}
        transactions={transactionsTab}
        insights={insights}
      />
    </LazyDialogErrorMessage>
  );
}

// Mirrors the tab bar (MonthNavigator + pill buttons) BudgetTabs renders
// once loaded, so the skeleton doesn't jump the page's layout when the real
// content swaps in.
function BudgetTabsSkeleton({ label }: { label: string }) {
  return (
    <div className="flex animate-pulse flex-col gap-6" role="status" aria-label={label}>
      <div className="flex items-center justify-between gap-2">
        <div className="h-9 w-9 rounded-md bg-muted" />
        <div className="h-6 w-32 rounded-md bg-muted" />
        <div className="h-9 w-9 rounded-md bg-muted" />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="h-9 w-64 rounded-md bg-muted" />
        <div className="h-9 w-32 rounded-md bg-muted" />
      </div>
      <div className="flex flex-col gap-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="h-24 rounded-lg border bg-muted/40" />
        ))}
      </div>
    </div>
  );
}

export default async function BudgetPage(props: PageProps<"/dashboard/budget">) {
  const [{ household, userId, role, households }, dict, locale, searchParams, hideAmounts] = await Promise.all([
    requireHousehold(),
    getDictionary(),
    getLocale(),
    props.searchParams,
    getHideAmounts(),
  ]);

  const monthParam = searchParams.month;
  const monthParamValue = Array.isArray(monthParam) ? monthParam[0] : monthParam;
  const now = new Date();

  // F1: "View in {household} Budget" links (from a shared row in Personal
  // Budget) carry an explicit `?household=` so this page shows the bill's
  // *actual* household, which can differ from the "active" one in the
  // session cookie once a user belongs to more than one. The param is only
  // trusted when it names one of the user's own households, and a
  // non-active household is shown read-only, since every budget action
  // writes to the active household. See resolveBudgetHouseholdView. Pure
  // (no DB) — resolved from `households`, already in hand from
  // requireHousehold() above — so the banner below renders immediately,
  // without waiting on BudgetTabsSection's own query batch.
  const { householdId, householdParam, readOnly } = resolveBudgetHouseholdView({
    param: searchParams.household,
    activeHouseholdId: household.id,
    memberHouseholdIds: households.map((h) => h.id),
  });
  const viewedHousehold = households.find((h) => h.id === householdId);
  const viewedHouseholdName = viewedHousehold?.name ?? household.name;
  // GAP-13: amounts carry the currency of the household on screen, which
  // is not the active one in F1's read-only view.
  const currencyCode = viewedHousehold ? viewedHousehold.currencyCode : household.currencyCode;
  // UX-134: the viewed household's budget month start day. The month tabs,
  // safe to spend and the recurring statuses all run on its periods, named
  // for the month they end in (day 25: "October" is 25 Sep to 24 Oct).
  const startDay = normalizeStartDay(
    viewedHousehold ? viewedHousehold.budgetMonthStartDay : household.budgetMonthStartDay,
  );
  const currentMonthKey = periodKeyOf(now, startDay);
  const monthKey = isMonthKey(monthParamValue) ? monthParamValue : currentMonthKey;
  const { start: monthStart, end: monthEnd } = periodBounds(monthKey, startDay);

  // Bounds for two of BudgetTabsSection's queries that need to see further
  // than just the viewed month — see RECURRING_LOOKBACK_MONTHS's and
  // MAX_FIXED_TREND_MONTHS's doc comments above. Computed here (pure, no DB)
  // so BudgetTabsSection doesn't need to recompute them itself.
  const keyMonthsAgo = (key: string, months: number) => toMonthKey(addMonths(parseMonthKey(key), -months));
  const recurringLookbackStart = periodBounds(keyMonthsAgo(monthKey, RECURRING_LOOKBACK_MONTHS), startDay).start;
  const trendWindowStart = periodBounds(keyMonthsAgo(currentMonthKey, MAX_FIXED_TREND_MONTHS - 1), startDay).start;
  const trendWindowEnd = periodBounds(currentMonthKey, startDay).end;

  return (
    <HideAmountsProvider hiddenOnServer={hideAmounts} saveFailedToast={dict.errors.requestFailed}>
      <BudgetRequestFailedMessage message={dict.errors.requestFailed}>
        <div className="flex flex-col gap-6">
          <BudgetPageHeader dict={dict.hideAmounts}>
            <PageTitle>{dict.budget.title}</PageTitle>
            {/* Phone pass (Oct 2026), P6: hidden on phones, where the title,
                month bar and tabs already filled ~40% of the first screen
                before any number showed. */}
            <p className="text-sm text-muted-foreground max-sm:hidden">{dict.budget.subtitle}</p>
            {/* UX-110: phones get one line saying what this budget is for. */}
            <p className="text-sm text-muted-foreground sm:hidden">
              {format(dict.budget.purpose, { household: viewedHouseholdName })}
            </p>
          </BudgetPageHeader>

          {readOnly && (
            <ReadOnlyHouseholdBanner
              householdId={householdId}
              householdName={viewedHouseholdName}
              activeHouseholdName={household.name}
              returnTo={`/dashboard/budget?month=${monthKey}`}
              dict={dict.budget.readOnlyHousehold}
            />
          )}

          <Suspense fallback={<BudgetTabsSkeleton label={dict.common.loading} />}>
            <BudgetTabsSection
              householdId={householdId}
              householdName={viewedHouseholdName}
              userId={userId}
              dict={dict}
              locale={locale}
              hideAmounts={hideAmounts}
              currencyCode={currencyCode}
              monthStart={monthStart}
              monthEnd={monthEnd}
              monthKey={monthKey}
              currentMonthKey={currentMonthKey}
              startDay={startDay}
              recurringLookbackStart={recurringLookbackStart}
              trendWindowStart={trendWindowStart}
              trendWindowEnd={trendWindowEnd}
              now={now}
              readOnly={readOnly}
              canChangeCurrency={!readOnly && role === "OWNER"}
              householdParam={householdParam}
              openPrices={searchParams.prices === "1"}
            />
          </Suspense>
        </div>
      </BudgetRequestFailedMessage>
    </HideAmountsProvider>
  );
}
