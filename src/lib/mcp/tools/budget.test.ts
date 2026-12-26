// MCP-6: the household budget tools, through a real MCP client and server
// joined in memory. The Server Actions they wrap are mocked (each has its own
// tests): what's checked here is what the tools add on top: filling an edit
// form from the stored row so a left-out field (a split above all) survives,
// mapping arguments onto the actions' form fields, household scoping of the
// reads, and feeding the page's calculators.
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
  templateFindMany: vi.fn(async () => []),
  ackFindMany: vi.fn(async () => []),
  plannedFindFirst: vi.fn(),
  plannedFindMany: vi.fn(async () => []),
  memberFindMany: vi.fn(async () => []),
  settlementFindMany: vi.fn(async (): Promise<unknown> => []),
  settlementGroupBy: vi.fn(async () => []),
  loadUnsettledSplitBills: vi.fn(async () => []),
  loadHouseholdSafeToSpend: vi.fn(async () => ({ amount: 1234, status: "healthy" })),
  createCategoryAction: vi.fn(async () => ({})),
  updateCategoryAction: vi.fn(async () => ({})),
  deleteCategoryAction: vi.fn(async () => ({})),
  createTransactionAction: vi.fn(async () => ({ createdId: "tx-new" })),
  updateTransactionAction: vi.fn(async () => ({})),
  deleteTransactionAction: vi.fn(async () => ({})),
  createRecurringTemplateAction: vi.fn(async () => ({})),
  updateRecurringTemplateAction: vi.fn(async () => ({})),
  setRecurringTemplateActiveAction: vi.fn(async () => ({})),
  deleteRecurringTemplateAction: vi.fn(async () => ({})),
  logRecurringTemplateAction: vi.fn(async () => ({})),
  acknowledgeTemplatePeriodAction: vi.fn(async () => ({})),
  unacknowledgeTemplatePeriodAction: vi.fn(async () => ({})),
  createPlannedExpenseAction: vi.fn(async () => ({})),
  updatePlannedExpenseAction: vi.fn(async () => ({})),
  deletePlannedExpenseAction: vi.fn(async () => ({})),
  recordSettlementAction: vi.fn(async () => ({})),
  deleteSettlementAction: vi.fn(async () => ({})),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    budgetCategory: { findFirst: mocks.categoryFindFirst, findMany: mocks.categoryFindMany },
    transaction: { findFirst: mocks.transactionFindFirst, findMany: mocks.transactionFindMany },
    recurringTemplate: { findFirst: mocks.templateFindFirst, findMany: mocks.templateFindMany },
    recurringTemplateAck: { findMany: mocks.ackFindMany },
    plannedExpense: { findFirst: mocks.plannedFindFirst, findMany: mocks.plannedFindMany },
    householdMember: { findMany: mocks.memberFindMany },
    memberSettlement: { findMany: mocks.settlementFindMany, groupBy: mocks.settlementGroupBy },
  },
}));
vi.mock("@/lib/session", () => ({
  requireHousehold: vi.fn(async () => ({
    household: { id: "h1", currencyCode: "SEK", budgetMonthStartDay: 1 },
    userId: "u1",
  })),
}));
vi.mock("@/lib/actions/errors", () => ({ fail: async (key: string) => ({ error: `error:${key}` }) }));
vi.mock("@/lib/budget/load-budget-tabs-data", () => ({ loadUnsettledSplitBills: mocks.loadUnsettledSplitBills }));
vi.mock("@/lib/household-safe-to-spend", () => ({ loadHouseholdSafeToSpend: mocks.loadHouseholdSafeToSpend }));
vi.mock("@/app/dashboard/budget/category-actions", () => ({
  createCategoryAction: mocks.createCategoryAction,
  updateCategoryAction: mocks.updateCategoryAction,
  deleteCategoryAction: mocks.deleteCategoryAction,
}));
vi.mock("@/app/dashboard/budget/transaction-actions", () => ({
  createTransactionAction: mocks.createTransactionAction,
  updateTransactionAction: mocks.updateTransactionAction,
  deleteTransactionAction: mocks.deleteTransactionAction,
}));
vi.mock("@/app/dashboard/budget/recurring-actions", () => ({
  createRecurringTemplateAction: mocks.createRecurringTemplateAction,
  updateRecurringTemplateAction: mocks.updateRecurringTemplateAction,
  setRecurringTemplateActiveAction: mocks.setRecurringTemplateActiveAction,
  deleteRecurringTemplateAction: mocks.deleteRecurringTemplateAction,
  logRecurringTemplateAction: mocks.logRecurringTemplateAction,
  acknowledgeTemplatePeriodAction: mocks.acknowledgeTemplatePeriodAction,
  unacknowledgeTemplatePeriodAction: mocks.unacknowledgeTemplatePeriodAction,
}));
vi.mock("@/app/dashboard/budget/planned-expense-actions", () => ({
  createPlannedExpenseAction: mocks.createPlannedExpenseAction,
  updatePlannedExpenseAction: mocks.updatePlannedExpenseAction,
  deletePlannedExpenseAction: mocks.deletePlannedExpenseAction,
}));
vi.mock("@/app/dashboard/budget/settlement-actions", () => ({
  recordSettlementAction: mocks.recordSettlementAction,
  deleteSettlementAction: mocks.deleteSettlementAction,
}));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: async () => "UTC" }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const { registerBudgetTools } = await import("@/lib/mcp/tools/budget");

