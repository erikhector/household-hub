import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { dayKey, todayKey } from "@/lib/mcp/context";
import { fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import { createTransactionAction, deleteTransactionAction } from "@/app/dashboard/budget/transaction-actions";

// MCP-1: the household budget. Amounts are in the household's currency
// (get_household), as plain numbers. Logging goes through the Budget page's
// own action, so the same category, split and recurring checks apply. The
// personal budget isn't exposed yet (see BACKLOG.md).

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export function registerBudgetTools(server: McpServer) {
  server.registerTool(
    "list_budget_categories",
    {
      title: "List budget categories",
      description:
        "The household budget's categories: id, name, type (INCOME, EXPENSE or SAVINGS) and monthly limit. A transaction needs one of these ids.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const categories = await prisma.budgetCategory.findMany({
          where: { householdId: household.id },
          orderBy: [{ type: "asc" }, { name: "asc" }],
          select: { id: true, name: true, type: true, monthlyLimit: true },
        });
        return toolOk({ currency: household.currencyCode, categories });
      }),
  );

  server.registerTool(
    "list_transactions",
    {
      title: "List budget transactions",
      description:
        "Household budget transactions between two dates (YYYY-MM-DD, inclusive; the last 31 days when left out), newest first.",
      inputSchema: { from: dateKey.optional(), to: dateKey.optional(), categoryId: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ from, to, categoryId }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const end = new Date(`${to ?? (await todayKey())}T23:59:59.999Z`);
        const start = from ? new Date(`${from}T00:00:00.000Z`) : new Date(end.getTime() - 31 * 24 * 60 * 60 * 1000);
        const transactions = await prisma.transaction.findMany({
          where: { householdId: household.id, date: { gte: start, lte: end }, ...(categoryId ? { categoryId } : {}) },
          orderBy: [{ date: "desc" }, { createdAt: "desc" }],
          take: 500,
          select: {
            id: true,
            date: true,
            amount: true,
            type: true,
            description: true,
            category: { select: { id: true, name: true } },
          },
        });
        return toolOk({
          currency: household.currencyCode,
          transactions: transactions.map((t) => ({ ...t, date: dayKey(t.date) })),
        });
      }),
  );

  server.registerTool(
    "add_transaction",
    {
      title: "Log a budget transaction",
      description:
        "Logs an expense, income or saving in the household budget: a categoryId from list_budget_categories (its type decides which), a positive amount, and the date (today when left out).",
      inputSchema: {
        categoryId: z.string(),
        amount: z.number().positive(),
        date: dateKey.optional(),
        description: z.string().max(200).optional(),
      },
    },
    (input) =>
      runTool(async () => {
        const result = await createTransactionAction(
          {},
          toFormData({
            categoryId: input.categoryId,
            amount: input.amount,
            date: input.date ?? (await todayKey()),
            description: input.description,
          }),
        );
        return fromActionResult(result, { ok: true, id: result.createdId ?? null });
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
      runTool(async () => {
        const result = await deleteTransactionAction(transactionId);
        if (result.error) return toolError(result.error);
        return toolOk({ ok: true });
      }),
  );
}
