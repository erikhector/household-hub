// MCP-6: the personal budget tools, through a real MCP client and server
// joined in memory. The personal budget belongs to the token maker alone, so
// what matters most here is that every read and stored-row lookup is scoped
// by the session's user (never a household), plus the edit forms keeping
// what the assistant left out and the reads coming from the page's loader.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const mocks = vi.hoisted(() => ({
  categoryFindFirst: vi.fn(),
  categoryFindMany: vi.fn(async () => []),
  transactionFindFirst: vi.fn(),
  transactionFindMany: vi.fn(async (): Promise<unknown> => []),
  templateFindFirst: vi.fn(),
  plannedFindFirst: vi.fn(),
  getPersonalBudgetStartDay: vi.fn(async () => 25),
  loadPersonalBudgetPosition: vi.fn(),
  createPersonalCategoryAction: vi.fn(async () => ({})),
  updatePersonalCategoryAction: vi.fn(async () => ({})),
  createPersonalTransactionAction: vi.fn(async () => ({ createdId: "pt-new" })),
  updatePersonalTransactionAction: vi.fn(async () => ({})),
  updatePersonalRecurringTemplateAction: vi.fn(async () => ({})),
  setPersonalRecurringTemplateActiveAction: vi.fn(async () => ({})),
  setPersonalBudgetMonthStartDayAction: vi.fn(async () => ({})),
  updatePersonalPlannedExpenseAction: vi.fn(async () => ({})),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    personalBudgetCategory: { findFirst: mocks.categoryFindFirst, findMany: mocks.categoryFindMany },
    personalTransaction: { findFirst: mocks.transactionFindFirst, findMany: mocks.transactionFindMany },
    personalRecurringTemplate: { findFirst: mocks.templateFindFirst },
    personalPlannedExpense: { findFirst: mocks.plannedFindFirst },
  },
}));
vi.mock("@/lib/session", () => ({ requireUserId: vi.fn(async () => "u1") }));
vi.mock("@/lib/actions/errors", () => ({ fail: async (key: string) => ({ error: `error:${key}` }) }));
vi.mock("@/lib/i18n/get-dictionary", () => ({
  getDictionary: async () => ({ personalBudget: { shared: { sharedBadge: "shared" } } }),
}));
vi.mock("@/lib/personal-budget-period", () => ({ getPersonalBudgetStartDay: mocks.getPersonalBudgetStartDay }));
vi.mock("@/lib/personal-budget-position", () => ({ loadPersonalBudgetPosition: mocks.loadPersonalBudgetPosition }));
vi.mock("@/app/dashboard/personal-budget/actions", () => ({
  acknowledgePersonalTemplatePeriodAction: vi.fn(),
  createPersonalCategoryAction: mocks.createPersonalCategoryAction,
  createPersonalRecurringTemplateAction: vi.fn(),
  createPersonalTransactionAction: mocks.createPersonalTransactionAction,
  deletePersonalCategoryAction: vi.fn(),
  deletePersonalRecurringTemplateAction: vi.fn(),
  deletePersonalTransactionAction: vi.fn(),
  logPersonalRecurringTemplateAction: vi.fn(),
  setPersonalBudgetMonthStartDayAction: mocks.setPersonalBudgetMonthStartDayAction,
  setPersonalRecurringTemplateActiveAction: mocks.setPersonalRecurringTemplateActiveAction,
  unacknowledgePersonalTemplatePeriodAction: vi.fn(),
  updatePersonalCategoryAction: mocks.updatePersonalCategoryAction,
  updatePersonalRecurringTemplateAction: mocks.updatePersonalRecurringTemplateAction,
  updatePersonalTransactionAction: mocks.updatePersonalTransactionAction,
}));
vi.mock("@/app/dashboard/personal-budget/planned-expense-actions", () => ({
  createPersonalPlannedExpenseAction: vi.fn(),
  deletePersonalPlannedExpenseAction: vi.fn(),
  updatePersonalPlannedExpenseAction: mocks.updatePersonalPlannedExpenseAction,
}));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: async () => "UTC" }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const { registerPersonalBudgetTools } = await import("@/lib/mcp/tools/personal-budget");

let client: Client;

beforeAll(async () => {
  const server = new McpServer({ name: "test", version: "0" });
  registerPersonalBudgetTools(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: "test-client", version: "0" });
  await client.connect(clientSide);
});

afterEach(() => vi.clearAllMocks());

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[])[0].text;
  return { isError: result.isError ?? false, text, data: result.isError ? null : JSON.parse(text) };
}

