import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireUserId } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { fail } from "@/lib/actions/errors";
import { getDictionary } from "@/lib/i18n/get-dictionary";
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
  refundFlag,
  sameMoney,
  transactionSearch,
  withinRetryWindow,
} from "@/lib/mcp/tools/budget-shared";
import { isRefund } from "@/lib/refund-calc";
import { periodBounds, periodKeyOf } from "@/lib/budget-date-utils";
import { getPersonalBudgetStartDay } from "@/lib/personal-budget-period";
import { loadPersonalBudgetPosition } from "@/lib/personal-budget-position";
import {
  acknowledgePersonalTemplatePeriodAction,
  createPersonalCategoryAction,
  createPersonalRecurringTemplateAction,
  createPersonalTransactionAction,
  deletePersonalCategoryAction,
  deletePersonalRecurringTemplateAction,
  deletePersonalTransactionAction,
  logPersonalRecurringTemplateAction,
  setPersonalBudgetMonthStartDayAction,
  setPersonalRecurringTemplateActiveAction,
  unacknowledgePersonalTemplatePeriodAction,
  updatePersonalCategoryAction,
  updatePersonalRecurringTemplateAction,
  updatePersonalTransactionAction,
} from "@/app/dashboard/personal-budget/actions";
import {
  createPersonalPlannedExpenseAction,
  deletePersonalPlannedExpenseAction,
  updatePersonalPlannedExpenseAction,
} from "@/app/dashboard/personal-budget/planned-expense-actions";

// MCP-6: the personal budget, the token maker's own and nobody else's. Every
// tool here is scoped by requireUserId() (the principal's user), never by
// the household, exactly like the Personal Budget page's actions, which the
// writes call. Other members of the household can't see these rows in the
// app, and an assistant acting for them can't either. The reads feed the
// page's own loader (loadPersonalBudgetPosition) so the numbers match it.

/** The user's personal budget period that `date` (default today) falls in,
 * on their own month start day (User.personalBudgetMonthStartDay). */
async function personalPosition(userId: string, date?: string) {
  const startDay = await getPersonalBudgetStartDay(userId);
  const reference = new Date(`${date ?? (await todayKey())}T12:00:00.000Z`);
  const { start, end } = periodBounds(periodKeyOf(reference, startDay), startDay);
  const dict = await getDictionary();
  const position = await loadPersonalBudgetPosition({
    userId,
    monthStart: start,
    monthEnd: end,
    startDay,
    sharedLabel: dict.personalBudget.shared.sharedBadge,
  });
  return { start, end, position };
}

/** The transaction an add_personal_transaction retry would repeat, if any. A
 * refund only matches a refund, by its amount as typed (see budget.ts's
 * recentTransaction). */
async function recentPersonalTransaction(input: {
  categoryId: string;
  amount: number;
  date: string;
  description?: string;
  refund?: boolean;
  plannedExpenseId?: string;
}) {
  const userId = await requireUserId();
  const recent = await prisma.personalTransaction.findMany({
    where: {
      userId,
      createdAt: withinRetryWindow(),
      categoryId: input.categoryId,
      plannedExpenseId: input.plannedExpenseId || null,
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, type: true, amount: true, date: true, description: true },
  });
  return recent.find(
    (row) => isRefund(row) === (input.refund ?? false) && sameMoney({ ...row, amount: Math.abs(row.amount) }, input),
  );
}

const PERSONAL = "Only you can see your personal budget; it isn't shared with the household.";