let client: Client;

beforeAll(async () => {
  const server = new McpServer({ name: "test", version: "0" });
  registerBudgetTools(server);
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

/** The form a mocked form action was called with, repeated fields as arrays. */
function postedForm(action: { mock: { calls: unknown[][] } }): Record<string, string | string[]> {
  const form = action.mock.calls[0][1] as FormData;
  const out: Record<string, string | string[]> = {};
  for (const key of new Set(form.keys())) {
    const values = form.getAll(key).map(String);
    out[key] = values.length > 1 ? values : values[0];
  }
  return out;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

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

describe("categories", () => {
  it("creates one and returns its id, found by its (unique) name in this household", async () => {
    mocks.categoryFindFirst.mockResolvedValue({ id: "cat-new" });
    const { data } = await call("create_budget_category", { name: " Food ", type: "EXPENSE", monthlyLimit: 3000 });
    expect(postedForm(mocks.createCategoryAction)).toEqual({ name: " Food ", type: "EXPENSE", monthlyLimit: "3000" });
    expect(mocks.categoryFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { householdId: "h1", name: { equals: "Food", mode: "insensitive" } } }),
    );
    expect(data).toEqual({ ok: true, id: "cat-new" });
  });

  it("relays the action's refusal", async () => {
    mocks.createCategoryAction.mockResolvedValueOnce({ error: "That name is taken" });
    const result = await call("create_budget_category", { name: "Food", type: "EXPENSE" });
    expect(result).toMatchObject({ isError: true, text: "That name is taken" });
  });

  it("edits only what was sent, and null removes a limit", async () => {
    mocks.categoryFindFirst.mockResolvedValue({
      name: "Savings",
      monthlyLimit: 500,
      rolloverEnabled: true,
      goalAmount: 10000,
      goalDate: new Date("2027-06-01T00:00:00Z"),
    });
    await call("update_budget_category", { categoryId: "c1", monthlyLimit: null });
    expect(mocks.categoryFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c1", householdId: "h1" } }));
    expect(postedForm(mocks.updateCategoryAction)).toEqual({
      id: "c1",
      name: "Savings",
      monthlyLimit: "",
      rolloverEnabled: "on",
      goalAmount: "10000",
      goalDate: "2027-06-01",
    });
  });

  it("refuses another household's category without calling the action", async () => {
    mocks.categoryFindFirst.mockResolvedValue(null);
    const result = await call("update_budget_category", { categoryId: "c-other", name: "Mine" });
    expect(result).toMatchObject({ isError: true, text: "error:categoryNotFound" });
    expect(mocks.updateCategoryAction).not.toHaveBeenCalled();
  });
});

describe("transactions", () => {
  it("logs a split expense with each member's share and payment", async () => {
    const { data } = await call("add_transaction", {
      categoryId: "c1",
      amount: 300,
      splits: [
        { memberId: "m1", share: 150, paid: 300 },
        { memberId: "m2", share: 150 },
      ],
    });
    expect(postedForm(mocks.createTransactionAction)).toEqual({
      categoryId: "c1",
      amount: "300",
      date: today(),
      splitEnabled: "on",
      splitMemberId: ["m1", "m2"],
      splitAmount: ["150", "150"],
      splitPaid: ["300", "0"],
    });
    expect(data).toEqual({ ok: true, id: "tx-new" });
  });

  const stored = {
    categoryId: "c1",
    amount: 300,
    date: new Date("2026-11-03T00:00:00Z"),
    description: "Groceries",
    isRecurring: false,
    recurrenceFrequency: null,
    splits: [
      { householdMemberId: "m1", amountOwed: 150, amountPaid: 300 },
      { householdMemberId: "m2", amountOwed: 150, amountPaid: 0 },
    ],
  };

  it("edits one field and keeps the rest, the split included", async () => {
    mocks.transactionFindFirst.mockResolvedValue(stored);
    await call("update_transaction", { transactionId: "t1", description: "Food shop" });
    expect(mocks.transactionFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "t1", householdId: "h1" } }),
    );
    expect(postedForm(mocks.updateTransactionAction)).toEqual({
      id: "t1",
      categoryId: "c1",
      amount: "300",
      date: "2026-11-03",
      description: "Food shop",
      splitEnabled: "on",
      splitMemberId: ["m1", "m2"],
      splitAmount: ["150", "150"],
      splitPaid: ["300", "0"],
    });
  });

  it("stops splitting with an empty split and clears the description with null", async () => {
    mocks.transactionFindFirst.mockResolvedValue(stored);
    await call("update_transaction", { transactionId: "t1", splits: [], description: null });
    const form = postedForm(mocks.updateTransactionAction);
    expect(form.splitEnabled).toBeUndefined();
    expect(form.description).toBeUndefined();
  });

  it("answers not found for a transaction outside the household", async () => {
    mocks.transactionFindFirst.mockResolvedValue(null);
    const result = await call("update_transaction", { transactionId: "t-other", amount: 5 });
    expect(result).toMatchObject({ isError: true, text: "error:transactionNotFound" });
    expect(mocks.updateTransactionAction).not.toHaveBeenCalled();
  });

  it("lists transactions with their splits", async () => {
    mocks.transactionFindMany.mockResolvedValue([
      {
        id: "t1",
        date: new Date("2026-11-03T00:00:00Z"),
        amount: 300,
        type: "EXPENSE",
        description: null,
        category: { id: "c1", name: "Food" },
        recurringTemplateId: null,
        plannedExpenseId: null,
        splits: [{ householdMemberId: "m1", amountOwed: 300, amountPaid: 300 }],
      },
    ] as never);
    const { data } = await call("list_transactions", { from: "2026-11-01", to: "2026-11-30" });
    expect(data.transactions[0]).toMatchObject({ date: "2026-11-03", splits: [{ memberId: "m1", share: 300, paid: 300 }] });
    expect(data).toMatchObject({ total: 1, totalsByType: { INCOME: 0, EXPENSE: 300, SAVINGS: 0 }, truncated: false });
  });

  // GAP-105. The first read is the light rows, the second the full ones.
  describe("search and totals", () => {
    const light = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      amount: 100,
      type: "EXPENSE",
      description: null,
      category: { name: "Food" },
      ...over,
    });
    /** Answers the light read with `rows` and the full read with the ids it asks for. */
    const store = (rows: ReturnType<typeof light>[]) => {
      mocks.transactionFindMany.mockResolvedValueOnce(rows);
      mocks.transactionFindMany.mockImplementationOnce((async ({ where }: { where: { id: { in: string[] } } }) =>
        rows
          .filter((row) => where.id.in.includes(row.id))
          .map((row) => ({ ...row, date: new Date("2026-11-03T00:00:00Z"), splits: [] }))) as never);
    };
    const ids = (data: { transactions: { id: string }[] }) => data.transactions.map((tx) => tx.id);

    it("finds a word without its accents, in the description or the category name", async () => {
      store([
        light("t1", { description: "Café Örebro" }),
        light("t2", { description: "Bakery" }),
        light("t3", { category: { name: "Caféer" } }),
      ]);
      const { data } = await call("list_transactions", { search: " cafe " });
      expect(ids(data)).toEqual(["t1", "t3"]);
      expect(data).toMatchObject({ total: 2, totalsByType: { EXPENSE: 200 }, truncated: false });
    });

    it("finds an exact amount", async () => {
      store([light("t1", { amount: 340.5 }), light("t2", { amount: 340 })]);
      expect(ids((await call("list_transactions", { search: "340,50" })).data)).toEqual(["t1"]);
    });

    it("sums each type on its own, to the cent", async () => {
      store([
        light("t1", { amount: 0.1 }),
        light("t2", { amount: 0.2 }),
        light("t3", { amount: 1000, type: "INCOME" }),
        light("t4", { amount: 50, type: "SAVINGS" }),
      ]);
      const { data } = await call("list_transactions");
      expect(data.totalsByType).toEqual({ INCOME: 1000, EXPENSE: 0.3, SAVINGS: 50 });
    });

    it("returns the newest 500 of 501 matches, says so, and totals all 501", async () => {
      store(Array.from({ length: 501 }, (_, i) => light(`t${i}`, { amount: 2 })));
      const { data } = await call("list_transactions", { search: "food" });
      expect(data.transactions).toHaveLength(500);
      expect(ids(data)).not.toContain("t500");
      expect(data).toMatchObject({ total: 501, totalsByType: { EXPENSE: 1002 }, truncated: true });
    });

    it("keeps both reads in the household, dates and category", async () => {
      store([light("t1")]);
      await call("list_transactions", { from: "2026-11-01", to: "2026-11-30", categoryId: "c1", search: "food" });
      const wheres = mocks.transactionFindMany.mock.calls.map((args: unknown[]) => (args[0] as { where: unknown }).where);
      expect(wheres).toEqual([
        {
          householdId: "h1",
          categoryId: "c1",
          date: { gte: new Date("2026-11-01T00:00:00.000Z"), lte: new Date("2026-11-30T23:59:59.999Z") },
        },
        { householdId: "h1", id: { in: ["t1"] } },
      ]);
    });

    it("refuses a search over 80 characters", async () => {
      expect((await call("list_transactions", { search: "a".repeat(81) })).isError).toBe(true);
      expect(mocks.transactionFindMany).not.toHaveBeenCalled();
    });
  });
});

