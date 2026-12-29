import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_MEMBER, E2E_MEMBER_SV, E2E_USER, E2E_USER_SV, STORAGE_STATE } from "./seed";

// MCP-6: the household and personal budget tools over HTTP, the way an MCP
// client calls them (JSON-RPC POSTs with a bearer token), against the real
// Server Actions and database. Tokens are made straight in the database:
// e2e/mcp.spec.ts covers making one in the UI.

test.use({ storageState: STORAGE_STATE });

const madeTokens: string[] = [];
test.afterEach(async () => {
  if (madeTokens.length === 0) return;
  await withDb((db) =>
    db.query(`DELETE FROM "AgentToken" WHERE "userId" = ANY($1) AND name = ANY($2)`, [
      [E2E_USER.id, E2E_USER_SV.id],
      madeTokens.splice(0),
    ]),
  );
});

/** A token for `userId` in the seeded household, as the Profile page makes one. */
async function makeToken(userId: string): Promise<string> {
  const name = unique("Assistant");
  madeTokens.push(name);
  const token = `sqr_${randomBytes(32).toString("base64url")}`;
  await withDb((db) =>
    db.query(
      `INSERT INTO "AgentToken" (id, "userId", "householdId", name, "tokenHash", prefix) VALUES ($1, $2, $3, $4, $5, $6)`,
      [uniqueId("mcp-token"), userId, E2E_HOUSEHOLD.id, name, createHash("sha256").update(token).digest("hex"), token.slice(0, 8)],
    ),
  );
  return token;
}

let rpcId = 0;
async function rawCall(request: APIRequestContext, token: string, name: string, args: object = {}) {
  const response = await request.post("/api/mcp", {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    data: { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } },
  });
  expect(response.status()).toBe(200);
  return (await response.json()).result as { isError?: boolean; content: { text: string }[] };
}

/** The parsed JSON a tool answered with; fails the test on a tool error. */
async function callTool(request: APIRequestContext, token: string, name: string, args: object = {}) {
  const result = await rawCall(request, token, name, args);
  expect(result.isError ?? false, result.content?.[0]?.text).toBe(false);
  return JSON.parse(result.content[0].text);
}

type Named = { id: string; name: string };
const byName = <T extends Named>(rows: T[], name: string) => rows.find((r) => r.name === name);

