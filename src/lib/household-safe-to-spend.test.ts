import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transactions: vi.fn(),
  templates: vi.fn(),
  acks: vi.fn(),
  planned: vi.fn(),
  categories: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    transaction: { findMany: mocks.transactions },
    recurringTemplate: { findMany: mocks.templates },
    recurringTemplateAck: { findMany: mocks.acks },
    plannedExpense: { findMany: mocks.planned },
    budgetCategory: { findMany: mocks.categories },
  },
}));

import { loadHouseholdSafeToSpend, loadHouseholdSafeToSpendResult } from "./household-safe-to-spend";

const NOW = new Date(2026, 9, 18, 12);

function tx(type: "INCOME" | "EXPENSE" | "SAVINGS", amount: number, date: Date, categoryId = "c1") {
  return {
    categoryId,
    category: { name: categoryId },
    type,
    amount,
    date,
    isRecurring: false,
    recurringTemplateId: null,
  };
}

describe("loadHouseholdSafeToSpend", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transactions.mockResolvedValue([]);
    mocks.templates.mockResolvedValue([]);
    mocks.acks.mockResolvedValue([]);
    mocks.planned.mockResolvedValue([]);
    mocks.categories.mockResolvedValue([]);
  });

  it("is this month's income minus expenses and savings so far", async () => {
    mocks.transactions.mockResolvedValue([
      tx("INCOME", 1000, new Date(2026, 9, 2), "salary"),
      tx("EXPENSE", 300, new Date(2026, 9, 5), "food"),
      tx("SAVINGS", 100, new Date(2026, 9, 6), "buffer"),
    ]);
    const result = await loadHouseholdSafeToSpend("h1", NOW);
    expect(result.amount).toBe(600);
    expect(result.status).toBe("healthy");
  });

  it("ignores earlier months' transactions (the lookback only feeds the recurring estimate)", async () => {
    mocks.transactions.mockResolvedValue([
      tx("INCOME", 5000, new Date(2026, 8, 2), "salary"),
      tx("EXPENSE", 200, new Date(2026, 9, 5), "food"),
    ]);
    const result = await loadHouseholdSafeToSpend("h1", NOW);
    expect(result.amount).toBe(-200);
    expect(result.status).toBe("over");
  });

  it("scopes every query to the household", async () => {
    await loadHouseholdSafeToSpend("h1", NOW);
    expect(mocks.transactions.mock.calls[0][0].where.householdId).toBe("h1");
    expect(mocks.templates.mock.calls[0][0].where).toEqual({ householdId: "h1", active: true });
    expect(mocks.acks.mock.calls[0][0].where).toEqual({
      recurringTemplate: { householdId: "h1" },
      periodKey: { gte: "2025-10" },
    });
    expect(mocks.planned.mock.calls[0][0].where.householdId).toBe("h1");
    expect(mocks.categories.mock.calls[0][0].where.householdId).toBe("h1");
  });

  it("bounds the ack read to the 12-month lookback (PERF-37)", async () => {
    await loadHouseholdSafeToSpend("h1", NOW);
    // NOW is in October 2026: the transactions start 12 months earlier, and so do the acks.
    expect(mocks.transactions.mock.calls[0][0].where.date.gte).toEqual(new Date(2025, 9, 1));
    expect(mocks.acks.mock.calls[0][0].where.periodKey).toEqual({ gte: "2025-10" });
  });

  it("is unchanged by an ack 13 months old, which the bound leaves out (PERF-37)", async () => {
    const template = {
      id: "t1",
      name: "Rent",
      amount: 800,
      type: "EXPENSE",
      frequency: "MONTHLY",
      active: true,
      createdAt: new Date(2025, 0, 1),
      categoryId: "rent",
      category: { name: "rent" },
    };
    mocks.transactions.mockResolvedValue([tx("INCOME", 1000, new Date(2026, 9, 2), "salary")]);
    mocks.templates.mockResolvedValue([template]);
    const without = await loadHouseholdSafeToSpend("h1", NOW);

    // Honour the where like the database would, with the 13-month-old ack present.
    const old = { recurringTemplateId: "t1", periodKey: "2025-09" };
    mocks.acks.mockImplementation(async ({ where }: { where: { periodKey: { gte: string } } }) =>
      [old].filter((a) => a.periodKey >= where.periodKey.gte),
    );
    const withOld = await loadHouseholdSafeToSpend("h1", NOW);

    expect(withOld).toEqual(without);
    expect(await mocks.acks.mock.results[1].value).toEqual([]);
  });

  describe("a quarterly bill (GAP-116)", () => {
    const water = {
      id: "t1",
      name: "Water",
      amount: 900,
      type: "EXPENSE",
      frequency: "QUARTERLY",
      active: true,
      createdAt: new Date(2026, 0, 1),
      categoryId: "home",
    };
    const salary = tx("INCOME", 5000, new Date(2026, 9, 2), "salary");
    const paidOn = (date: Date) => ({ ...tx("EXPENSE", 900, date, "home"), recurringTemplateId: "t1" });
    beforeEach(() => {
      mocks.templates.mockResolvedValue([water]);
    });

    it("is subtracted in full while due, last quarter's payment or not", async () => {
      mocks.transactions.mockResolvedValue([salary, paidOn(new Date(2026, 8, 30))]);
      expect((await loadHouseholdSafeToSpend("h1", NOW)).amount).toBe(4100);
    });

    it("counts once, through its transaction, when paid this month", async () => {
      mocks.transactions.mockResolvedValue([salary, paidOn(new Date(2026, 9, 5))]);
      expect((await loadHouseholdSafeToSpend("h1", NOW)).amount).toBe(4100);
    });

    it("costs the quarter's later months nothing once paid in its first", async () => {
      mocks.transactions.mockResolvedValue([
        paidOn(new Date(2026, 9, 5)),
        tx("INCOME", 5000, new Date(2026, 10, 2), "salary"),
      ]);
      expect((await loadHouseholdSafeToSpend("h1", new Date(2026, 10, 10))).amount).toBe(5000);
    });

    it("is paid in the October period (25 Sep to 24 Oct) by a bill logged on 3 Oct", async () => {
      mocks.transactions.mockResolvedValue([salary]);
      const october = new Date(2026, 9, 10);
      expect((await loadHouseholdSafeToSpend("h1", october, 25)).amount).toBe(4100);
      mocks.transactions.mockResolvedValue([salary, paidOn(new Date(2026, 9, 3))]);
      const result = await loadHouseholdSafeToSpendResult("h1", october, 25);
      expect(result.safeToSpend).toBe(4100);
      expect(result.expectedRecurring).toEqual([]);
    });

    it("reads to the end of the quarter, so a bill dated later in it is paid", async () => {
      mocks.transactions.mockResolvedValue([salary, paidOn(new Date(2026, 11, 1))]);
      // Not due, and not this month's expense either.
      expect((await loadHouseholdSafeToSpend("h1", NOW)).amount).toBe(5000);
      expect(mocks.transactions.mock.calls[0][0].where.date.lt).toEqual(new Date(2027, 0, 1));
      await loadHouseholdSafeToSpend("h1", new Date(2026, 11, 28), 25);
      expect(mocks.transactions.mock.calls[1][0].where.date.lt).toEqual(new Date(2027, 2, 25));
    });
  });

  it("holds back what is still unspent of a category limit (UX-138)", async () => {
    mocks.transactions.mockResolvedValue([
      tx("INCOME", 10000, new Date(2026, 9, 2), "salary"),
      tx("EXPENSE", 1200, new Date(2026, 9, 5), "food"),
    ]);
    mocks.categories.mockResolvedValue([
      { id: "food", type: "EXPENSE", monthlyLimit: 3000, rolloverEnabled: false, createdAt: new Date(2026, 0, 1) },
    ]);
    const result = await loadHouseholdSafeToSpend("h1", NOW);
    expect(result.amount).toBe(10000 - 1200 - 1800);
  });

  it("subtracts a planned bill that is due and unpaid", async () => {
    mocks.transactions.mockResolvedValue([tx("INCOME", 1000, new Date(2026, 9, 2), "salary")]);
    mocks.planned.mockResolvedValue([
      {
        id: "p1",
        name: "Dentist",
        amount: 250,
        dueDate: new Date(2026, 9, 25),
        category: { type: "EXPENSE" },
        transaction: null,
      },
    ]);
    const result = await loadHouseholdSafeToSpend("h1", NOW);
    expect(result.amount).toBe(750);
  });

  it("adds planned income expected this month, but not income that's late", async () => {
    mocks.transactions.mockResolvedValue([tx("INCOME", 1000, new Date(2026, 9, 2), "salary")]);
    mocks.planned.mockResolvedValue([
      {
        id: "p1",
        name: "Tax refund",
        amount: 400,
        dueDate: new Date(2026, 9, 25),
        category: { type: "INCOME" },
        transaction: null,
      },
      {
        id: "p2",
        name: "Bonus",
        amount: 5000,
        dueDate: new Date(2026, 8, 25),
        category: { type: "INCOME" },
        transaction: null,
      },
    ]);
    const result = await loadHouseholdSafeToSpend("h1", NOW);
    expect(result.amount).toBe(1400);
  });
});