describe("get_budget_summary", () => {
  const rows = [
    { categoryId: "food", type: "EXPENSE", amount: 200, category: { name: "Food" } },
    { categoryId: "food", type: "EXPENSE", amount: 100, category: { name: "Food" } },
    { categoryId: "pay", type: "INCOME", amount: 1000, category: { name: "Salary" } },
  ];

  it("totals the month per type and category, with limits and safe to spend", async () => {
    mocks.transactionFindMany.mockResolvedValue(rows as never);
    mocks.categoryFindMany.mockResolvedValue([{ id: "food", name: "Food", monthlyLimit: 250 }] as never);
    const { data } = await call("get_budget_summary");
    expect(data).toMatchObject({
      currency: "SEK",
      income: 1000,
      expenses: 300,
      savings: 0,
      limits: [{ categoryId: "food", name: "Food", monthlyLimit: 250, spent: 300 }],
      safeToSpend: { amount: 1234, status: "healthy" },
    });
    expect(mocks.loadHouseholdSafeToSpend).toHaveBeenCalledWith("h1", expect.any(Date), 1);
  });

  it("leaves safe to spend out for another month", async () => {
    const { data } = await call("get_budget_summary", { date: "2020-02-10" });
    expect(data.period).toEqual({ start: "2020-02-01", end: "2020-02-29" });
    expect(data.safeToSpend).toBeNull();
    expect(mocks.loadHouseholdSafeToSpend).not.toHaveBeenCalled();
  });
});