test("an assistant runs the household budget: categories, splits, recurring items, bills and repayments", async ({
  page,
}) => {
  const token = await makeToken(E2E_USER.id);
  const request = page.request;
  const categoryName = unique("Utilities");
  let categoryId = "";
  const repaymentIds: string[] = [];

  try {
    // A category, then a higher limit on it.
    const created = await callTool(request, token, "create_budget_category", {
      name: categoryName,
      type: "EXPENSE",
      monthlyLimit: 1000,
    });
    categoryId = created.id;
    expect(categoryId).toBeTruthy();
    await callTool(request, token, "update_budget_category", { categoryId, monthlyLimit: 1500 });
    const categories = (await callTool(request, token, "list_budget_categories")).categories;
    expect(categories.find((c: { id: string }) => c.id === categoryId)).toMatchObject({
      name: categoryName,
      monthlyLimit: 1500,
    });

    // A bill split between the two members, then a new description: the
    // split survives the edit.
    const date = "2031-05-14";
    const logged = await callTool(request, token, "add_transaction", {
      categoryId,
      amount: 200,
      date,
      splits: [
        { memberId: E2E_MEMBER, share: 100, paid: 200 },
        { memberId: E2E_MEMBER_SV, share: 100 },
      ],
    });
    await callTool(request, token, "update_transaction", { transactionId: logged.id, description: "Electricity" });
    const listed = await callTool(request, token, "list_transactions", { from: date, to: date, categoryId });
    expect(listed.transactions).toEqual([
      expect.objectContaining({
        id: logged.id,
        amount: 200,
        description: "Electricity",
        splits: expect.arrayContaining([
          { memberId: E2E_MEMBER, share: 100, paid: 200 },
          { memberId: E2E_MEMBER_SV, share: 100, paid: 0 },
        ]),
      }),
    ]);

    // The month's summary counts it against the category's limit.
    const summary = await callTool(request, token, "get_budget_summary", { date });
    expect(summary.period).toEqual({ start: "2031-05-01", end: "2031-05-31" });
    expect(summary.limits).toContainEqual({ categoryId, name: categoryName, monthlyLimit: 1500, spent: 200 });
    expect(summary.safeToSpend).toBeNull();

    // A repayment, listed among the balances, then undone.
    await callTool(request, token, "record_repayment", {
      fromMemberId: E2E_MEMBER_SV,
      toMemberId: E2E_MEMBER,
      amount: 77.5,
      date,
    });
    let balances = await callTool(request, token, "get_budget_balances");
    expect(balances.members.map((m: { memberId: string }) => m.memberId)).toEqual(
      expect.arrayContaining([E2E_MEMBER, E2E_MEMBER_SV]),
    );
    const repayment = balances.recentRepayments.find(
      (r: { amount: number; date: string }) => r.amount === 77.5 && r.date === date,
    );
    expect(repayment).toBeTruthy();
    repaymentIds.push(repayment.id);
    await callTool(request, token, "delete_repayment", { repaymentId: repayment.id });
    balances = await callTool(request, token, "get_budget_balances");
    expect(balances.recentRepayments.map((r: { id: string }) => r.id)).not.toContain(repayment.id);

    // A recurring item through its period: due, handled, due again, logged,
    // paused, deleted.
    const itemName = unique("Broadband");
    await callTool(request, token, "create_recurring_item", { name: itemName, categoryId, amount: 50, frequency: "MONTHLY" });
    const item = () =>
      callTool(request, token, "list_recurring_items").then((r) => byName(r.items, itemName) as Named & { status: string; active: boolean });
    const itemId = (await item()).id;
    expect((await item()).status).toBe("due");
    await callTool(request, token, "set_recurring_item_handled", { itemId, handled: true });
    expect((await item()).status).toBe("acknowledged");
    await callTool(request, token, "set_recurring_item_handled", { itemId, handled: false });
    expect((await item()).status).toBe("due");
    await callTool(request, token, "log_recurring_item", { itemId });
    expect((await item()).status).toBe("posted");
    // The period is logged already, so a second one is refused.
    expect((await rawCall(request, token, "log_recurring_item", { itemId })).isError).toBe(true);
    await callTool(request, token, "update_recurring_item", { itemId, active: false, amount: 55 });
    expect(await item()).toMatchObject({ active: false, status: null, amount: 55 });
    await callTool(request, token, "delete_recurring_item", { itemId });
    expect(await item()).toBeUndefined();

    // A planned bill, paid through add_transaction, renamed, deleted.
    const billName = unique("Chimney sweep");
    await callTool(request, token, "create_planned_bill", { name: billName, amount: 300, categoryId, dueDate: "2031-06-10" });
    const bill = () =>
      callTool(request, token, "list_planned_bills").then((r) => byName(r.bills, billName) as Named & { status: string });
    const billId = (await bill()).id;
    expect((await bill()).status).toBe("upcoming");
    await callTool(request, token, "add_transaction", { categoryId, amount: 300, plannedExpenseId: billId });
    expect((await bill()).status).toBe("paid");
    const renamed = unique("Chimney");
    await callTool(request, token, "update_planned_bill", { billId, name: renamed });
    expect(byName((await callTool(request, token, "list_planned_bills")).bills, renamed)).toBeTruthy();
    await callTool(request, token, "delete_planned_bill", { billId });
    expect(byName((await callTool(request, token, "list_planned_bills")).bills, renamed)).toBeUndefined();

    // A category with transactions can't be deleted; the refusal is a tool error.
    const refused = await rawCall(request, token, "delete_budget_category", { categoryId });
    expect(refused.isError).toBe(true);
    await callTool(request, token, "delete_transaction", { transactionId: logged.id });
    expect((await callTool(request, token, "list_transactions", { from: date, to: date, categoryId })).transactions).toEqual([]);
  } finally {
    await withDb(async (db) => {
      const h = E2E_HOUSEHOLD.id;
      await db.query(`DELETE FROM "MemberSettlement" WHERE id = ANY($1) AND "householdId" = $2`, [repaymentIds, h]);
      if (!categoryId) return;
      await db.query(`DELETE FROM "Transaction" WHERE "categoryId" = $1 AND "householdId" = $2`, [categoryId, h]);
      await db.query(`DELETE FROM "RecurringTemplate" WHERE "categoryId" = $1 AND "householdId" = $2`, [categoryId, h]);
      await db.query(`DELETE FROM "PlannedExpense" WHERE "categoryId" = $1 AND "householdId" = $2`, [categoryId, h]);
      await db.query(`DELETE FROM "BudgetCategory" WHERE id = $1 AND "householdId" = $2`, [categoryId, h]);
    });
  }
});

