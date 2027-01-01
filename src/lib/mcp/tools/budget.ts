import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { fail } from "@/lib/actions/errors";
import { dayKey, todayKey } from "@/lib/mcp/context";
import { fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import {
  REFUND_ADD_HELP,
  REFUND_EDIT_HELP,
  TRANSACTION_LIST_HELP,
  allowDuplicate,
  categoryFormValues,
  categorySettings,
  categoryType,
  dateKey,
  findTransactions,
  frequency,
  lightTransaction,
  newCategoryFormValues,
  paidSplit,
  refundFlag,
  sameMoney,
  sameSplit,
  shareSplit,
  splitFormValues,
  splitOut,
  transactionSearch,
  withinRetryWindow,
} from "@/lib/mcp/tools/budget-shared";
import { asTyped, isRefund } from "@/lib/refund-calc";
import {
  addMonths,
  normalizeStartDay,
  parseMonthKey,
  periodBounds,
  periodKeyOf,
  RECURRING_LOOKBACK_MONTHS,
  toMonthKey,
} from "@/lib/budget-date-utils";
import { categoryTotals } from "@/lib/budget/category-totals";
import { loadUnsettledSplitBills } from "@/lib/budget/load-budget-tabs-data";
import { loadPriceInsights } from "@/lib/budget/load-price-insights";
import { lastStorePrices } from "@/lib/cheapest-store-calc";
import { loadHouseholdSafeToSpend } from "@/lib/household-safe-to-spend";
import type { ExpiredWasteSummary } from "@/lib/inventory/expired-waste";
import { round2 } from "@/lib/math";
import { ackPeriodKeyWindow, computeTemplateStatuses } from "@/lib/recurring-template-calc";
import { getPlannedExpenseStatus, plannedItemType } from "@/lib/planned-expense-calc";
import { computeNetBalances, remainingDue, simplifyDebts } from "@/lib/settle-up-calc";
import {
  createTransactionAction,
  deleteTransactionAction,
  updateTransactionAction,
} from "@/app/dashboard/budget/transaction-actions";
import {
  createCategoryAction,
  deleteCategoryAction,
  updateCategoryAction,
} from "@/app/dashboard/budget/category-actions";
import {
  acknowledgeTemplatePeriodAction,
  createRecurringTemplateAction,
  deleteRecurringTemplateAction,
  logRecurringTemplateAction,
  setRecurringTemplateActiveAction,
  unacknowledgeTemplatePeriodAction,
  updateRecurringTemplateAction,
} from "@/app/dashboard/budget/recurring-actions";
import {
  createPlannedExpenseAction,
  deletePlannedExpenseAction,
  updatePlannedExpenseAction,
} from "@/app/dashboard/budget/planned-expense-actions";
import { deleteSettlementAction, recordSettlementAction } from "@/app/dashboard/budget/settlement-actions";

// The household budget. Amounts are in the household's currency
// (get_household), as plain numbers. Every write goes through the Budget
// page's own Server Action, so the same category, split, recurring and
// planned-bill checks apply (MCP-1, MCP-6). The reads query Prisma scoped by
// the session's household and feed the page's own calculators
// (category-totals, safe to spend, template statuses, settle-up), so an
// assistant sees the numbers a member sees. The personal budget is in
// personal-budget.ts.

// The Balances card lists this many recent repayments.
const RECENT_REPAYMENTS = 10;
// The most rows get_price_insights gives in each of its item lists.
const MAX_INSIGHT_ITEMS = 200;

/** The first MAX_INSIGHT_ITEMS of a list, and whether that left any out. */
function capped<T, R>(rows: T[], toRow: (row: T) => R) {
  return {
    total: rows.length,
    truncated: rows.length > MAX_INSIGHT_ITEMS,
    items: rows.slice(0, MAX_INSIGHT_ITEMS).map(toRow),
  };
}

/** One month of the "Went past its date" card. */
function expiredOut({ items, ...sums }: ExpiredWasteSummary) {
  return {
    ...sums,
    ...capped(items, ({ id, expiresAt, ...item }) => ({ itemId: id, ...item, expiresAt: dayKey(expiresAt) })),
  };
}

/** The household's budget period that `date` (default today) falls in. */
async function budgetPeriod(startDayValue: number | null | undefined, date?: string) {
  const startDay = normalizeStartDay(startDayValue);
  const reference = new Date(`${date ?? (await todayKey())}T12:00:00.000Z`);
  const key = periodKeyOf(reference, startDay);
  const { start, end } = periodBounds(key, startDay);
  return { startDay, key, start, end, current: key === periodKeyOf(new Date(), startDay) };
}

/** The transaction an add_transaction retry would repeat, if any: made by
 * this user, so another member's equal purchase never counts as one. A
 * refund is stored negated (GAP-90) but called with positive numbers, so rows
 * are compared as they were typed, and only with a call of the same kind: an
 * equal purchase and its refund are two transactions. */
async function recentTransaction(input: {
  categoryId: string;
  amount: number;
  date: string;
  description?: string;
  refund?: boolean;
  plannedExpenseId?: string;
  splits?: z.infer<typeof paidSplit>;
}) {
  const { household, userId } = await requireHousehold();
  const recent = await prisma.transaction.findMany({
    where: {
      householdId: household.id,
      createdByUserId: userId,
      createdAt: withinRetryWindow(),
      categoryId: input.categoryId,
      plannedExpenseId: input.plannedExpenseId || null,
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      type: true,
      amount: true,
      date: true,
      description: true,
      splits: { select: { householdMemberId: true, amountOwed: true, amountPaid: true } },
    },
  });
  return recent.find((row) => {
    if (isRefund(row) !== (input.refund ?? false)) return false;
    const typed = asTyped(row);
    return sameMoney(typed, input) && sameSplit(typed.splits.map((s) => splitOut(s)), input.splits ?? []);
  });
}

/** The repayment a record_repayment retry would repeat, if any. */
async function recentRepayment(input: { fromMemberId: string; toMemberId: string; amount: number; date: string }) {
  const { household, userId } = await requireHousehold();
  const recent = await prisma.memberSettlement.findMany({
    where: {
      householdId: household.id,
      createdByUserId: userId,
      createdAt: withinRetryWindow(),
      fromMemberId: input.fromMemberId,
      toMemberId: input.toMemberId,
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, amount: true, date: true },
  });
  return recent.find((row) => sameMoney(row, input));
}

export function registerBudgetTools(server: McpServer) {
  // --- Categories ------------------------------------------------------------

  server.registerTool(
    "list_budget_categories",
    {
      title: "List budget categories",
      description:
        "The household budget's categories: id, name, type (INCOME, EXPENSE or SAVINGS), monthly limit, rollover and savings goal. A transaction needs one of these ids.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const categories = await prisma.budgetCategory.findMany({
          where: { householdId: household.id },
          orderBy: [{ type: "asc" }, { name: "asc" }],
          select: {
            id: true,
            name: true,
            type: true,
            monthlyLimit: true,
            rolloverEnabled: true,
            goalAmount: true,
            goalDate: true,
          },
        });
        return toolOk({
          currency: household.currencyCode,
          categories: categories.map((c) => ({ ...c, goalDate: dayKey(c.goalDate) })),
        });
      }),
  );

  server.registerTool(
    "create_budget_category",
    {
      title: "Create a budget category",
      description:
        "Adds a category to the household budget. The type can't be changed later. A monthly limit only applies to EXPENSE categories, a savings goal only to SAVINGS.",
      inputSchema: { name: z.string().min(1).max(60), type: categoryType, ...categorySettings },
    },
    (input) =>
      runTool(async () => {
        const result = await createCategoryAction({}, toFormData(newCategoryFormValues(input)));
        if (result.error) return toolError(result.error);
        const { household } = await requireHousehold();
        const created = await prisma.budgetCategory.findFirst({
          // Names are unique in a household, whatever the case (the action
          // refuses a second "Food"), so the name finds the row it made.
          where: { householdId: household.id, name: { equals: input.name.trim(), mode: "insensitive" } },
          select: { id: true },
        });
        return toolOk({ ok: true, id: created?.id ?? null });
      }),
  );

  server.registerTool(
    "update_budget_category",
    {
      title: "Edit a budget category",
      description:
        "Renames a household budget category or changes its limit, rollover or savings goal. Fields left out keep their value; null removes a limit or goal.",
      inputSchema: { categoryId: z.string(), name: z.string().min(1).max(60).optional(), ...categorySettings },
    },
    ({ categoryId, ...patch }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const stored = await prisma.budgetCategory.findFirst({
          where: { id: categoryId, householdId: household.id },
          select: { name: true, monthlyLimit: true, rolloverEnabled: true, goalAmount: true, goalDate: true },
        });
        if (!stored) return toolError((await fail("categoryNotFound")).error);
        const result = await updateCategoryAction(
          {},
          toFormData({ id: categoryId, ...categoryFormValues(stored, patch) }),
        );
        return fromActionResult(result, { ok: true });
      }),
  );

  server.registerTool(
    "delete_budget_category",
    {
      title: "Delete a budget category",
      description:
        "Deletes a household budget category. Refused while it has transactions, a recurring item or a planned bill.",
      inputSchema: { categoryId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ categoryId }) => runTool(async () => fromActionResult(await deleteCategoryAction(categoryId), { ok: true })),
  );

  // --- Transactions ------------------------------------------------------------

  server.registerTool(
    "list_transactions",
    {
      title: "List budget transactions",
      description: `Household budget transactions between two dates (YYYY-MM-DD, inclusive; the last 31 days when left out), newest first, with any split between members. ${TRANSACTION_LIST_HELP}`,
      inputSchema: {
        from: dateKey.optional(),
        to: dateKey.optional(),
        categoryId: z.string().optional(),
        search: transactionSearch,
      },
      annotations: { readOnlyHint: true },
    },
    ({ from, to, categoryId, search }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const end = new Date(`${to ?? (await todayKey())}T23:59:59.999Z`);
        const start = from ? new Date(`${from}T00:00:00.000Z`) : new Date(end.getTime() - 31 * 24 * 60 * 60 * 1000);
        const newestFirst = [{ date: "desc" as const }, { createdAt: "desc" as const }];
        const rows = await prisma.transaction.findMany({
          where: { householdId: household.id, date: { gte: start, lte: end }, ...(categoryId ? { categoryId } : {}) },
          orderBy: newestFirst,
          select: lightTransaction,
        });
        const { ids, summary } = findTransactions(rows, search);
        const transactions = await prisma.transaction.findMany({
          where: { id: { in: ids }, householdId: household.id },
          orderBy: newestFirst,
          select: {
            id: true,
            date: true,
            amount: true,
            type: true,
            description: true,
            category: { select: { id: true, name: true } },
            recurringTemplateId: true,
            plannedExpenseId: true,
            splits: { select: { householdMemberId: true, amountOwed: true, amountPaid: true } },
          },
        });
        return toolOk({
          currency: household.currencyCode,
          ...summary,
          transactions: transactions.map(({ splits, ...t }) => ({
            ...t,
            date: dayKey(t.date),
            splits: splits.map(splitOut),
          })),
        });
      }),
  );

  server.registerTool(
    "add_transaction",
    {
      title: "Log a budget transaction",
      description:
        `Logs an expense, income or saving in the household budget: a categoryId from list_budget_categories (its type decides which), a positive amount, and the date (today when left out). Optionally split it between members, or pay a planned bill (plannedExpenseId from list_planned_bills). ${REFUND_ADD_HELP} A split refund's shares are positive too, and paid is what each member got back. Safe to retry: an identical one you logged in the last 5 minutes is returned with duplicate: true and nothing is created. Set allowDuplicate only when the user means a second, equal one.`,
      inputSchema: {
        categoryId: z.string(),
        amount: z.number().positive(),
        date: dateKey.optional(),
        description: z.string().max(200).optional(),
        refund: refundFlag,
        splits: paidSplit.optional(),
        plannedExpenseId: z.string().optional(),
        allowDuplicate,
      },
    },
    (input) =>
      runTool(async () => {
        const date = input.date ?? (await todayKey());
        const earlier = input.allowDuplicate ? undefined : await recentTransaction({ ...input, date });
        if (earlier) return toolOk({ ok: true, duplicate: true, id: earlier.id });
        const result = await createTransactionAction(
          {},
          toFormData({
            categoryId: input.categoryId,
            amount: input.amount,
            date,
            description: input.description,
            refund: input.refund,
            plannedExpenseId: input.plannedExpenseId,
            ...splitFormValues(input.splits, { withPaid: true }),
          }),
        );
        return fromActionResult(result, { ok: true, id: result.createdId ?? null });
      }),
  );

  server.registerTool(
    "update_transaction",
    {
      title: "Edit a budget transaction",
      description:
        `Changes a household budget transaction. Fields left out keep their value, the split included; send splits: [] to stop splitting it. When the amount of a split transaction changes, send the new splits too. ${REFUND_EDIT_HELP} Its splits are positive too.`,
      inputSchema: {
        transactionId: z.string(),
        categoryId: z.string().optional(),
        amount: z.number().positive().optional(),
        date: dateKey.optional(),
        description: z.string().max(200).nullable().optional(),
        splits: paidSplit.optional(),
      },
    },
    (input) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const stored = await prisma.transaction.findFirst({
          where: { id: input.transactionId, householdId: household.id },
          select: {
            categoryId: true,
            type: true,
            amount: true,
            date: true,
            description: true,
            isRecurring: true,
            recurrenceFrequency: true,
            splits: { select: { householdMemberId: true, amountOwed: true, amountPaid: true } },
          },
        });
        if (!stored) return toolError((await fail("transactionNotFound")).error);
        const typed = asTyped(stored);
        const splits = input.splits ?? typed.splits.map((s) => splitOut(s));
        const result = await updateTransactionAction(
          {},
          toFormData({
            id: input.transactionId,
            categoryId: input.categoryId ?? stored.categoryId,
            amount: input.amount ?? typed.amount,
            refund: isRefund(stored),
            date: input.date ?? dayKey(stored.date),
            description: input.description === undefined ? stored.description : input.description,
            isRecurring: stored.isRecurring,
            recurrenceFrequency: stored.recurrenceFrequency,
            ...splitFormValues(splits, { withPaid: true }),
          }),
        );
        return fromActionResult(result, { ok: true });
      }),
  );

  server.registerTool(
    "delete_transaction",
    {
      title: "Delete a budget transaction",
      description: "Deletes a household budget transaction.",
      inputSchema: { transactionId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ transactionId }) =>
      runTool(async () => fromActionResult(await deleteTransactionAction(transactionId), { ok: true })),
  );

  // --- The month -------------------------------------------------------------

  server.registerTool(
    "get_budget_summary",
    {
      title: "Household budget summary",
      description:
        "The household budget for the budget month a date falls in (today when left out): income, expenses and savings in total and per category, each limited category's spending against its limit, and, for the current month, the safe-to-spend amount the Budget page shows.",
      inputSchema: { date: dateKey.optional() },
      annotations: { readOnlyHint: true },
    },
    ({ date }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const period = await budgetPeriod(household.budgetMonthStartDay, date);
        const [transactions, limited] = await Promise.all([
          prisma.transaction.findMany({
            where: { householdId: household.id, date: { gte: period.start, lt: period.end } },
            select: { categoryId: true, type: true, amount: true, category: { select: { name: true } } },
          }),
          prisma.budgetCategory.findMany({
            where: { householdId: household.id, monthlyLimit: { not: null } },
            select: { id: true, name: true, monthlyLimit: true },
            orderBy: { name: "asc" },
          }),
        ]);
        const totals = categoryTotals(
          transactions.map((t) => ({
            categoryId: t.categoryId,
            categoryName: t.category.name,
            type: t.type,
            amount: t.amount,
          })),
        );
        const spent = new Map(totals.expenseByCategory.map((c) => [c.id, c.total]));
        const safeToSpend = period.current
          ? await loadHouseholdSafeToSpend(household.id, new Date(), period.startDay)
          : null;
        return toolOk({
          currency: household.currencyCode,
          period: { start: dayKey(period.start), end: dayKey(new Date(period.end.getTime() - 1)) },
          income: totals.income,
          expenses: totals.expense,
          savings: totals.savings,
          incomeByCategory: totals.incomeByCategory,
          expensesByCategory: totals.expenseByCategory,
          savingsByCategory: totals.savingsByCategory,
          limits: limited.map((c) => ({
            categoryId: c.id,
            name: c.name,
            monthlyLimit: c.monthlyLimit,
            spent: spent.get(c.id) ?? 0,
          })),
          safeToSpend,
        });
      }),
  );

  server.registerTool(
    "get_price_insights",
    {
      title: "Grocery prices and pantry value",
      description:
        "Where groceries are cheapest and how their prices move, from the last 12 months' purchases, as on the Budget page's Insights tab. Prices are for one unit; a purchase recorded without an amount, or in a unit that can't be compared, is left out. storePrices: each item's last price at every store it was bought at, cheapest first. priceTrends: first to latest price, for items with 3 or more comparable purchases. basket: what the unbought items on the active shopping lists cost at each store, each for the amount bought last time (not the list's quantity), counting only items priced at 2 or more stores; a store's total covers just its pricedCount of itemCount items, and two stores with the same pricedCount may price different ones, so call a store cheapest for the list only when at least 2 stores have pricedCount equal to itemCount, and only among those (null when fewer than 2 items qualify). expired: what went past its date unused this calendar month and last; confirmedValue is from dates someone entered, estimatedValue from guessed ones, so don't add them up as money lost. onHand: roughly what is in stock is worth, from the pricedCount items with a known price. Pass itemId (from list_inventory) to narrow storePrices and priceTrends to one item, whose trend then also lists each purchase; the rest still covers the household. Each list holds at most 200 items; truncated is true when total is higher.",
      inputSchema: { itemId: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ itemId }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        if (itemId !== undefined) {
          const item = await prisma.inventoryItem.findFirst({
            where: { id: itemId, householdId: household.id },
            select: { id: true },
          });
          if (!item) return toolError((await fail("itemNotFound")).error);
        }
        const insights = await loadPriceInsights(household.id, new Date());
        const wanted = <T extends { id: string }>(rows: T[]) =>
          itemId === undefined ? rows : rows.filter((row) => row.id === itemId);
        const pricePoint = (p: { price: number; date: Date }) => ({ price: round2(p.price), date: dayKey(p.date) });

        const storePrices = wanted(insights.unitPrices)
          .map((item) => ({ item, stores: lastStorePrices(item) }))
          .filter(({ stores }) => stores.length > 0)
          .sort((a, b) => a.item.name.localeCompare(b.item.name));
        const { basketComparison: basket, stockValue } = insights;
        return toolOk({
          currency: household.currencyCode,
          storePrices: capped(storePrices, ({ item, stores }) => ({
            itemId: item.id,
            name: item.name,
            unit: item.unit,
            stores: stores.map((s) => ({ store: s.store, ...pricePoint(s) })),
          })),
          priceTrends: capped(wanted(insights.itemTrends), (item) => ({
            itemId: item.id,
            name: item.name,
            unit: item.unit,
            changePercent: item.changePercent,
            purchaseCount: item.points.length,
            first: pricePoint(item.points[0]),
            latest: pricePoint(item.points[item.points.length - 1]),
            // A year of every item's purchases would bury the rest.
            ...(itemId === undefined
              ? {}
              : { purchases: item.points.map((p) => ({ store: p.store, ...pricePoint(p) })) }),
          })),
          basket: basket && {
            itemCount: basket.itemCount,
            stores: basket.stores.map((s) => ({ ...s, total: round2(s.total) })),
          },
          expired: {
            thisMonth: expiredOut(insights.expiredThisMonth),
            lastMonth: expiredOut(insights.expiredLastMonth),
          },
          onHand: stockValue,
        });
      }),
  );

  // --- Recurring items -------------------------------------------------------

  server.registerTool(
    "list_recurring_items",
    {
      title: "List recurring budget items",
      description:
        "The household budget's recurring items (rent, salary, subscriptions): amount, category, frequency, day of month, split, whether it's paused, and for the current period whether it's due, logged (posted) or marked as handled (acknowledged).",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const period = await budgetPeriod(household.budgetMonthStartDay);
        const lookbackStart = periodBounds(
          toMonthKey(addMonths(parseMonthKey(period.key), -RECURRING_LOOKBACK_MONTHS)),
          period.startDay,
        ).start;
        const [templates, transactions, acks] = await Promise.all([
          prisma.recurringTemplate.findMany({
            where: { householdId: household.id },
            include: { category: { select: { name: true } }, splits: true },
            orderBy: { createdAt: "asc" },
          }),
          prisma.transaction.findMany({
            where: { householdId: household.id, recurringTemplateId: { not: null }, date: { gte: lookbackStart } },
            select: { recurringTemplateId: true, date: true },
          }),
          prisma.recurringTemplateAck.findMany({
            where: { recurringTemplate: { householdId: household.id }, periodKey: ackPeriodKeyWindow(lookbackStart) },
          }),
        ]);
        const statuses = new Map(
          computeTemplateStatuses({
            templates,
            transactions,
            acks,
            referenceDate: period.start,
            monthEnd: period.end,
            startDay: period.startDay,
          }).map((row) => [row.template.id, row.status]),
        );
        return toolOk({
          currency: household.currencyCode,
          items: templates.map((t) => ({
            id: t.id,
            name: t.name,
            amount: t.amount,
            type: t.type,
            categoryId: t.categoryId,
            categoryName: t.category.name,
            frequency: t.frequency,
            dayOfMonth: t.dayOfMonth,
            active: t.active,
            status: statuses.get(t.id) ?? null,
            splits: t.splits.map(splitOut),
          })),
        });
      }),
  );

  server.registerTool(
    "create_recurring_item",
    {
      title: "Create a recurring budget item",
      description:
        "Adds a recurring item (a bill, income or saving that comes back every week, month, quarter (three budget months) or year) to the household budget. Its category's type decides which.",
      inputSchema: {
        name: z.string().min(1).max(120),
        categoryId: z.string(),
        amount: z.number().positive(),
        frequency,
        dayOfMonth: z.number().int().min(1).max(31).optional(),
        splits: shareSplit.optional(),
      },
    },
    (input) =>
      runTool(async () => {
        const result = await createRecurringTemplateAction(
          {},
          toFormData({
            name: input.name,
            categoryId: input.categoryId,
            amount: input.amount,
            frequency: input.frequency,
            dayOfMonth: input.dayOfMonth,
            ...splitFormValues(input.splits, { withPaid: false }),
          }),
        );
        return fromActionResult(result, { ok: true });
      }),
  );

  server.registerTool(
    "update_recurring_item",
    {
      title: "Edit a recurring budget item",
      description:
        "Changes a household recurring item, or pauses (active: false) and resumes it. Fields left out keep their value, the split included; splits: [] stops splitting it, dayOfMonth: null clears the day.",
      inputSchema: {
        itemId: z.string(),
        name: z.string().min(1).max(120).optional(),
        categoryId: z.string().optional(),
        amount: z.number().positive().optional(),
        frequency: frequency.optional(),
        dayOfMonth: z.number().int().min(1).max(31).nullable().optional(),
        splits: shareSplit.optional(),
        active: z.boolean().optional(),
      },
    },
    ({ itemId, active, ...patch }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const stored = await prisma.recurringTemplate.findFirst({
          where: { id: itemId, householdId: household.id },
          include: { splits: true },
        });
        if (!stored) return toolError((await fail("recurringItemNotFound")).error);
        if (Object.values(patch).some((value) => value !== undefined)) {
          const result = await updateRecurringTemplateAction(
            {},
            toFormData({
              id: itemId,
              name: patch.name ?? stored.name,
              categoryId: patch.categoryId ?? stored.categoryId,
              amount: patch.amount ?? stored.amount,
              frequency: patch.frequency ?? stored.frequency,
              dayOfMonth: patch.dayOfMonth === undefined ? stored.dayOfMonth : patch.dayOfMonth,
              ...splitFormValues(patch.splits ?? stored.splits.map(splitOut), { withPaid: false }),
            }),
          );
          if (result.error) return toolError(result.error);
        }
        if (active !== undefined && active !== stored.active) {
          const result = await setRecurringTemplateActiveAction(itemId, active);
          if (result.error) return toolError(result.error);
        }
        return toolOk({ ok: true });
      }),
  );

  server.registerTool(
    "delete_recurring_item",
    {
      title: "Delete a recurring budget item",
      description:
        "Deletes a household recurring item. Transactions already logged from it stay. To stop it for a while instead, use update_recurring_item with active: false.",
      inputSchema: { itemId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ itemId }) => runTool(async () => fromActionResult(await deleteRecurringTemplateAction(itemId), { ok: true })),
  );

  server.registerTool(
    "log_recurring_item",
    {
      title: "Log a recurring item as is",
      description:
        "Logs this period's transaction for a household recurring item, dated today, with the item's own amount, category and split (paid by you). Refused when this period is already logged. For another amount, use add_transaction.",
      inputSchema: { itemId: z.string() },
    },
    ({ itemId }) => runTool(async () => fromActionResult(await logRecurringTemplateAction(itemId), { ok: true })),
  );

  server.registerTool(
    "set_recurring_item_handled",
    {
      title: "Mark a recurring item handled",
      description:
        "Marks a household recurring item as handled for the current period without logging a transaction (say, paid by autopay from an account the budget doesn't track), or with handled: false undoes that.",
      inputSchema: { itemId: z.string(), handled: z.boolean() },
    },
    ({ itemId, handled }) =>
      runTool(async () =>
        fromActionResult(
          handled ? await acknowledgeTemplatePeriodAction(itemId) : await unacknowledgeTemplatePeriodAction(itemId),
          { ok: true },
        ),
      ),
  );

  // --- Planned bills ---------------------------------------------------------

  server.registerTool(
    "list_planned_bills",
    {
      title: "List planned bills and income",
      description:
        "The household budget's one-off planned bills and expected income: amount, category, due date, split, and status this month (paid, due, overdue or upcoming). Bills paid before this month are left out.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const period = await budgetPeriod(household.budgetMonthStartDay);
        const bills = await prisma.plannedExpense.findMany({
          where: {
            householdId: household.id,
            OR: [{ transaction: { is: null } }, { transaction: { is: { date: { gte: period.start } } } }],
          },
          orderBy: { dueDate: "asc" },
          select: {
            id: true,
            name: true,
            amount: true,
            dueDate: true,
            categoryId: true,
            category: { select: { name: true, type: true } },
            transaction: { select: { id: true, date: true } },
            splits: { select: { householdMemberId: true, amountOwed: true } },
          },
        });
        return toolOk({
          currency: household.currencyCode,
          bills: bills.map((b) => ({
            id: b.id,
            name: b.name,
            amount: b.amount,
            type: plannedItemType(b.category.type),
            categoryId: b.categoryId,
            categoryName: b.category.name,
            dueDate: dayKey(b.dueDate),
            status: getPlannedExpenseStatus(
              { dueDate: b.dueDate, paidAt: b.transaction?.date ?? null },
              period.start,
              period.end,
            ),
            paymentTransactionId: b.transaction?.id ?? null,
            splits: b.splits.map(splitOut),
          })),
        });
      }),
  );

  server.registerTool(
    "create_planned_bill",
    {
      title: "Plan a bill or income",
      description:
        "Adds a one-off planned bill (EXPENSE category) or expected income (INCOME category) with its due date. Pay it later with add_transaction and its plannedExpenseId. Income can't be split.",
      inputSchema: {
        name: z.string().min(1).max(100),
        amount: z.number().positive(),
        categoryId: z.string(),
        dueDate: dateKey,
        splits: shareSplit.optional(),
      },
    },
    (input) =>
      runTool(async () => {
        const result = await createPlannedExpenseAction(
          {},
          toFormData({
            name: input.name,
            amount: input.amount,
            categoryId: input.categoryId,
            dueDate: input.dueDate,
            ...splitFormValues(input.splits, { withPaid: false }),
          }),
        );
        return fromActionResult(result, { ok: true });
      }),
  );

  server.registerTool(
    "update_planned_bill",
    {
      title: "Edit a planned bill or income",
      description:
        "Changes a household planned bill or expected income. Fields left out keep their value, the split included; splits: [] stops splitting it.",
      inputSchema: {
        billId: z.string(),
        name: z.string().min(1).max(100).optional(),
        amount: z.number().positive().optional(),
        categoryId: z.string().optional(),
        dueDate: dateKey.optional(),
        splits: shareSplit.optional(),
      },
    },
    ({ billId, ...patch }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const stored = await prisma.plannedExpense.findFirst({
          where: { id: billId, householdId: household.id },
          include: { splits: true },
        });
        if (!stored) return toolError((await fail("plannedBillNotFound")).error);
        const result = await updatePlannedExpenseAction(
          {},
          toFormData({
            id: billId,
            name: patch.name ?? stored.name,
            amount: patch.amount ?? stored.amount,
            categoryId: patch.categoryId ?? stored.categoryId,
            dueDate: patch.dueDate ?? dayKey(stored.dueDate),
            ...splitFormValues(patch.splits ?? stored.splits.map(splitOut), { withPaid: false }),
          }),
        );
        return fromActionResult(result, { ok: true });
      }),
  );

  server.registerTool(
    "delete_planned_bill",
    {
      title: "Delete a planned bill or income",
      description: "Deletes a household planned bill or expected income. A payment already logged for it stays.",
      inputSchema: { billId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ billId }) => runTool(async () => fromActionResult(await deletePlannedExpenseAction(billId), { ok: true })),
  );

  // --- Balances and repayments -----------------------------------------------

  server.registerTool(
    "get_budget_balances",
    {
      title: "Who owes whom",
      description:
        "The household's split-bill balances: each member's net balance (positive is owed money), the fewest repayments that would settle everything, split bills with money still due, and the latest recorded repayments.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const [members, bills, sums, repayments] = await Promise.all([
          prisma.householdMember.findMany({
            where: { householdId: household.id },
            select: { id: true, user: { select: { displayName: true } } },
          }),
          loadUnsettledSplitBills(household.id),
          prisma.memberSettlement.groupBy({
            by: ["fromMemberId", "toMemberId"],
            where: { householdId: household.id },
            _sum: { amount: true },
          }),
          prisma.memberSettlement.findMany({
            where: { householdId: household.id },
            orderBy: [{ date: "desc" }, { createdAt: "desc" }],
            take: RECENT_REPAYMENTS,
            select: { id: true, fromMemberId: true, toMemberId: true, amount: true, date: true },
          }),
        ]);
        const balances = computeNetBalances(
          bills.map((b) => ({ amount: b.amount, splits: b.splits })),
          sums.map((s) => ({ fromMemberId: s.fromMemberId, toMemberId: s.toMemberId, amount: s._sum.amount ?? 0 })),
        );
        return toolOk({
          currency: household.currencyCode,
          members: members.map((m) => ({ memberId: m.id, name: m.user.displayName })),
          balances: balances.map((b) => ({ memberId: b.householdMemberId, netBalance: b.netBalance })),
          suggestedRepayments: members.length > 1 ? simplifyDebts(balances) : [],
          billsWithMoneyDue: bills
            .map((b) => ({
              transactionId: b.id,
              name: b.description || b.category.name,
              date: dayKey(b.date),
              leftDue: remainingDue({ amount: b.amount, splits: b.splits }),
            }))
            .filter((b) => b.leftDue > 0),
          recentRepayments: repayments.map((r) => ({ ...r, date: dayKey(r.date) })),
        });
      }),
  );

  server.registerTool(
    "record_repayment",
    {
      title: "Record a repayment",
      description:
        "Records that one member paid another back (fromMemberId paid toMemberId), dated today when left out. get_budget_balances suggests who should pay whom. Safe to retry: an identical one you recorded in the last 5 minutes is returned with duplicate: true and nothing is created. Set allowDuplicate only when the user means a second, equal one.",
      inputSchema: {
        fromMemberId: z.string(),
        toMemberId: z.string(),
        amount: z.number().positive(),
        date: dateKey.optional(),
        allowDuplicate,
      },
    },
    ({ allowDuplicate: second, ...input }) =>
      runTool(async () => {
        const repayment = { ...input, date: input.date ?? (await todayKey()) };
        const earlier = second ? undefined : await recentRepayment(repayment);
        if (earlier) return toolOk({ ok: true, duplicate: true, id: earlier.id });
        const result = await recordSettlementAction({}, toFormData(repayment));
        return fromActionResult(result, { ok: true });
      }),
  );

  server.registerTool(
    "delete_repayment",
    {
      title: "Delete a repayment",
      description: "Deletes a recorded repayment (one entered by mistake), from get_budget_balances' recentRepayments.",
      inputSchema: { repaymentId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ repaymentId }) =>
      runTool(async () => fromActionResult(await deleteSettlementAction(repaymentId), { ok: true })),
  );
}