describe("recurring items", () => {
  const rent = {
    id: "r1",
    name: "Rent",
    categoryId: "c1",
    amount: 8000,
    type: "EXPENSE",
    frequency: "MONTHLY",
    dayOfMonth: 25,
    active: true,
    createdAt: new Date("2020-01-01T00:00:00Z"),
    category: { name: "Housing" },
    splits: [
      { householdMemberId: "m1", amountOwed: 4000 },
      { householdMemberId: "m2", amountOwed: 4000 },
    ],
  };

  it("lists items with this period's status from the page's calculator", async () => {
    mocks.templateFindMany.mockResolvedValue([rent, { ...rent, id: "r2", active: false, splits: [] }] as never);
    mocks.transactionFindMany.mockResolvedValue([{ recurringTemplateId: "r1", date: new Date() }] as never);
    const { data } = await call("list_recurring_items");
    expect(data.items.map((i: { id: string; status: string | null }) => [i.id, i.status])).toEqual([
      ["r1", "posted"],
      ["r2", null],
    ]);
    expect(data.items[0].splits).toEqual([
      { memberId: "m1", share: 4000 },
      { memberId: "m2", share: 4000 },
    ]);
  });

  it("pauses an item without re-posting its form", async () => {
    mocks.templateFindFirst.mockResolvedValue(rent);
    await call("update_recurring_item", { itemId: "r1", active: false });
    expect(mocks.updateRecurringTemplateAction).not.toHaveBeenCalled();
    expect(mocks.setRecurringTemplateActiveAction).toHaveBeenCalledWith("r1", false);
  });

  it("edits the amount and keeps the rest, the split included", async () => {
    mocks.templateFindFirst.mockResolvedValue(rent);
    await call("update_recurring_item", { itemId: "r1", amount: 9000, splits: [{ memberId: "m1", share: 9000 }] });
    expect(postedForm(mocks.updateRecurringTemplateAction)).toEqual({
      id: "r1",
      name: "Rent",
      categoryId: "c1",
      amount: "9000",
      frequency: "MONTHLY",
      dayOfMonth: "25",
      splitEnabled: "on",
      splitMemberId: "m1",
      splitAmount: "9000",
    });
    expect(mocks.setRecurringTemplateActiveAction).not.toHaveBeenCalled();
  });

  it("marks handled and undoes it through the acknowledge actions", async () => {
    await call("set_recurring_item_handled", { itemId: "r1", handled: true });
    await call("set_recurring_item_handled", { itemId: "r1", handled: false });
    expect(mocks.acknowledgeTemplatePeriodAction).toHaveBeenCalledWith("r1");
    expect(mocks.unacknowledgeTemplatePeriodAction).toHaveBeenCalledWith("r1");
  });
});