// UX-134: with the budget month starting on the 25th, 28 September is in
// "October" (25 Sep to 24 Oct), so October's rent logged then belongs to it.
describe("loadHouseholdSafeToSpend with a budget month starting on the 25th (UX-134)", () => {
  const START_DAY = 25;
  const TODAY = new Date(2026, 8, 30, 12);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transactions.mockResolvedValue([]);
    mocks.templates.mockResolvedValue([]);
    mocks.acks.mockResolvedValue([]);
    mocks.planned.mockResolvedValue([]);
    mocks.categories.mockResolvedValue([]);
  });

  it("queries and sums the 25th-to-24th period", async () => {
    mocks.transactions.mockResolvedValue([
      tx("INCOME", 30000, new Date(2026, 8, 25), "salary"),
      tx("EXPENSE", 12500, new Date(2026, 8, 28), "rent"),
      // Before the period starts: September's, not this one's.
      tx("EXPENSE", 999, new Date(2026, 8, 24), "food"),
      // After it ends: read for the recurring statuses only (GAP-116).
      tx("EXPENSE", 777, new Date(2026, 9, 25), "food"),
    ]);

    const result = await loadHouseholdSafeToSpend("h1", TODAY, START_DAY);

    expect(result.amount).toBe(30000 - 12500);
    expect(mocks.transactions.mock.calls[0][0].where.date).toEqual({
      gte: new Date(2025, 8, 25),
      lt: new Date(2026, 11, 25),
    });
  });

  it("counts a rent logged on 28 September against the period, so its template is no longer due", async () => {
    mocks.templates.mockResolvedValue([
      {
        id: "rent",
        name: "Rent",
        categoryId: "rent",
        type: "EXPENSE",
        amount: 12500,
        frequency: "MONTHLY",
        active: true,
        createdAt: new Date(2026, 0, 1),
      },
    ]);
    mocks.transactions.mockResolvedValue([
      { ...tx("EXPENSE", 12500, new Date(2026, 8, 28), "rent"), recurringTemplateId: "rent" },
    ]);

    const result = await loadHouseholdSafeToSpend("h1", TODAY, START_DAY);

    // Spent once (-12,500), not again as a bill still due.
    expect(result.amount).toBe(-12500);
  });

  it("still counts that rent as due under calendar months", async () => {
    mocks.templates.mockResolvedValue([
      {
        id: "rent",
        name: "Rent",
        categoryId: "rent",
        type: "EXPENSE",
        amount: 12500,
        frequency: "MONTHLY",
        active: true,
        createdAt: new Date(2026, 0, 1),
      },
    ]);
    mocks.transactions.mockResolvedValue([
      { ...tx("EXPENSE", 12500, new Date(2026, 8, 28), "rent"), recurringTemplateId: "rent" },
    ]);

    const result = await loadHouseholdSafeToSpend("h1", TODAY);

    expect(result.amount).toBe(-12500);
  });
});