function postedForm(action: { mock: { calls: unknown[][] } }): Record<string, string> {
  const form = action.mock.calls[0][1] as FormData;
  return Object.fromEntries([...form.entries()].map(([key, value]) => [key, String(value)]));
}

const position = {
  income: 20000,
  expense: 8000,
  savings: 2000,
  incomeByCategory: [{ id: "pay", name: "Salary", total: 20000 }],
  expenseByCategory: [{ id: "rent", name: "Rent", total: 8000 }],
  savingsByCategory: [],
  safeToSpend: 9000,
  safeToSpendStatus: "healthy",
  safeToSpendBreakdown: { income: 20000 },
  recurringTemplates: [
    {
      id: "r1",
      name: "Gym",
      amount: 400,
      type: "EXPENSE",
      categoryId: "c1",
      category: { name: "Health" },
      frequency: "MONTHLY",
      dayOfMonth: 1,
      active: true,
    },
  ],
  templateStatusRows: [{ template: { id: "r1" }, periodKey: "2026-12", status: "acknowledged" }],
  plannedExpenses: [
    {
      id: "p1",
      name: "Dentist",
      amount: 900,
      type: "EXPENSE",
      categoryId: "c1",
      categoryName: "Health",
      dueDate: new Date("2026-12-20T00:00:00Z"),
      status: "due",
    },
  ],
};

describe("tool annotations", () => {
  it("marks every deleting tool destructive and every read read-only", async () => {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      if (tool.name.startsWith("delete_")) expect(tool.annotations?.destructiveHint, tool.name).toBe(true);
      if (tool.name.startsWith("list_") || tool.name.startsWith("get_")) {
        expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      }
    }
  });
});

describe("scoping to the user", () => {
  it("reads only the user's own categories and transactions", async () => {
    await call("list_personal_budget_categories");
    await call("list_personal_transactions", { from: "2026-12-01", to: "2026-12-31" });
    expect(mocks.categoryFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: "u1" } }));
    // The light rows, then the full ones (GAP-105).
    expect(mocks.transactionFindMany).toHaveBeenCalledTimes(2);
    for (const nth of [1, 2]) {
      expect(mocks.transactionFindMany).toHaveBeenNthCalledWith(
        nth,
        expect.objectContaining({ where: expect.objectContaining({ userId: "u1" }) }),
      );
    }
  });

  it("searches the user's transactions, and totals every match when the list is cut (GAP-105)", async () => {
    const row = (id: string, description: string, amount: number) => ({
      id,
      amount,
      type: "EXPENSE",
      description,
      category: { name: "Fun" },
    });
    const cafes = Array.from({ length: 501 }, (_, i) => row(`pt${i}`, "Café", 2));
    const rows = [...cafes, row("pt-other", "Cinema", 340.5)];
    const load = async ({ where }: { where: { id?: { in: string[] } } }) =>
      rows
        .filter((r) => !where.id || where.id.in.includes(r.id))
        .map((r) => ({ ...r, date: new Date("2026-12-03T00:00:00Z") }));
    for (let i = 0; i < 4; i++) mocks.transactionFindMany.mockImplementationOnce(load as never);

    const cut = (await call("list_personal_transactions", { search: "cafe" })).data;
    expect(cut.transactions).toHaveLength(500);
    expect(cut).toMatchObject({
      total: 501,
      totalsByType: { INCOME: 0, EXPENSE: 1002, SAVINGS: 0 },
      truncated: true,
    });

    const byAmount = (await call("list_personal_transactions", { search: "340,50" })).data;
    expect(byAmount.transactions.map((tx: { id: string }) => tx.id)).toEqual(["pt-other"]);
    expect(byAmount).toMatchObject({ total: 1, truncated: false });
  });

  it("refuses to edit a transaction that isn't the user's", async () => {
    mocks.transactionFindFirst.mockResolvedValue(null);
    const result = await call("update_personal_transaction", { transactionId: "pt-other", amount: 1 });
    expect(mocks.transactionFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "pt-other", userId: "u1" } }),
    );
    expect(result).toMatchObject({ isError: true, text: "error:transactionNotFound" });
    expect(mocks.updatePersonalTransactionAction).not.toHaveBeenCalled();
  });

  it("finds a new category's id among the user's own", async () => {
    mocks.categoryFindFirst.mockResolvedValue({ id: "pc-new" });
    const { data } = await call("create_personal_budget_category", { name: "Hobbies", type: "EXPENSE" });
    expect(mocks.categoryFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "u1", name: { equals: "Hobbies", mode: "insensitive" } } }),
    );
    expect(data).toEqual({ ok: true, id: "pc-new" });
  });
});

