// MCP-3: the shopping-list tools' own logic (src/lib/mcp/tools/shopping.ts):
// the state-setters around toggling actions, the look-ups they do before
// calling an action, and how arguments map onto the actions' signatures.
// The Server Actions themselves are mocked; they have their own tests.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ZodType } from "zod";

const mocks = vi.hoisted(() => ({
  requireHousehold: vi.fn(),
  listFindFirst: vi.fn(),
  itemFindMany: vi.fn(),
  itemFindFirst: vi.fn(),
  createInventoryItemFromShoppingListItemAction: vi.fn(),
  shareLinkFindMany: vi.fn(),
  templateFindFirst: vi.fn(),
  householdFindUnique: vi.fn(),
  listFindMany: vi.fn(),
  listCount: vi.fn(),
  priceHistoryCount: vi.fn(),
  registerReceiptAction: vi.fn(),
  transactionFindFirst: vi.fn(),
  addRepurchaseSuggestionAction: vi.fn(),
  completeShoppingListAction: vi.fn(),
  uncompleteShoppingListAction: vi.fn(),
  archiveShoppingListAction: vi.fn(),
  unarchiveShoppingListAction: vi.fn(),
  deleteShoppingListAction: vi.fn(),
  createShoppingListAction: vi.fn(),
  putAwayItemsAction: vi.fn(),
  togglePurchasedAction: vi.fn(),
  revokeShareLinkAction: vi.fn(),
  applyReceiptScanAction: vi.fn(),
  saveAsTemplateAction: vi.fn(),
  generateFromLowStockAction: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("@/lib/session", () => ({ requireHousehold: mocks.requireHousehold }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    shoppingList: { findFirst: mocks.listFindFirst, findMany: mocks.listFindMany, count: mocks.listCount },
    priceHistory: { count: mocks.priceHistoryCount },
    shoppingListItem: { findMany: mocks.itemFindMany, findFirst: mocks.itemFindFirst },
    shoppingListShareLink: { findMany: mocks.shareLinkFindMany },
    shoppingListTemplate: { findFirst: mocks.templateFindFirst, findMany: vi.fn() },
    household: { findUnique: mocks.householdFindUnique },
    transaction: { findFirst: mocks.transactionFindFirst },
  },
}));
vi.mock("@/app/dashboard/shopping-list/list-actions", () => ({
  announceGoingShoppingAction: vi.fn(),
  archiveShoppingListAction: mocks.archiveShoppingListAction,
  completeShoppingListAction: mocks.completeShoppingListAction,
  createShoppingListAction: mocks.createShoppingListAction,
  deleteShoppingListAction: mocks.deleteShoppingListAction,
  generateFromLowStockAction: mocks.generateFromLowStockAction,
  renameShoppingListAction: vi.fn(),
  unarchiveShoppingListAction: mocks.unarchiveShoppingListAction,
  uncompleteShoppingListAction: mocks.uncompleteShoppingListAction,
}));
vi.mock("@/app/dashboard/shopping-list/purchase-actions", () => ({
  putAwayItemsAction: mocks.putAwayItemsAction,
  togglePurchasedAction: mocks.togglePurchasedAction,
}));
vi.mock("@/app/dashboard/shopping-list/item-actions", () => ({
  createInventoryItemFromShoppingListItemAction: mocks.createInventoryItemFromShoppingListItemAction,
  deleteShoppingListItemAction: vi.fn(),
  linkShoppingListItemAction: vi.fn(),
  moveShoppingListItemAction: vi.fn(),
  setShoppingListItemCategoryAction: vi.fn(),
  unlinkShoppingListItemAction: vi.fn(),
  updateShoppingListItemAction: vi.fn(),
  updateShoppingListItemPriceAction: vi.fn(),
}));
vi.mock("@/app/dashboard/shopping-list/template-actions", () => ({
  deleteShoppingListTemplateAction: vi.fn(),
  saveAsTemplateAction: mocks.saveAsTemplateAction,
}));
vi.mock("@/app/dashboard/shopping-list/repurchase-actions", () => ({
  addRepurchaseSuggestionAction: mocks.addRepurchaseSuggestionAction,
  dismissRepurchaseSuggestionAction: vi.fn(),
}));
vi.mock("@/app/dashboard/shopping-list/share-actions", () => ({
  createShareLinkAction: vi.fn(),
  revokeShareLinkAction: mocks.revokeShareLinkAction,
}));
vi.mock("@/app/dashboard/shopping-list/receipt-actions", () => ({
  applyReceiptScanAction: mocks.applyReceiptScanAction,
  registerReceiptAction: mocks.registerReceiptAction,
}));
vi.mock("@/app/dashboard/shopping-list/smart-add-actions", () => ({ smartAddShoppingListItemsAction: vi.fn() }));
vi.mock("@/lib/inventory/repurchase-suggestions", () => ({ loadRepurchaseSuggestions: vi.fn() }));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: vi.fn(async () => "UTC") }));