test("an assistant that sends an expense twice logs it once, unless a second one is meant", async ({ page }) => {
  const token = await makeToken(E2E_USER.id);
  const request = page.request;
  let categoryId = "";

  try {
    categoryId = (await callTool(request, token, "create_budget_category", { name: unique("Transit"), type: "EXPENSE" })).id;
    const date = "2031-05-15";
    const ticket = {
      categoryId,
      amount: 42.5,
      date,
      description: "Bus ticket",
      splits: [
        { memberId: E2E_MEMBER, share: 21.25, paid: 42.5 },
        { memberId: E2E_MEMBER_SV, share: 21.25 },
      ],
    };
    const ids = async () =>
      (await callTool(request, token, "list_transactions", { from: date, to: date, categoryId })).transactions
        .map((tx: { id: string }) => tx.id)
        .sort();

    const first = await callTool(request, token, "add_transaction", ticket);
    const repeat = await callTool(request, token, "add_transaction", ticket);
    expect(repeat).toEqual({ ok: true, duplicate: true, id: first.id });
    expect(await ids()).toEqual([first.id]);

    const second = await callTool(request, token, "add_transaction", { ...ticket, allowDuplicate: true });
    expect(second.id).not.toBe(first.id);
    expect(await ids()).toEqual([first.id, second.id].sort());
  } finally {
    if (categoryId) {
      await withDb(async (db) => {
        const h = E2E_HOUSEHOLD.id;
        await db.query(`DELETE FROM "Transaction" WHERE "categoryId" = $1 AND "householdId" = $2`, [categoryId, h]);
        await db.query(`DELETE FROM "BudgetCategory" WHERE id = $1 AND "householdId" = $2`, [categoryId, h]);
      });
    }
  }
});