describe("planned bills", () => {
  it("lists bills with their status this month", async () => {
    mocks.plannedFindMany.mockResolvedValue([
      {
        id: "p1",
        name: "Car tax",
        amount: 1200,
        dueDate: new Date("2000-01-15T00:00:00Z"),
        categoryId: "c1",
        category: { name: "Car", type: "EXPENSE" },
        transaction: null,
        splits: [],
      },
    ] as never);
    const { data } = await call("list_planned_bills");
    expect(data.bills[0]).toMatchObject({ id: "p1", type: "EXPENSE", dueDate: "2000-01-15", status: "overdue" });
  });

  it("edits the due date and keeps the split", async () => {
    mocks.plannedFindFirst.mockResolvedValue({
      name: "Car tax",
      amount: 1200,
      categoryId: "c1",
      dueDate: new Date("2027-01-15T00:00:00Z"),
      splits: [{ householdMemberId: "m1", amountOwed: 1200 }],
    });
    await call("update_planned_bill", { billId: "p1", dueDate: "2027-02-01" });
    expect(mocks.plannedFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "p1", householdId: "h1" } }));
    expect(postedForm(mocks.updatePlannedExpenseAction)).toMatchObject({
      dueDate: "2027-02-01",
      splitMemberId: "m1",
      splitAmount: "1200",
    });
  });
});