const { registerShoppingTools } = await import("@/lib/mcp/tools/shopping");

type Handler = (args: Record<string, unknown>) => Promise<CallToolResult>;
const handlers = new Map<string, Handler>();
const inputSchemas = new Map<string, Record<string, ZodType>>();
registerShoppingTools({
  registerTool: (name: string, config: { inputSchema?: Record<string, ZodType> }, handler: Handler) => {
    handlers.set(name, handler);
    inputSchemas.set(name, config.inputSchema ?? {});
  },
} as never);

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await handlers.get(name)!(args);
  const text = (result.content[0] as { text: string }).text;
  return { isError: result.isError ?? false, text, data: result.isError ? null : JSON.parse(text) };
}

function redirectError(path: string) {
  return Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${path};307;` });
}

beforeEach(() => {
  mocks.requireHousehold.mockResolvedValue({ household: { id: "h1" }, userId: "u1" });
});
afterEach(() => vi.clearAllMocks());

describe("complete_shopping_list", () => {
  it("completes an active list and hands back what reopening needs", async () => {
    mocks.listFindFirst.mockResolvedValue({ id: "l1", name: "Weekly", status: "ACTIVE" });
    mocks.completeShoppingListAction.mockResolvedValue({
      transactionId: "tx1",
      carriedOver: { itemIds: ["i1"], listId: "l2", listName: "Next shop" },
      expenseLoggedMessage: "Logged 120 kr",
    });
    const { data } = await call("complete_shopping_list", { listId: "l1", amount: null, carryOverUnbought: true });
    expect(mocks.listFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "l1", householdId: "h1" } }));
    expect(mocks.completeShoppingListAction).toHaveBeenCalledWith("l1", null, true);
    expect(data).toMatchObject({ transactionId: "tx1", carriedOver: { itemIds: ["i1"] }, expenseLogged: "Logged 120 kr" });
  });

  it("doesn't complete a finished list twice, and refuses an archived one", async () => {
    mocks.listFindFirst.mockResolvedValueOnce({ id: "l1", name: "Weekly", status: "COMPLETED" });
    expect((await call("complete_shopping_list", { listId: "l1" })).data).toEqual({ ok: true, alreadyCompleted: true });
    mocks.listFindFirst.mockResolvedValueOnce({ id: "l1", name: "Weekly", status: "ARCHIVED" });
    expect((await call("complete_shopping_list", { listId: "l1" })).isError).toBe(true);
    expect(mocks.completeShoppingListAction).not.toHaveBeenCalled();
  });

  it("says so when someone else completed the list in between", async () => {
    mocks.listFindFirst.mockResolvedValue({ id: "l1", name: "Weekly", status: "ACTIVE" });
    mocks.completeShoppingListAction.mockResolvedValue({ alreadyCompleted: true });
    expect((await call("complete_shopping_list", { listId: "l1" })).data).toEqual({ ok: true, alreadyCompleted: true });
  });

  it("answers a list from another household (or none) with an error", async () => {
    mocks.listFindFirst.mockResolvedValue(null);
    expect((await call("complete_shopping_list", { listId: "other" })).isError).toBe(true);
    expect(mocks.completeShoppingListAction).not.toHaveBeenCalled();
  });
});

describe("reopen_shopping_list", () => {
  const completedAt = new Date("2026-12-09T18:00:00Z");
  const completed = { id: "l1", name: "Weekly", status: "COMPLETED", completedAt };
  // What completeShoppingListAction wrote for "Weekly", in either language.
  const expense = { categoryId: "groceries", createdAt: new Date(completedAt.getTime() + 40), description: 'From "Weekly"' };

  beforeEach(() => {
    mocks.listFindFirst.mockResolvedValue(completed);
    mocks.householdFindUnique.mockResolvedValue({ shoppingExpenseCategoryId: "groceries" });
    mocks.listCount.mockResolvedValue(0);
    mocks.uncompleteShoppingListAction.mockResolvedValue({});
  });

  it("passes the completion's own expense and carried rows to undo", async () => {
    mocks.transactionFindFirst.mockResolvedValue(expense);
    mocks.itemFindMany.mockResolvedValue([{ id: "i1" }]);
    await call("reopen_shopping_list", { listId: "l1", transactionId: "tx1", carriedItemIds: ["i1"] });
    expect(mocks.transactionFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "tx1", householdId: "h1", type: "EXPENSE" } }),
    );
    expect(mocks.itemFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["i1"] }, shoppingList: { householdId: "h1", status: "ACTIVE", isDefault: true } },
      }),
    );
    expect(mocks.uncompleteShoppingListAction).toHaveBeenCalledWith("l1", "tx1", ["i1"]);
  });

  it("accepts the Swedish wording of the same expense", async () => {
    mocks.transactionFindFirst.mockResolvedValue({ ...expense, description: 'Från "Weekly"' });
    expect((await call("reopen_shopping_list", { listId: "l1", transactionId: "tx1" })).isError).toBe(false);
    expect(mocks.uncompleteShoppingListAction).toHaveBeenCalledWith("l1", "tx1", undefined);
  });

  it.each([
    ["another household's, or no such transaction", null],
    ["in another category", { ...expense, categoryId: "rent" }],
    ["logged at another time", { ...expense, createdAt: new Date("2026-11-01T12:00:00Z") }],
    ["another list's, completed in the same minute", { ...expense, description: 'From "Party"' }],
    ["without a description", { ...expense, description: null }],
  ])("refuses a transactionId %s, changing nothing", async (_label, transaction) => {
    mocks.transactionFindFirst.mockResolvedValue(transaction);
    const { isError, text } = await call("reopen_shopping_list", { listId: "l1", transactionId: "tx-other" });
    expect(isError).toBe(true);
    expect(text).toMatch(/isn't the shopping expense/);
    expect(mocks.uncompleteShoppingListAction).not.toHaveBeenCalled();
  });

  it("refuses when another same-named list was completed in the same window", async () => {
    // Lists A and B, both "Weekly", completed within the minute: the
    // expense can't be told apart, so neither reopen may delete it.
    mocks.transactionFindFirst.mockResolvedValue(expense);
    mocks.listCount.mockResolvedValue(1);
    const { isError, text } = await call("reopen_shopping_list", { listId: "l1", transactionId: "tx-b" });
    expect(isError).toBe(true);
    expect(text).toMatch(/same name/);
    expect(mocks.listCount).toHaveBeenCalledWith({
      where: {
        householdId: "h1",
        id: { not: "l1" },
        name: "Weekly",
        completedAt: { gte: new Date(expense.createdAt.getTime() - 60_000), lte: new Date(expense.createdAt.getTime() + 60_000) },
      },
    });
    expect(mocks.uncompleteShoppingListAction).not.toHaveBeenCalled();
  });

  it("refuses carried ids that aren't rows on the default list, naming them", async () => {
    mocks.itemFindMany.mockResolvedValue([{ id: "i1" }]);
    const { isError, text } = await call("reopen_shopping_list", { listId: "l1", carriedItemIds: ["i1", "elsewhere"] });
    expect(isError).toBe(true);
    expect(text).toContain("elsewhere");
    expect(text).not.toContain("i1,");
    expect(mocks.uncompleteShoppingListAction).not.toHaveBeenCalled();
  });

  it("reopens without an expense id or carried rows without looking either up", async () => {
    await call("reopen_shopping_list", { listId: "l1" });
    expect(mocks.transactionFindFirst).not.toHaveBeenCalled();
    expect(mocks.itemFindMany).not.toHaveBeenCalled();
    expect(mocks.uncompleteShoppingListAction).toHaveBeenCalledWith("l1", undefined, undefined);
  });
});

describe("register_receipt", () => {
  const items = [
    { name: "Milk", quantity: 2, price: 30 },
    { name: "Bread", quantity: 1, price: 25.5 },
  ];

  beforeEach(() => {
    mocks.registerReceiptAction.mockResolvedValue({ listId: "new", itemsAdded: 2, totalAmount: 55.5 });
    mocks.priceHistoryCount.mockResolvedValue(1);
  });

  it("returns the earlier list instead of registering the same receipt twice", async () => {
    mocks.listFindMany.mockResolvedValue([
      {
        id: "earlier",
        items: [
          { name: "bread", quantity: 1, estimatedPrice: 25.5, purchased: true, inventoryItemId: null },
          { name: "Milk", quantity: 2, estimatedPrice: 30, purchased: true, inventoryItemId: "inv-milk" },
        ],
      },
    ]);
    const { data } = await call("register_receipt", { items, store: "ICA" });
    expect(data).toEqual({ ok: true, duplicate: true, listId: "earlier" });
    expect(mocks.registerReceiptAction).not.toHaveBeenCalled();
    expect(mocks.listFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ householdId: "h1", status: "COMPLETED", completedAt: { gte: expect.any(Date) } }),
      }),
    );
    expect(mocks.priceHistoryCount).toHaveBeenCalledWith({
      where: expect.objectContaining({ inventoryItemId: { in: ["inv-milk"] }, inventoryItem: { householdId: "h1" }, store: "ICA" }),
    });
  });

  it.each([
    ["a different total", [{ name: "Milk", quantity: 2, estimatedPrice: 31, purchased: true, inventoryItemId: null }, { name: "Bread", quantity: 1, estimatedPrice: 25.5, purchased: true, inventoryItemId: null }]],
    ["different lines", [{ name: "Milk", quantity: 1, estimatedPrice: 30, purchased: true, inventoryItemId: null }, { name: "Bread", quantity: 1, estimatedPrice: 25.5, purchased: true, inventoryItemId: null }]],
  ])("registers a recent list with %s as a new receipt", async (_label, rows) => {
    mocks.listFindMany.mockResolvedValue([{ id: "earlier", items: rows }]);
    const { data } = await call("register_receipt", { items });
    expect(data).toMatchObject({ duplicate: false, listId: "new" });
    expect(mocks.registerReceiptAction).toHaveBeenCalledWith(undefined, "SEK", items, undefined);
  });

  it("registers it when the earlier one was from another store", async () => {
    mocks.listFindMany.mockResolvedValue([
      {
        id: "earlier",
        items: [
          { name: "Milk", quantity: 2, estimatedPrice: 30, purchased: true, inventoryItemId: "inv-milk" },
          { name: "Bread", quantity: 1, estimatedPrice: 25.5, purchased: true, inventoryItemId: null },
        ],
      },
    ]);
    mocks.priceHistoryCount.mockResolvedValue(0);
    expect((await call("register_receipt", { items, store: "Coop" })).data.duplicate).toBe(false);
    expect(mocks.registerReceiptAction).toHaveBeenCalled();
  });
});

describe("a named list that isn't active", () => {
  it.each([
    ["add_shopping_list_items", { items: [{ name: "Milk" }] }],
    ["add_low_stock_to_shopping_list", {}],
    ["add_repurchase_suggestion", { inventoryItemId: "inv1" }],
  ])("%s says so instead of 'no such list'", async (tool, args) => {
    mocks.listFindFirst.mockResolvedValue({ id: "l1", name: "Weekly", status: "COMPLETED", completedAt: null });
    const { isError, text } = await call(tool, { listId: "l1", ...args });
    expect(isError).toBe(true);
    expect(text).toMatch(/isn't active/);
    expect(mocks.listFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "l1", householdId: "h1" } }));
    expect(mocks.generateFromLowStockAction).not.toHaveBeenCalled();
    expect(mocks.addRepurchaseSuggestionAction).not.toHaveBeenCalled();
  });

  it("a list from another household (or none) is still 'no such list'", async () => {
    mocks.listFindFirst.mockResolvedValue(null);
    const { text } = await call("add_repurchase_suggestion", { listId: "other", inventoryItemId: "inv1" });
    expect(text).toMatch(/No such shopping list/);
  });
});

describe("set_shopping_list_archived", () => {
  it("only calls the action when the state has to change", async () => {
    mocks.listFindFirst.mockResolvedValue({ id: "l1", name: "Weekly", status: "ARCHIVED" });
    expect((await call("set_shopping_list_archived", { listId: "l1", archived: true })).data.status).toBe("ARCHIVED");
    expect(mocks.archiveShoppingListAction).not.toHaveBeenCalled();

    mocks.unarchiveShoppingListAction.mockResolvedValue({});
    expect((await call("set_shopping_list_archived", { listId: "l1", archived: false })).data.status).toBe("ACTIVE");
    expect(mocks.unarchiveShoppingListAction).toHaveBeenCalledWith("l1");

    mocks.listFindFirst.mockResolvedValue({ id: "l1", name: "Weekly", status: "COMPLETED" });
    mocks.archiveShoppingListAction.mockResolvedValue({});
    await call("set_shopping_list_archived", { listId: "l1", archived: true });
    expect(mocks.archiveShoppingListAction).toHaveBeenCalledWith("l1");
    expect((await call("set_shopping_list_archived", { listId: "l1", archived: false })).data.status).toBe("COMPLETED");
  });
});

describe("delete_shopping_list", () => {
  it("reports success once the action has redirected", async () => {
    mocks.listFindFirst.mockResolvedValue({ id: "l1", name: "Weekly", status: "ACTIVE" });
    mocks.deleteShoppingListAction.mockRejectedValue(redirectError("/dashboard/shopping-list"));
    expect((await call("delete_shopping_list", { listId: "l1" })).data).toEqual({ ok: true, deleted: "Weekly" });
  });

  it("says so when there's no such list, instead of the action's silent no-op", async () => {
    mocks.listFindFirst.mockResolvedValue(null);
    expect((await call("delete_shopping_list", { listId: "nope" })).isError).toBe(true);
    expect(mocks.deleteShoppingListAction).not.toHaveBeenCalled();
  });
});

describe("put_away_shopping_items", () => {
  it("puts every waiting row away when no rows are given", async () => {
    mocks.itemFindMany.mockResolvedValue([{ id: "i1" }, { id: "i2" }]);
    mocks.putAwayItemsAction.mockResolvedValue({ putAway: 2 });
    const { data } = await call("put_away_shopping_items", { listId: "l1" });
    expect(mocks.itemFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shoppingListId: "l1", shoppingList: { householdId: "h1" }, purchased: true, putAwayAt: null },
      }),
    );
    expect(mocks.putAwayItemsAction).toHaveBeenCalledWith("l1", [{ itemId: "i1" }, { itemId: "i2" }]);
    expect(data).toMatchObject({ putAway: 2, notBought: 0, uncounted: [] });
  });

  it("does nothing when nothing is waiting, and passes given rows through", async () => {
    mocks.itemFindMany.mockResolvedValue([]);
    expect((await call("put_away_shopping_items", { listId: "l1" })).data.putAway).toBe(0);
    expect(mocks.putAwayItemsAction).not.toHaveBeenCalled();

    const items = [{ itemId: "i1", quantity: 2, link: { kind: "new" } }];
    mocks.putAwayItemsAction.mockResolvedValue({ error: "Item not found" });
    expect(await call("put_away_shopping_items", { listId: "l1", items })).toMatchObject({
      isError: true,
      text: "Item not found",
    });
    expect(mocks.putAwayItemsAction).toHaveBeenCalledWith("l1", items);
  });
});

describe("set_shopping_items_purchased", () => {
  // The household's rows as the database holds them; the toggle flips the
  // stored state, as the real action does.
  let rows: Map<string, boolean>;

  beforeEach(() => {
    rows = new Map();
    mocks.itemFindMany.mockImplementation(async ({ where }) =>
      where.id.in.filter((id: string) => rows.has(id)).map((id: string) => ({ id })),
    );
    mocks.itemFindFirst.mockImplementation(async ({ where }) =>
      rows.has(where.id) ? { purchased: rows.get(where.id) } : null,
    );
    mocks.togglePurchasedAction.mockImplementation(async (id: string) => {
      rows.set(id, !rows.get(id));
      return {};
    });
  });
  afterEach(() => {
    mocks.itemFindMany.mockReset();
    mocks.itemFindFirst.mockReset();
    mocks.togglePurchasedAction.mockReset();
  });

  it("reports an unknown or other household's id as failed while the rest go through", async () => {
    rows.set("i1", false).set("i2", false);
    const { isError, data } = await call("set_shopping_items_purchased", { itemIds: ["i1", "other", "i2"], purchased: true });
    expect(isError).toBe(false);
    expect(data).toEqual({
      ok: false,
      purchased: true,
      results: [
        { itemId: "i1", status: "changed" },
        { itemId: "other", status: "failed", message: "No such shopping-list item." },
        { itemId: "i2", status: "changed" },
      ],
      autoAdded: [],
    });
    expect(mocks.togglePurchasedAction.mock.calls).toEqual([["i1"], ["i2"]]);
    // Both look-ups are what keeps another household's row out.
    expect(mocks.itemFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["i1", "other", "i2"] }, shoppingList: { householdId: "h1" } } }),
    );
    expect(mocks.itemFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "i1", shoppingList: { householdId: "h1" } } }),
    );
  });

  it.each([true, false])("leaves a row already at purchased: %s alone, and repeating changes nothing", async (purchased) => {
    rows.set("i1", purchased).set("i2", !purchased);
    const args = { itemIds: ["i1", "i2"], purchased };
    expect((await call("set_shopping_items_purchased", args)).data).toMatchObject({
      ok: true,
      results: [
        { itemId: "i1", status: "unchanged" },
        { itemId: "i2", status: "changed" },
      ],
    });
    const again = await call("set_shopping_items_purchased", args);
    expect(again.data.results.map((row: { status: string }) => row.status)).toEqual(["unchanged", "unchanged"]);
    expect(mocks.togglePurchasedAction.mock.calls).toEqual([["i2"]]);
  });

  it("doesn't untick a row another member ticks after the first query", async () => {
    rows.set("i1", false).set("i2", false);
    mocks.togglePurchasedAction.mockImplementationOnce(async (id: string) => {
      rows.set(id, true).set("i2", true);
      return {};
    });
    const { data } = await call("set_shopping_items_purchased", { itemIds: ["i1", "i2"], purchased: true });
    expect(data.results).toEqual([
      { itemId: "i1", status: "changed" },
      { itemId: "i2", status: "unchanged" },
    ]);
    expect(mocks.togglePurchasedAction.mock.calls).toEqual([["i1"]]);
    expect(rows.get("i2")).toBe(true);
  });

  it("goes on past a row that's deleted meanwhile, refused by the action or throws", async () => {
    rows.set("i1", false).set("i2", false).set("i3", false).set("i4", false);
    const added = { shoppingListItemId: "new", listId: "l1", listName: "Next", itemName: "Milk" };
    mocks.togglePurchasedAction
      .mockImplementationOnce(async () => {
        rows.delete("i2");
        return { error: "Item not found" };
      })
      .mockRejectedValueOnce(new Error("secret detail"))
      .mockResolvedValueOnce({ autoAdded: [added] });
    const { data } = await call("set_shopping_items_purchased", { itemIds: ["i1", "i2", "i3", "i4"], purchased: true });
    expect(data).toEqual({
      ok: false,
      purchased: true,
      results: [
        { itemId: "i1", status: "failed", message: "Item not found" },
        { itemId: "i2", status: "failed", message: "No such shopping-list item." },
        { itemId: "i3", status: "failed", message: "Something went wrong. Please try again." },
        { itemId: "i4", status: "changed" },
      ],
      autoAdded: [added],
    });
  });

  it("counts a repeated id once", async () => {
    rows.set("i1", false);
    const { data } = await call("set_shopping_items_purchased", { itemIds: ["i1", "i1"], purchased: true });
    expect(data.results).toEqual([{ itemId: "i1", status: "changed" }]);
    expect(mocks.togglePurchasedAction).toHaveBeenCalledTimes(1);
  });

  it("takes 1 to 100 ids", () => {
    const { itemIds } = inputSchemas.get("set_shopping_items_purchased")!;
    const ids = (count: number) => Array.from({ length: count }, (_, i) => `i${i}`);
    expect([0, 1, 100, 101].map((count) => itemIds.safeParse(ids(count)).success)).toEqual([false, true, true, false]);
  });
});

describe("create_shopping_list", () => {
  it("starts from a template the way the New list sheet does", async () => {
    mocks.createShoppingListAction.mockRejectedValue(redirectError("/dashboard/shopping-list/new1"));
    mocks.listFindFirst.mockResolvedValue({ name: "BBQ", _count: { items: 4 } });
    const { data } = await call("create_shopping_list", { templateId: "t1" });
    const form = mocks.createShoppingListAction.mock.calls[0][1] as FormData;
    expect(form.get("start")).toBe("template:t1");
    expect(form.has("items")).toBe(false);
    expect(data).toEqual({ ok: true, id: "new1", name: "BBQ", items: 4 });
  });

  it("copies a list with the chosen rows, and refuses two sources", async () => {
    mocks.createShoppingListAction.mockRejectedValue(redirectError("/dashboard/shopping-list/new2"));
    mocks.listFindFirst.mockResolvedValue({ name: "Copy", _count: { items: 1 } });
    await call("create_shopping_list", { name: "Copy", copyFromListId: "l1", copyItems: "all" });
    const form = mocks.createShoppingListAction.mock.calls[0][1] as FormData;
    expect([form.get("start"), form.get("items"), form.get("name")]).toEqual(["list:l1", "all", "Copy"]);

    expect((await call("create_shopping_list", { templateId: "t1", copyFromListId: "l1" })).isError).toBe(true);
    expect(mocks.createShoppingListAction).toHaveBeenCalledTimes(1);
  });
});

describe("create_pantry_item_from_shopping_item", () => {
  it("refuses a row that's already linked, rather than making a duplicate pantry item", async () => {
    mocks.itemFindFirst.mockResolvedValueOnce({ inventoryItemId: "inv1" });
    expect((await call("create_pantry_item_from_shopping_item", { itemId: "i1" })).isError).toBe(true);
    expect(mocks.createInventoryItemFromShoppingListItemAction).not.toHaveBeenCalled();
    expect(mocks.itemFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "i1", shoppingList: { householdId: "h1" } } }),
    );

    mocks.itemFindFirst.mockResolvedValueOnce({ inventoryItemId: null });
    mocks.createInventoryItemFromShoppingListItemAction.mockResolvedValue({});
    expect((await call("create_pantry_item_from_shopping_item", { itemId: "i1" })).isError).toBe(false);
    expect(mocks.createInventoryItemFromShoppingListItemAction).toHaveBeenCalledWith("i1", "");
  });
});

describe("save_shopping_list_as_template", () => {
  it("returns the new template's id, looked up in the household", async () => {
    mocks.saveAsTemplateAction.mockResolvedValue({});
    mocks.templateFindFirst.mockResolvedValue({ id: "t9" });
    expect((await call("save_shopping_list_as_template", { listId: "l1", name: " BBQ " })).data).toEqual({ ok: true, id: "t9" });
    expect(mocks.templateFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: "h1", name: "BBQ" } }));
  });
});

describe("stop_sharing_shopping_list", () => {
  it("revokes the list's active links, found within the household", async () => {
    mocks.shareLinkFindMany.mockResolvedValue([{ id: "s1" }]);
    mocks.revokeShareLinkAction.mockResolvedValue({});
    expect((await call("stop_sharing_shopping_list", { listId: "l1" })).data).toEqual({ ok: true, revoked: 1 });
    expect(mocks.shareLinkFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { shoppingListId: "l1", revokedAt: null, shoppingList: { householdId: "h1" } } }),
    );
    expect(mocks.revokeShareLinkAction).toHaveBeenCalledWith("s1");
  });
});

describe("apply_receipt_to_shopping_list", () => {
  it("maps lines onto the receipt action, in the base currency by default", async () => {
    mocks.applyReceiptScanAction.mockResolvedValue({ itemsUpdated: 1, totalAmount: 30 });
    const { data } = await call("apply_receipt_to_shopping_list", {
      listId: "l1",
      lines: [{ itemId: "i1", price: 30, quantity: 3 }],
    });
    expect(mocks.applyReceiptScanAction).toHaveBeenCalledWith(
      "l1",
      "SEK",
      [{ shoppingListItemId: "i1", price: 30, quantity: 3 }],
      undefined,
    );
    expect(data).toEqual({ ok: true, itemsUpdated: 1, totalAmount: 30, uncounted: [] });
  });
});

describe("add_low_stock_to_shopping_list", () => {
  it("uses the default active list when none is named", async () => {
    mocks.listFindFirst.mockResolvedValue({ id: "def" });
    mocks.generateFromLowStockAction.mockResolvedValue({ added: 3 });
    expect((await call("add_low_stock_to_shopping_list")).data).toEqual({ ok: true, listId: "def", added: 3 });
    expect(mocks.listFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { householdId: "h1", status: "ACTIVE" } }),
    );
  });
});