describe("edits", () => {
  it("keeps every field of a transaction the assistant left out", async () => {
    mocks.transactionFindFirst.mockResolvedValue({
      categoryId: "c1",
      amount: 120,
      date: new Date("2026-12-02T00:00:00Z"),
      description: "Lunch",
      isRecurring: false,
      recurrenceFrequency: null,
    });
    await call("update_personal_transaction", { transactionId: "pt1", amount: 150 });
    expect(postedForm(mocks.updatePersonalTransactionAction)).toEqual({
      id: "pt1",
      categoryId: "c1",
      amount: "150",
      date: "2026-12-02",
      description: "Lunch",
    });
  });

  it("keeps a refund a refund (GAP-90)", async () => {
    mocks.transactionFindFirst.mockResolvedValue({
      categoryId: "c1",
      type: "EXPENSE",
      amount: -120,
      date: new Date("2026-12-02T00:00:00Z"),
      description: "Jacket",
      isRecurring: false,
      recurrenceFrequency: null,
    });
    await call("update_personal_transaction", { transactionId: "pt1", description: "Coat" });
    expect(postedForm(mocks.updatePersonalTransactionAction)).toMatchObject({ amount: "120", refund: "on" });
  });

  it("raises a category's limit and keeps its goal", async () => {
    mocks.categoryFindFirst.mockResolvedValue({
      name: "Food",
      monthlyLimit: 2000,
      rolloverEnabled: false,
      goalAmount: null,
      goalDate: null,
    });
    await call("update_personal_budget_category", { categoryId: "c1", monthlyLimit: 2500 });
    expect(postedForm(mocks.updatePersonalCategoryAction)).toEqual({
      id: "c1",
      name: "Food",
      monthlyLimit: "2500",
      goalAmount: "",
      goalDate: "",
    });
  });

  it("resumes a paused recurring item and changes its amount", async () => {
    mocks.templateFindFirst.mockResolvedValue({
      name: "Gym",
      categoryId: "c1",
      amount: 400,
      frequency: "MONTHLY",
      dayOfMonth: null,
      active: false,
    });
    await call("update_personal_recurring_item", { itemId: "r1", amount: 450, active: true });
    expect(mocks.templateFindFirst).toHaveBeenCalledWith({ where: { id: "r1", userId: "u1" } });
    expect(postedForm(mocks.updatePersonalRecurringTemplateAction)).toEqual({
      id: "r1",
      name: "Gym",
      categoryId: "c1",
      amount: "450",
      frequency: "MONTHLY",
    });
    expect(mocks.setPersonalRecurringTemplateActiveAction).toHaveBeenCalledWith("r1", true);
  });

  it("moves a planned bill's due date and keeps the rest", async () => {
    mocks.plannedFindFirst.mockResolvedValue({
      name: "Dentist",
      amount: 900,
      categoryId: "c1",
      dueDate: new Date("2026-12-20T00:00:00Z"),
    });
    await call("update_personal_planned_bill", { billId: "p1", dueDate: "2027-01-10" });
    expect(postedForm(mocks.updatePersonalPlannedExpenseAction)).toEqual({
      id: "p1",
      name: "Dentist",
      amount: "900",
      categoryId: "c1",
      dueDate: "2027-01-10",
    });
  });
});

describe("reads from the page's loader", () => {
  it("summarises the user's month on their own start day", async () => {
    mocks.loadPersonalBudgetPosition.mockResolvedValue(position);
    const { data } = await call("get_personal_budget_summary", { date: "2026-12-01" });
    // Starting on the 25th, 1 Dec falls in 25 Nov to 24 Dec.
    expect(data.period).toEqual({ start: "2026-11-25", end: "2026-12-24" });
    expect(mocks.loadPersonalBudgetPosition).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1", startDay: 25, sharedLabel: "shared" }),
    );
    expect(data).toMatchObject({
      income: 20000,
      expenses: 8000,
      savings: 2000,
      safeToSpend: { amount: 9000, status: "healthy", breakdown: { income: 20000 } },
    });
  });

  it("lists recurring items with this period's status, and planned bills", async () => {
    mocks.loadPersonalBudgetPosition.mockResolvedValue(position);
    const items = (await call("list_personal_recurring_items")).data.items;
    expect(items).toEqual([expect.objectContaining({ id: "r1", categoryName: "Health", status: "acknowledged" })]);
    const bills = (await call("list_personal_planned_bills")).data.bills;
    expect(bills).toEqual([expect.objectContaining({ id: "p1", dueDate: "2026-12-20", status: "due" })]);
  });

  it("passes the month start day to the action, which validates it", async () => {
    mocks.setPersonalBudgetMonthStartDayAction.mockResolvedValueOnce({ error: "Choose a day from 1 to 28" });
    const result = await call("set_personal_budget_month_start_day", { day: 31 });
    expect(mocks.setPersonalBudgetMonthStartDayAction).toHaveBeenCalledWith(31);
    expect(result).toMatchObject({ isError: true, text: "Choose a day from 1 to 28" });
  });
});