test("an assistant logs a refund in both budgets, once per refund (GAP-111)", async ({ page }) => {
  const token = await makeToken(E2E_USER.id);
  const request = page.request;
  let categoryId = "";
  let incomeCategoryId = "";
  let personalCategoryId = "";

  try {
    categoryId = (await callTool(request, token, "create_budget_category", { name: unique("Furniture"), type: "EXPENSE" })).id;
    incomeCategoryId = (await callTool(request, token, "create_budget_category", { name: unique("Pay"), type: "INCOME" })).id;
    personalCategoryId = (
      await callTool(request, token, "create_personal_budget_category", { name: unique("Clothes"), type: "EXPENSE" })
    ).id;
    const date = "2031-05-18";
    const split = [
      { memberId: E2E_MEMBER, share: 100, paid: 200 },
      { memberId: E2E_MEMBER_SV, share: 100 },
    ];
    for (const { add, list, purchase, splits } of [
      {
        add: "add_transaction",
        list: "list_transactions",
        purchase: { categoryId, amount: 200, date, description: "IKEA", splits: split },
        splits: [
          { memberId: E2E_MEMBER, share: -100, paid: -200 },
          { memberId: E2E_MEMBER_SV, share: -100, paid: 0 },
        ],
      },
      {
        add: "add_personal_transaction",
        list: "list_personal_transactions",
        purchase: { categoryId: personalCategoryId, amount: 200, date, description: "IKEA" },
        splits: null,
      },
    ]) {
      // An equal purchase just before isn't what the refund repeats.
      const bought = await callTool(request, token, add, purchase);
      const refunded = await callTool(request, token, add, { ...purchase, refund: true });
      expect(refunded.duplicate).toBeUndefined();
      expect(refunded.id).not.toBe(bought.id);
      expect(await callTool(request, token, add, { ...purchase, refund: true })).toEqual({
        ok: true,
        duplicate: true,
        id: refunded.id,
      });

      const listed = await callTool(request, token, list, { from: date, to: date, categoryId: purchase.categoryId });
      expect(listed).toMatchObject({ total: 2, totalsByType: { INCOME: 0, EXPENSE: 0, SAVINGS: 0 } });
      const refund = listed.transactions.find((tx: { id: string }) => tx.id === refunded.id);
      expect(refund).toMatchObject({ type: "EXPENSE", amount: -200, description: "IKEA" });
      if (splits) {
        expect(refund.splits).toHaveLength(splits.length);
        expect(refund.splits).toEqual(expect.arrayContaining(splits));
      }
    }

    // The same money received by the other member is a refund of its own.
    const otherWay = await callTool(request, token, "add_transaction", {
      categoryId,
      amount: 200,
      date,
      description: "IKEA",
      refund: true,
      splits: [
        { memberId: E2E_MEMBER, share: 100 },
        { memberId: E2E_MEMBER_SV, share: 100, paid: 200 },
      ],
    });
    expect(otherWay.duplicate).toBeUndefined();

    // Income can't be refunded: the action's refusal comes back.
    const refused = await rawCall(request, token, "add_transaction", { categoryId: incomeCategoryId, amount: 200, date, refund: true });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe("Only an expense category can take a refund");
  } finally {
    await withDb(async (db) => {
      const h = E2E_HOUSEHOLD.id;
      const u = E2E_USER.id;
      const shared = [categoryId, incomeCategoryId];
      await db.query(`DELETE FROM "Transaction" WHERE "categoryId" = ANY($1) AND "householdId" = $2`, [shared, h]);
      await db.query(`DELETE FROM "BudgetCategory" WHERE id = ANY($1) AND "householdId" = $2`, [shared, h]);
      await db.query(`DELETE FROM "PersonalTransaction" WHERE "categoryId" = $1 AND "userId" = $2`, [personalCategoryId, u]);
      await db.query(`DELETE FROM "PersonalBudgetCategory" WHERE id = $1 AND "userId" = $2`, [personalCategoryId, u]);
    });
  }
});

test("an assistant searches transactions and gets the sum of every match (GAP-105)", async ({ page }) => {
  const token = await makeToken(E2E_USER.id);
  const request = page.request;
  let categoryId = "";
  let personalCategoryId = "";

  try {
    categoryId = (await callTool(request, token, "create_budget_category", { name: unique("Home"), type: "EXPENSE" })).id;
    personalCategoryId = (
      await callTool(request, token, "create_personal_budget_category", { name: unique("Mine"), type: "EXPENSE" })
    ).id;
    const word = unique("Möbler");
    const range = { from: "2031-05-01", to: "2031-05-31" };
    for (const [add, list, category] of [
      ["add_transaction", "list_transactions", categoryId],
      ["add_personal_transaction", "list_personal_transactions", personalCategoryId],
    ]) {
      const first = await callTool(request, token, add, { categoryId: category, amount: 340.5, date: "2031-05-16", description: `${word} lamp` });
      const second = await callTool(request, token, add, { categoryId: category, amount: 99.25, date: "2031-05-17", description: word });
      await callTool(request, token, add, { categoryId: category, amount: 10, date: "2031-05-17", description: "Hooks" });

      // No accent and no category: the word alone finds its two rows.
      const found = await callTool(request, token, list, { ...range, search: word.replace("ö", "o").toLowerCase() });
      expect(found.transactions.map((tx: { id: string }) => tx.id)).toEqual([second.id, first.id]);
      expect(found).toMatchObject({
        total: 2,
        totalsByType: { INCOME: 0, EXPENSE: 439.75, SAVINGS: 0 },
        truncated: false,
      });
    }
  } finally {
    await withDb(async (db) => {
      const h = E2E_HOUSEHOLD.id;
      const u = E2E_USER.id;
      await db.query(`DELETE FROM "Transaction" WHERE "categoryId" = $1 AND "householdId" = $2`, [categoryId, h]);
      await db.query(`DELETE FROM "BudgetCategory" WHERE id = $1 AND "householdId" = $2`, [categoryId, h]);
      await db.query(`DELETE FROM "PersonalTransaction" WHERE "categoryId" = $1 AND "userId" = $2`, [personalCategoryId, u]);
      await db.query(`DELETE FROM "PersonalBudgetCategory" WHERE id = $1 AND "userId" = $2`, [personalCategoryId, u]);
    });
  }
});