export function registerPersonalBudgetTools(server: McpServer) {
  // --- Categories ------------------------------------------------------------

  server.registerTool(
    "list_personal_budget_categories",
    {
      title: "List personal budget categories",
      description: `Your personal budget's categories: id, name, type (INCOME, EXPENSE or SAVINGS), monthly limit, rollover and savings goal. ${PERSONAL}`,
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const userId = await requireUserId();
        const categories = await prisma.personalBudgetCategory.findMany({
          where: { userId },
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
        return toolOk({ categories: categories.map((c) => ({ ...c, goalDate: dayKey(c.goalDate) })) });
      }),
  );

  server.registerTool(
    "create_personal_budget_category",
    {
      title: "Create a personal budget category",
      description:
        "Adds a category to your personal budget. The type can't be changed later. A monthly limit only applies to EXPENSE categories, a savings goal only to SAVINGS.",
      inputSchema: { name: z.string().min(1).max(60), type: categoryType, ...categorySettings },
    },
    (input) =>
      runTool(async () => {
        const result = await createPersonalCategoryAction({}, toFormData(newCategoryFormValues(input)));
        if (result.error) return toolError(result.error);
        const userId = await requireUserId();
        // Names are unique per user, whatever the case (the action refuses a
        // second "Food"), so the name finds the row it made.
        const created = await prisma.personalBudgetCategory.findFirst({
          where: { userId, name: { equals: input.name.trim(), mode: "insensitive" } },
          select: { id: true },
        });
        return toolOk({ ok: true, id: created?.id ?? null });
      }),
  );

  server.registerTool(
    "update_personal_budget_category",
    {
      title: "Edit a personal budget category",
      description:
        "Renames one of your personal budget categories or changes its limit, rollover or savings goal. Fields left out keep their value; null removes a limit or goal.",
      inputSchema: { categoryId: z.string(), name: z.string().min(1).max(60).optional(), ...categorySettings },
    },
    ({ categoryId, ...patch }) =>
      runTool(async () => {
        const userId = await requireUserId();
        const stored = await prisma.personalBudgetCategory.findFirst({
          where: { id: categoryId, userId },
          select: { name: true, monthlyLimit: true, rolloverEnabled: true, goalAmount: true, goalDate: true },
        });
        if (!stored) return toolError((await fail("categoryNotFound")).error);
        const result = await updatePersonalCategoryAction(
          {},
          toFormData({ id: categoryId, ...categoryFormValues(stored, patch) }),
        );
        return fromActionResult(result, { ok: true });
      }),
  );

  server.registerTool(
    "delete_personal_budget_category",
    {
      title: "Delete a personal budget category",
      description:
        "Deletes one of your personal budget categories. Refused while it has transactions, a recurring item or a planned bill.",
      inputSchema: { categoryId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ categoryId }) =>
      runTool(async () => fromActionResult(await deletePersonalCategoryAction(categoryId), { ok: true })),
  );

  // --- Transactions ------------------------------------------------------------

  server.registerTool(
    "list_personal_transactions",
    {
      title: "List personal budget transactions",
      description: `Your personal budget's transactions between two dates (YYYY-MM-DD, inclusive; the last 31 days when left out), newest first. ${TRANSACTION_LIST_HELP} ${PERSONAL}`,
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
        const userId = await requireUserId();
        const end = new Date(`${to ?? (await todayKey())}T23:59:59.999Z`);
        const start = from ? new Date(`${from}T00:00:00.000Z`) : new Date(end.getTime() - 31 * 24 * 60 * 60 * 1000);
        const newestFirst = [{ date: "desc" as const }, { createdAt: "desc" as const }];
        const rows = await prisma.personalTransaction.findMany({
          where: { userId, date: { gte: start, lte: end }, ...(categoryId ? { categoryId } : {}) },
          orderBy: newestFirst,
          select: lightTransaction,
        });
        const { ids, summary } = findTransactions(rows, search);
        const transactions = await prisma.personalTransaction.findMany({
          where: { id: { in: ids }, userId },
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
          },
        });
        return toolOk({ ...summary, transactions: transactions.map((t) => ({ ...t, date: dayKey(t.date) })) });
      }),
  );

  server.registerTool(
    "add_personal_transaction",
    {
      title: "Log a personal transaction",
      description:
        `Logs an expense, income or saving in your personal budget: a categoryId from list_personal_budget_categories (its type decides which), a positive amount, and the date (today when left out). Optionally pay a personal planned bill (plannedExpenseId from list_personal_planned_bills). ${REFUND_ADD_HELP} A cost shared with the household goes in the household budget instead (add_transaction with splits). Safe to retry: an identical one you logged in the last 5 minutes is returned with duplicate: true and nothing is created. Set allowDuplicate only when the user means a second, equal one.`,
      inputSchema: {
        categoryId: z.string(),
        amount: z.number().positive(),
        date: dateKey.optional(),
        description: z.string().max(200).optional(),
        refund: refundFlag,
        plannedExpenseId: z.string().optional(),
        allowDuplicate,
      },
    },
    ({ allowDuplicate: second, ...input }) =>
      runTool(async () => {
        const transaction = { ...input, date: input.date ?? (await todayKey()) };
        const earlier = second ? undefined : await recentPersonalTransaction(transaction);
        if (earlier) return toolOk({ ok: true, duplicate: true, id: earlier.id });
        const result = await createPersonalTransactionAction({}, toFormData(transaction));
        return fromActionResult(result, { ok: true, id: result.createdId ?? null });
      }),
  );

  server.registerTool(
    "update_personal_transaction",
    {
      title: "Edit a personal transaction",
      description: `Changes a transaction in your personal budget. Fields left out keep their value. ${REFUND_EDIT_HELP}`,
      inputSchema: {
        transactionId: z.string(),
        categoryId: z.string().optional(),
        amount: z.number().positive().optional(),
        date: dateKey.optional(),
        description: z.string().max(200).nullable().optional(),
      },
    },
    (input) =>
      runTool(async () => {
        const userId = await requireUserId();
        const stored = await prisma.personalTransaction.findFirst({
          where: { id: input.transactionId, userId },
          select: {
            categoryId: true,
            type: true,
            amount: true,
            date: true,
            description: true,
            isRecurring: true,
            recurrenceFrequency: true,
          },
        });
        if (!stored) return toolError((await fail("transactionNotFound")).error);
        const result = await updatePersonalTransactionAction(
          {},
          toFormData({
            id: input.transactionId,
            categoryId: input.categoryId ?? stored.categoryId,
            amount: input.amount ?? Math.abs(stored.amount),
            refund: isRefund(stored),
            date: input.date ?? dayKey(stored.date),
            description: input.description === undefined ? stored.description : input.description,
            isRecurring: stored.isRecurring,
            recurrenceFrequency: stored.recurrenceFrequency,
          }),
        );
        return fromActionResult(result, { ok: true });
      }),
  );

  server.registerTool(
    "delete_personal_transaction",
    {
      title: "Delete a personal transaction",
      description: "Deletes a transaction from your personal budget.",
      inputSchema: { transactionId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ transactionId }) =>
      runTool(async () => fromActionResult(await deletePersonalTransactionAction(transactionId), { ok: true })),
  );

  // --- The month -------------------------------------------------------------

  server.registerTool(
    "get_personal_budget_summary",
    {
      title: "Personal budget summary",
      description: `Your personal budget for the month a date falls in (today when left out), on your own month start day: income, expenses and savings in total and per category (your share of split household bills included), and the safe-to-spend amount with its breakdown, as the Personal Budget page shows them. ${PERSONAL}`,
      inputSchema: { date: dateKey.optional() },
      annotations: { readOnlyHint: true },
    },
    ({ date }) =>
      runTool(async () => {
        const userId = await requireUserId();
        const { start, end, position } = await personalPosition(userId, date);
        return toolOk({
          period: { start: dayKey(start), end: dayKey(new Date(end.getTime() - 1)) },
          income: position.income,
          expenses: position.expense,
          savings: position.savings,
          incomeByCategory: position.incomeByCategory,
          expensesByCategory: position.expenseByCategory,
          savingsByCategory: position.savingsByCategory,
          safeToSpend: {
            amount: position.safeToSpend,
            status: position.safeToSpendStatus,
            breakdown: position.safeToSpendBreakdown,
          },
        });
      }),
  );

  server.registerTool(
    "set_personal_budget_month_start_day",
    {
      title: "Set your budget month's start day",
      description:
        "Sets the day (1 to 28) your personal budget month starts on, e.g. 25 for a payday month from the 25th to the 24th. Only your personal budget moves; the household budget keeps its own.",
      inputSchema: { day: z.number().int() },
    },
    ({ day }) => runTool(async () => fromActionResult(await setPersonalBudgetMonthStartDayAction(day), { ok: true })),
  );

  // --- Recurring items -------------------------------------------------------

  server.registerTool(
    "list_personal_recurring_items",
    {
      title: "List personal recurring items",
      description: `Your personal budget's recurring items: amount, category, frequency, day of month, whether it's paused, and for the current month whether it's due, logged (posted) or marked as handled (acknowledged). ${PERSONAL}`,
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const userId = await requireUserId();
        const { position } = await personalPosition(userId);
        const statuses = new Map(position.templateStatusRows.map((row) => [row.template.id, row.status]));
        return toolOk({
          items: position.recurringTemplates.map((t) => ({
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
          })),
        });
      }),
  );

  server.registerTool(
    "create_personal_recurring_item",
    {
      title: "Create a personal recurring item",
      description:
        "Adds a recurring item (a bill, income or saving that comes back every week, month, quarter (three budget months) or year) to your personal budget. Its category's type decides which.",
      inputSchema: {
        name: z.string().min(1).max(120),
        categoryId: z.string(),
        amount: z.number().positive(),
        frequency,
        dayOfMonth: z.number().int().min(1).max(31).optional(),
      },
    },
    (input) =>
      runTool(async () => fromActionResult(await createPersonalRecurringTemplateAction({}, toFormData(input)), { ok: true })),
  );

  server.registerTool(
    "update_personal_recurring_item",
    {
      title: "Edit a personal recurring item",
      description:
        "Changes one of your personal recurring items, or pauses (active: false) and resumes it. Fields left out keep their value; dayOfMonth: null clears the day.",
      inputSchema: {
        itemId: z.string(),
        name: z.string().min(1).max(120).optional(),
        categoryId: z.string().optional(),
        amount: z.number().positive().optional(),
        frequency: frequency.optional(),
        dayOfMonth: z.number().int().min(1).max(31).nullable().optional(),
        active: z.boolean().optional(),
      },
    },
    ({ itemId, active, ...patch }) =>
      runTool(async () => {
        const userId = await requireUserId();
        const stored = await prisma.personalRecurringTemplate.findFirst({ where: { id: itemId, userId } });
        if (!stored) return toolError((await fail("recurringItemNotFound")).error);
        if (Object.values(patch).some((value) => value !== undefined)) {
          const result = await updatePersonalRecurringTemplateAction(
            {},
            toFormData({
              id: itemId,
              name: patch.name ?? stored.name,
              categoryId: patch.categoryId ?? stored.categoryId,
              amount: patch.amount ?? stored.amount,
              frequency: patch.frequency ?? stored.frequency,
              dayOfMonth: patch.dayOfMonth === undefined ? stored.dayOfMonth : patch.dayOfMonth,
            }),
          );
          if (result.error) return toolError(result.error);
        }
        if (active !== undefined && active !== stored.active) {
          const result = await setPersonalRecurringTemplateActiveAction(itemId, active);
          if (result.error) return toolError(result.error);
        }
        return toolOk({ ok: true });
      }),
  );

  server.registerTool(
    "delete_personal_recurring_item",
    {
      title: "Delete a personal recurring item",
      description:
        "Deletes one of your personal recurring items. Transactions already logged from it stay. To stop it for a while instead, use update_personal_recurring_item with active: false.",
      inputSchema: { itemId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ itemId }) =>
      runTool(async () => fromActionResult(await deletePersonalRecurringTemplateAction(itemId), { ok: true })),
  );

  server.registerTool(
    "log_personal_recurring_item",
    {
      title: "Log a personal recurring item as is",
      description:
        "Logs this period's transaction for one of your personal recurring items, dated today, with the item's own amount and category. Refused when this period is already logged. For another amount, use add_personal_transaction.",
      inputSchema: { itemId: z.string() },
    },
    ({ itemId }) =>
      runTool(async () => fromActionResult(await logPersonalRecurringTemplateAction(itemId), { ok: true })),
  );

  server.registerTool(
    "set_personal_recurring_item_handled",
    {
      title: "Mark a personal recurring item handled",
      description:
        "Marks one of your personal recurring items as handled for the current period without logging a transaction, or with handled: false undoes that.",
      inputSchema: { itemId: z.string(), handled: z.boolean() },
    },
    ({ itemId, handled }) =>
      runTool(async () =>
        fromActionResult(
          handled
            ? await acknowledgePersonalTemplatePeriodAction(itemId)
            : await unacknowledgePersonalTemplatePeriodAction(itemId),
          { ok: true },
        ),
      ),
  );

  // --- Planned bills ---------------------------------------------------------

  server.registerTool(
    "list_personal_planned_bills",
    {
      title: "List personal planned bills and income",
      description: `Your personal budget's one-off planned bills and expected income: amount, category, due date and status this month (paid, due, overdue or upcoming). ${PERSONAL}`,
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const userId = await requireUserId();
        const { position } = await personalPosition(userId);
        return toolOk({
          bills: position.plannedExpenses.map((b) => ({
            id: b.id,
            name: b.name,
            amount: b.amount,
            type: b.type,
            categoryId: b.categoryId,
            categoryName: b.categoryName,
            dueDate: dayKey(b.dueDate),
            status: b.status,
          })),
        });
      }),
  );

  server.registerTool(
    "create_personal_planned_bill",
    {
      title: "Plan a personal bill or income",
      description:
        "Adds a one-off planned bill (EXPENSE category) or expected income (INCOME category) with its due date to your personal budget. Pay it later with add_personal_transaction and its plannedExpenseId.",
      inputSchema: { name: z.string().min(1).max(100), amount: z.number().positive(), categoryId: z.string(), dueDate: dateKey },
    },
    (input) =>
      runTool(async () => fromActionResult(await createPersonalPlannedExpenseAction({}, toFormData(input)), { ok: true })),
  );

  server.registerTool(
    "update_personal_planned_bill",
    {
      title: "Edit a personal planned bill or income",
      description: "Changes one of your personal planned bills or expected income. Fields left out keep their value.",
      inputSchema: {
        billId: z.string(),
        name: z.string().min(1).max(100).optional(),
        amount: z.number().positive().optional(),
        categoryId: z.string().optional(),
        dueDate: dateKey.optional(),
      },
    },
    ({ billId, ...patch }) =>
      runTool(async () => {
        const userId = await requireUserId();
        const stored = await prisma.personalPlannedExpense.findFirst({ where: { id: billId, userId } });
        if (!stored) return toolError((await fail("plannedBillNotFound")).error);
        const result = await updatePersonalPlannedExpenseAction(
          {},
          toFormData({
            id: billId,
            name: patch.name ?? stored.name,
            amount: patch.amount ?? stored.amount,
            categoryId: patch.categoryId ?? stored.categoryId,
            dueDate: patch.dueDate ?? dayKey(stored.dueDate),
          }),
        );
        return fromActionResult(result, { ok: true });
      }),
  );

  server.registerTool(
    "delete_personal_planned_bill",
    {
      title: "Delete a personal planned bill or income",
      description: "Deletes one of your personal planned bills or expected income. A payment already logged for it stays.",
      inputSchema: { billId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ billId }) =>
      runTool(async () => fromActionResult(await deletePersonalPlannedExpenseAction(billId), { ok: true })),
  );
}