type Row = Record<string, unknown> & { createdAt: Date };

/** Answers a findMany from `rows`, applying its `where` (plain values and
 * `createdAt: { gte }`), so a test shows which stored rows a guard reaches. */
function storedRows(rows: Row[]) {
  return async ({ where }: { where: Record<string, unknown> }) =>
    rows.filter((row) =>
      Object.entries(where).every(([key, value]) =>
        key === "createdAt" ? row.createdAt >= (value as { gte: Date }).gte : row[key] === value,
      ),
    );
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000);

// GAP-103: an assistant that got no answer sends the same call again.
describe("a repeated add_personal_transaction", () => {
  // allowDuplicate skips the read, which would leave its rows for the next test.
  afterEach(() => mocks.transactionFindMany.mockReset().mockResolvedValue([]));

  const args = { categoryId: "c1", amount: 120.5, date: "2026-12-20", description: "Lunch " };
  const row = {
    id: "pt-first",
    userId: "u1",
    createdAt: minutesAgo(1),
    categoryId: "c1",
    plannedExpenseId: null,
    type: "EXPENSE",
    amount: 120.5,
    date: new Date("2026-12-20T00:00:00Z"),
    description: "Lunch",
  };
  // GAP-111: the same money coming back, stored negated.
  const refundRow = { ...row, amount: -120.5 };
  const refund = { ...args, refund: true };

  it.each([
    ["the same call", row, args],
    ["no description", { ...row, description: null }, { ...args, description: undefined }],
    ["the same planned bill", { ...row, plannedExpenseId: "p1" }, { ...args, plannedExpenseId: "p1" }],
    ["refund: false spelled out", row, { ...args, refund: false }],
    ["the same refund", refundRow, refund],
  ])("returns the first transaction for %s", async (_name, stored, repeat) => {
    mocks.transactionFindMany.mockImplementationOnce(storedRows([stored]) as never);
    const { data } = await call("add_personal_transaction", repeat);
    expect(data).toEqual({ ok: true, duplicate: true, id: "pt-first" });
    expect(mocks.createPersonalTransactionAction).not.toHaveBeenCalled();
  });

  it.each([
    ["allowDuplicate", row, { ...args, allowDuplicate: true }],
    ["another amount", row, { ...args, amount: 120.51 }],
    ["another date", row, { ...args, date: "2026-12-21" }],
    ["another description", row, { ...args, description: "Dinner" }],
    ["another category", row, { ...args, categoryId: "c2" }],
    ["a planned bill", row, { ...args, plannedExpenseId: "p1" }],
    ["a row older than 5 minutes", { ...row, createdAt: minutesAgo(5.1) }, args],
    ["another member's row", { ...row, userId: "u2" }, args],
    ["a refund of an equal purchase", row, refund],
    ["a purchase equal to a refund", refundRow, args],
    ["another refund amount", refundRow, { ...refund, amount: 120.51 }],
  ])("still logs it with %s", async (_name, stored, next) => {
    mocks.transactionFindMany.mockImplementationOnce(storedRows([stored]) as never);
    const { data } = await call("add_personal_transaction", next);
    expect(data).toEqual({ ok: true, id: "pt-new" });
    expect(mocks.createPersonalTransactionAction).toHaveBeenCalledOnce();
    expect(postedForm(mocks.createPersonalTransactionAction)).not.toHaveProperty("allowDuplicate");
  });

  it("logs a refund with a positive amount (GAP-111)", async () => {
    await call("add_personal_transaction", refund);
    expect(postedForm(mocks.createPersonalTransactionAction)).toEqual({
      categoryId: "c1",
      amount: "120.5",
      date: "2026-12-20",
      description: "Lunch ",
      refund: "on",
    });
  });

  it("relays the action's refusal of a refund on an income category, even next to an equal income", async () => {
    mocks.transactionFindMany.mockImplementationOnce(storedRows([{ ...row, type: "INCOME" }]) as never);
    mocks.createPersonalTransactionAction.mockResolvedValueOnce({
      error: "Only an expense category can take a refund",
    } as never);
    const result = await call("add_personal_transaction", refund);
    expect(result).toMatchObject({ isError: true, text: "Only an expense category can take a refund" });
    expect(postedForm(mocks.createPersonalTransactionAction)).toMatchObject({ amount: "120.5", refund: "on" });
  });
});