test("an assistant runs the user's personal budget, which another member's assistant can't see", async ({ page }) => {
  const token = await makeToken(E2E_USER.id);
  const otherToken = await makeToken(E2E_USER_SV.id);
  const request = page.request;
  const categoryName = unique("Hobbies");
  let categoryId = "";

  try {
    const created = await callTool(request, token, "create_personal_budget_category", {
      name: categoryName,
      type: "EXPENSE",
    });
    categoryId = created.id;
    expect(categoryId).toBeTruthy();
    await callTool(request, token, "update_personal_budget_category", { categoryId, monthlyLimit: 800 });
    expect(
      (await callTool(request, token, "list_personal_budget_categories")).categories.find(
        (c: { id: string }) => c.id === categoryId,
      ),
    ).toMatchObject({ name: categoryName, monthlyLimit: 800 });

    // A transaction today, edited, read back and counted in the month.
    const logged = await callTool(request, token, "add_personal_transaction", { categoryId, amount: 120, description: "Paint" });
    await callTool(request, token, "update_personal_transaction", { transactionId: logged.id, amount: 150 });
    const mine = await callTool(request, token, "list_personal_transactions", { categoryId });
    expect(mine.transactions).toEqual([expect.objectContaining({ id: logged.id, amount: 150, description: "Paint" })]);
    const summary = await callTool(request, token, "get_personal_budget_summary");
    expect(summary.expensesByCategory).toContainEqual(expect.objectContaining({ id: categoryId, total: 150 }));
    expect(typeof summary.safeToSpend.amount).toBe("number");

    // Another member of the same household, through their own assistant,
    // sees none of it and can't touch it.
    const theirs = await callTool(request, otherToken, "list_personal_transactions", { categoryId });
    expect(theirs.transactions).toEqual([]);
    expect(
      (await callTool(request, otherToken, "list_personal_budget_categories")).categories.map((c: { id: string }) => c.id),
    ).not.toContain(categoryId);
    expect(
      (await rawCall(request, otherToken, "update_personal_transaction", { transactionId: logged.id, amount: 1 })).isError,
    ).toBe(true);
    await callTool(request, otherToken, "delete_personal_transaction", { transactionId: logged.id });
    expect((await callTool(request, token, "list_personal_transactions", { categoryId })).transactions).toHaveLength(1);

    // A recurring item: handled, logged, paused, deleted.
    const itemName = unique("Climbing gym");
    await callTool(request, token, "create_personal_recurring_item", { name: itemName, categoryId, amount: 400, frequency: "MONTHLY" });
    const item = () =>
      callTool(request, token, "list_personal_recurring_items").then(
        (r) => byName(r.items, itemName) as Named & { status: string; active: boolean },
      );
    const itemId = (await item()).id;
    expect((await item()).status).toBe("due");
    await callTool(request, token, "set_personal_recurring_item_handled", { itemId, handled: true });
    expect((await item()).status).toBe("acknowledged");
    await callTool(request, token, "set_personal_recurring_item_handled", { itemId, handled: false });
    await callTool(request, token, "log_personal_recurring_item", { itemId });
    expect((await item()).status).toBe("posted");
    await callTool(request, token, "update_personal_recurring_item", { itemId, active: false });
    expect(await item()).toMatchObject({ active: false, status: null });
    await callTool(request, token, "delete_personal_recurring_item", { itemId });
    expect(await item()).toBeUndefined();

    // A planned bill, moved and deleted.
    const billName = unique("Guitar service");
    await callTool(request, token, "create_personal_planned_bill", { name: billName, amount: 600, categoryId, dueDate: "2031-06-10" });
    const bill = () =>
      callTool(request, token, "list_personal_planned_bills").then(
        (r) => byName(r.bills, billName) as Named & { status: string; dueDate: string },
      );
    const billId = (await bill()).id;
    expect((await bill()).status).toBe("upcoming");
    await callTool(request, token, "update_personal_planned_bill", { billId, dueDate: "2031-07-01" });
    expect((await bill()).dueDate).toBe("2031-07-01");
    await callTool(request, token, "delete_personal_planned_bill", { billId });
    expect(await bill()).toBeUndefined();

    // Its transactions gone, the category can be deleted.
    expect((await rawCall(request, token, "delete_personal_budget_category", { categoryId })).isError).toBe(true);
    for (const tx of (await callTool(request, token, "list_personal_transactions", { categoryId })).transactions) {
      await callTool(request, token, "delete_personal_transaction", { transactionId: tx.id });
    }
    await callTool(request, token, "delete_personal_budget_category", { categoryId });
    expect(
      (await callTool(request, token, "list_personal_budget_categories")).categories.map((c: { id: string }) => c.id),
    ).not.toContain(categoryId);
  } finally {
    if (categoryId) {
      await withDb(async (db) => {
        const u = E2E_USER.id;
        await db.query(`DELETE FROM "PersonalTransaction" WHERE "categoryId" = $1 AND "userId" = $2`, [categoryId, u]);
        await db.query(`DELETE FROM "PersonalRecurringTemplate" WHERE "categoryId" = $1 AND "userId" = $2`, [categoryId, u]);
        await db.query(`DELETE FROM "PersonalPlannedExpense" WHERE "categoryId" = $1 AND "userId" = $2`, [categoryId, u]);
        await db.query(`DELETE FROM "PersonalBudgetCategory" WHERE id = $1 AND "userId" = $2`, [categoryId, u]);
      });
    }
  }
});