describe("balances and repayments", () => {
  it("nets split bills and repayments into the fewest repayments", async () => {
    mocks.memberFindMany.mockResolvedValue([
      { id: "m1", user: { displayName: "Ada" } },
      { id: "m2", user: { displayName: "Bo" } },
    ] as never);
    mocks.loadUnsettledSplitBills.mockResolvedValue([
      {
        id: "t1",
        amount: 300,
        date: new Date("2026-11-03T00:00:00Z"),
        description: null,
        category: { name: "Food" },
        splits: [
          { householdMemberId: "m1", amountOwed: 150, amountPaid: 300 },
          { householdMemberId: "m2", amountOwed: 150, amountPaid: 0 },
        ],
      },
    ] as never);
    mocks.settlementGroupBy.mockResolvedValue([{ fromMemberId: "m2", toMemberId: "m1", _sum: { amount: 50 } }] as never);
    const { data } = await call("get_budget_balances");
    expect(data.suggestedRepayments).toEqual([{ fromMemberId: "m2", toMemberId: "m1", amount: 100 }]);
    expect(data.balances).toEqual(
      expect.arrayContaining([
        { memberId: "m1", netBalance: 100 },
        { memberId: "m2", netBalance: -100 },
      ]),
    );
    expect(mocks.loadUnsettledSplitBills).toHaveBeenCalledWith("h1");
  });

  it("records a repayment dated today when no date is given", async () => {
    await call("record_repayment", { fromMemberId: "m2", toMemberId: "m1", amount: 100 });
    expect(postedForm(mocks.recordSettlementAction)).toEqual({
      fromMemberId: "m2",
      toMemberId: "m1",
      amount: "100",
      date: today(),
    });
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
describe("a repeated add_transaction", () => {
  // allowDuplicate skips the read, which would leave its rows for the next test.
  afterEach(() => mocks.transactionFindMany.mockReset().mockResolvedValue([]));

  const args = {
    categoryId: "c1",
    amount: 300.1,
    date: "2026-12-20",
    description: " Groceries ",
    splits: [
      { memberId: "m1", share: 150.05, paid: 300.1 },
      { memberId: "m2", share: 150.05 },
    ],
  };
  const row = {
    id: "tx-first",
    householdId: "h1",
    createdByUserId: "u1",
    createdAt: minutesAgo(1),
    categoryId: "c1",
    plannedExpenseId: null,
    amount: 300.1,
    date: new Date("2026-12-20T00:00:00Z"),
    description: "Groceries",
    splits: [
      { householdMemberId: "m1", amountOwed: 150.05, amountPaid: 300.1 },
      { householdMemberId: "m2", amountOwed: 150.05, amountPaid: 0 },
    ],
  };
  const unsplit = { categoryId: "c1", amount: 300.1, date: "2026-12-20", description: "Groceries" };

  function store(...rows: Row[]) {
    mocks.transactionFindMany.mockImplementationOnce(storedRows(rows) as never);
  }

  it.each([
    ["the same call", row, args],
    ["the members in another order", row, { ...args, splits: [...args.splits].reverse() }],
    [
      "a member with no share and no payment added",
      row,
      { ...args, splits: [...args.splits, { memberId: "m3", share: 0, paid: 0 }] },
    ],
    ["a payment of 0 spelled out", row, { ...args, splits: [args.splits[0], { ...args.splits[1], paid: 0 }] }],
    ["no split", { ...row, splits: [] }, unsplit],
    ["an empty split", { ...row, splits: [] }, { ...unsplit, splits: [] }],
    ["no description", { ...row, description: null }, { ...args, description: undefined }],
    ["a blank description", { ...row, description: null }, { ...args, description: "  " }],
    ["the same planned bill", { ...row, plannedExpenseId: "p1" }, { ...args, plannedExpenseId: "p1" }],
  ])("returns the first transaction for %s", async (_name, stored, repeat) => {
    store(stored);
    const { data } = await call("add_transaction", repeat);
    expect(data).toEqual({ ok: true, duplicate: true, id: "tx-first" });
    expect(mocks.createTransactionAction).not.toHaveBeenCalled();
  });

  it("matches today's date when none is given", async () => {
    store({ ...row, date: new Date(`${today()}T00:00:00Z`) });
    const { data } = await call("add_transaction", { ...args, date: undefined });
    expect(data).toEqual({ ok: true, duplicate: true, id: "tx-first" });
  });

  it.each([
    ["allowDuplicate", row, { ...args, allowDuplicate: true }],
    ["another amount", { ...row, splits: [] }, { ...unsplit, amount: 300.11 }],
    ["another date", row, { ...args, date: "2026-12-21" }],
    ["another description", row, { ...args, description: "Groceries again" }],
    ["another category", row, { ...args, categoryId: "c2" }],
    ["a planned bill", row, { ...args, plannedExpenseId: "p1" }],
    ["no planned bill where the first paid one", { ...row, plannedExpenseId: "p1" }, args],
    [
      "other shares",
      row,
      { ...args, splits: [{ memberId: "m1", share: 200.1, paid: 300.1 }, { memberId: "m2", share: 100 }] },
    ],
    [
      "equal shares paid by the other member",
      row,
      { ...args, splits: [{ memberId: "m1", share: 150.05 }, { memberId: "m2", share: 150.05, paid: 300.1 }] },
    ],
    ["no split where the first had one", row, unsplit],
    ["a split where the first had none", { ...row, splits: [] }, args],
    ["a row older than 5 minutes", { ...row, createdAt: minutesAgo(5.1) }, args],
    ["another member's row", { ...row, createdByUserId: "u2" }, args],
    ["another household's row", { ...row, householdId: "h2" }, args],
  ])("still logs it with %s", async (_name, stored, next) => {
    store(stored);
    const { data } = await call("add_transaction", next);
    expect(data).toEqual({ ok: true, id: "tx-new" });
    expect(mocks.createTransactionAction).toHaveBeenCalledOnce();
    expect(postedForm(mocks.createTransactionAction)).not.toHaveProperty("allowDuplicate");
  });
});

describe("a repeated record_repayment", () => {
  afterEach(() => mocks.settlementFindMany.mockReset().mockResolvedValue([]));

  const args = { fromMemberId: "m2", toMemberId: "m1", amount: 77.5, date: "2026-12-20" };
  const row = {
    id: "s-first",
    householdId: "h1",
    createdByUserId: "u1",
    createdAt: minutesAgo(1),
    fromMemberId: "m2",
    toMemberId: "m1",
    amount: 77.5,
    date: new Date("2026-12-20T00:00:00Z"),
  };

  it("returns the first repayment and records nothing", async () => {
    mocks.settlementFindMany.mockImplementationOnce(storedRows([row]) as never);
    const { data } = await call("record_repayment", args);
    expect(data).toEqual({ ok: true, duplicate: true, id: "s-first" });
    expect(mocks.recordSettlementAction).not.toHaveBeenCalled();
  });

  it.each([
    ["allowDuplicate", row, { ...args, allowDuplicate: true }],
    ["another amount", row, { ...args, amount: 77.51 }],
    ["another date", row, { ...args, date: "2026-12-21" }],
    ["the other direction", row, { ...args, fromMemberId: "m1", toMemberId: "m2" }],
    ["a row older than 5 minutes", { ...row, createdAt: minutesAgo(5.1) }, args],
    ["another member's row", { ...row, createdByUserId: "u2" }, args],
    ["another household's row", { ...row, householdId: "h2" }, args],
  ])("still records it with %s", async (_name, stored, next) => {
    mocks.settlementFindMany.mockImplementationOnce(storedRows([stored]) as never);
    const { data } = await call("record_repayment", next);
    expect(data).toEqual({ ok: true });
    expect(mocks.recordSettlementAction).toHaveBeenCalledOnce();
    expect(postedForm(mocks.recordSettlementAction)).not.toHaveProperty("allowDuplicate");
  });
});