test("an assistant finds the cheapest store for an item", async ({ page }) => {
  const token = await makeToken(E2E_USER.id);
  const request = page.request;
  const itemId = uniqueId("e2e-gap107");
  const otherHousehold = uniqueId("e2e-gap107-home");
  const otherItem = uniqueId("e2e-gap107-other");
  const name = unique("Oat milk");
  const [dear, cheap] = [unique("Corner shop"), unique("Market")];

  try {
    await withDb(async (db) => {
      await db.query(`INSERT INTO "Household" (id, name) VALUES ($1, 'Next door')`, [otherHousehold]);
      for (const [id, household] of [[itemId, E2E_HOUSEHOLD.id], [otherItem, otherHousehold]]) {
        await db.query(
          `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
           VALUES ($1, $2, $3, 'Dairy', 0, 'pcs', now())`,
          [id, household, name],
        );
        // The dearer line, two for 30, is the cheaper one per piece.
        for (const [i, [store, price, quantity]] of ([[dear, 20, 1], [cheap, 30, 2]] as const).entries()) {
          await db.query(
            `INSERT INTO "PriceHistory" (id, "inventoryItemId", price, quantity, unit, store, date)
             VALUES ($1, $2, $3, $4, 'pcs', $5, now() - make_interval(days => $6))`,
            [`${id}-${i}`, id, price, quantity, store, 2 - i],
          );
        }
      }
    });

    const insights = await callTool(request, token, "get_price_insights", { itemId });
    const date = expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/);
    expect(insights.storePrices).toEqual({
      total: 1,
      truncated: false,
      items: [
        {
          itemId,
          name,
          unit: "pcs",
          stores: [
            { store: cheap, price: 15, date },
            { store: dear, price: 20, date },
          ],
        },
      ],
    });

    // Another household's item is refused, with none of its prices.
    const refused = await rawCall(request, token, "get_price_insights", { itemId: otherItem });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).not.toContain(cheap);
  } finally {
    await withDb(async (db) => {
      // PriceHistory goes with its item, the other item with its household.
      await db.query(`DELETE FROM "InventoryItem" WHERE id = $1 AND "householdId" = $2`, [itemId, E2E_HOUSEHOLD.id]);
      await db.query(`DELETE FROM "Household" WHERE id = $1`, [otherHousehold]);
    });
  }
});
