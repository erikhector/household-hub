// MCP-4: the pantry tools, through a real MCP client and server joined in
// memory. The Server Actions they wrap are mocked (each has its own tests):
// what's checked here is what the tools add on top: building the item
// form from today's values, mapping arguments onto the actions, household
// scoping of the reads, and turning refusals into tool errors.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const mocks = vi.hoisted(() => ({
  itemFindFirst: vi.fn(),
  recipeIngredientFindMany: vi.fn(async () => []),
  shoppingListItemFindMany: vi.fn(async () => []),
  eventFindMany: vi.fn(async () => []),
  memberFindMany: vi.fn(async () => []),
  getRecentPrices: vi.fn(async () => []),
  loadCatalog: vi.fn(),
  updateInventoryItemAction: vi.fn(),
  bulkUpdateFieldAction: vi.fn(),
  bulkSetInventoryQuantitiesAction: vi.fn(),
  bulkCreateInventoryItemsAction: vi.fn(),
  addInventoryItemsToShoppingListAction: vi.fn(),
  markItemOpenedAction: vi.fn(),
  freezeItemAction: vi.fn(),
  changeItemUnitAction: vi.fn(),
  saveUnitConversionAction: vi.fn(),
  previewMergeAction: vi.fn(),
  mergeInventoryItemsAction: vi.fn(),
  findItemByBarcodeAction: vi.fn(),
  linkBarcodeAction: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    inventoryItem: { findFirst: mocks.itemFindFirst },
    recipeIngredient: { findMany: mocks.recipeIngredientFindMany },
    shoppingListItem: { findMany: mocks.shoppingListItemFindMany },
    inventoryItemEvent: { findMany: mocks.eventFindMany },
    householdMember: { findMany: mocks.memberFindMany },
  },
}));
vi.mock("@/lib/session", () => ({
  requireHousehold: vi.fn(async () => ({ household: { id: "h1" }, userId: "u1" })),
}));
vi.mock("@/lib/actions/errors", () => ({ fail: async (key: string) => ({ error: `error:${key}` }) }));
vi.mock("@/lib/inventory/recent-prices", () => ({ getRecentPrices: mocks.getRecentPrices }));
vi.mock("@/lib/inventory/catalog-data", () => ({ loadCatalog: mocks.loadCatalog }));
vi.mock("@/app/dashboard/inventory/actions", () => ({
  addInventoryItemsToShoppingListAction: mocks.addInventoryItemsToShoppingListAction,
  adjustQuantityAction: vi.fn(),
  bulkCreateInventoryItemsAction: mocks.bulkCreateInventoryItemsAction,
  bulkSetInventoryQuantitiesAction: mocks.bulkSetInventoryQuantitiesAction,
  bulkUpdateFieldAction: mocks.bulkUpdateFieldAction,
  deleteInventoryItemAction: vi.fn(),
  freezeItemAction: mocks.freezeItemAction,
  markItemEmptyAction: vi.fn(),
  markItemOpenedAction: mocks.markItemOpenedAction,
  quickAddInventoryItemAction: vi.fn(),
  updateInventoryItemAction: mocks.updateInventoryItemAction,
}));
vi.mock("@/app/dashboard/inventory/items/actions", () => ({
  changeItemUnitAction: mocks.changeItemUnitAction,
  deleteUnitConversionAction: vi.fn(),
  dismissDuplicatesAction: vi.fn(),
  mergeInventoryItemsAction: mocks.mergeInventoryItemsAction,
  previewMergeAction: mocks.previewMergeAction,
  removeItemAliasAction: vi.fn(),
  saveUnitConversionAction: mocks.saveUnitConversionAction,
}));
vi.mock("@/lib/actions/barcode", () => ({
  findItemByBarcodeAction: mocks.findItemByBarcodeAction,
  linkBarcodeAction: mocks.linkBarcodeAction,
}));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: async () => "UTC" }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const { registerInventoryTools } = await import("@/lib/mcp/tools/inventory");

let client: Client;

beforeAll(async () => {
  const server = new McpServer({ name: "test", version: "0" });
  registerInventoryTools(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: "test-client", version: "0" });
  await client.connect(clientSide);
});

afterEach(() => vi.clearAllMocks());

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[])[0].text;
  return { isError: result.isError ?? false, text, data: result.isError ? null : JSON.parse(text) };
}

/** The item form update_inventory_item posted, as a plain object. */
function postedForm(): Record<string, string> {
  const form = mocks.updateInventoryItemAction.mock.calls[0][1] as FormData;
  return Object.fromEntries([...form.entries()].map(([key, value]) => [key, String(value)]));
}

const flour = {
  name: "Flour",
  category: "Baking",
  location: "Pantry",
  quantity: 2,
  unit: "kg",
  lowStockThreshold: 1,
  expiresAt: new Date("2027-01-15T00:00:00Z"),
  shelfLifeDays: null,
  useWithinDaysOpened: 30,
};

describe("update_inventory_item", () => {
  it("posts the whole form, keeping every field the assistant left out", async () => {
    mocks.itemFindFirst.mockResolvedValue(flour);
    mocks.updateInventoryItemAction.mockResolvedValue({});

    const { data } = await call("update_inventory_item", { itemId: "i1", location: "Cellar", lowStockThreshold: 0.5 });

    expect(data).toEqual({ ok: true, autoAddedToShoppingList: [] });
    expect(mocks.itemFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "i1", householdId: "h1" } }));
    expect(postedForm()).toEqual({
      itemId: "i1",
      name: "Flour",
      category: "Baking",
      location: "Cellar",
      quantity: "2",
      unit: "kg",
      lowStockThreshold: "0.5",
      expiresAt: "2027-01-15",
      useWithinDaysOpened: "30",
    });
  });

  it("clears the location, date and opened clock on null, and keeps 'doesn't expire' unless a date is set", async () => {
    mocks.itemFindFirst.mockResolvedValue({ ...flour, expiresAt: null, shelfLifeDays: -1 });
    mocks.updateInventoryItemAction.mockResolvedValue({});

    await call("update_inventory_item", { itemId: "i1", location: null, useWithinDaysOpened: null });
    expect(postedForm()).toMatchObject({ location: "", expiresAt: "", useWithinDaysOpened: "", neverExpires: "on" });

    mocks.updateInventoryItemAction.mockClear();
    await call("update_inventory_item", { itemId: "i1", expiresAt: "2027-02-01" });
    expect(postedForm()).toMatchObject({ expiresAt: "2027-02-01" });
    expect(postedForm()).not.toHaveProperty("neverExpires");
  });

  it("refuses an item outside the household without calling the action", async () => {
    mocks.itemFindFirst.mockResolvedValue(null);
    const result = await call("update_inventory_item", { itemId: "other", name: "X" });
    expect(result).toMatchObject({ isError: true, text: "error:itemNotFound" });
    expect(mocks.updateInventoryItemAction).not.toHaveBeenCalled();
  });

  it("relays the action's refusal, e.g. a unit rename on an item with stock", async () => {
    mocks.itemFindFirst.mockResolvedValue(flour);
    mocks.updateInventoryItemAction.mockResolvedValue({ error: "Use Change unit", errorField: "unit" });
    expect(await call("update_inventory_item", { itemId: "i1", unit: "g" })).toMatchObject({
      isError: true,
      text: "Use Change unit",
    });
  });

  it("rejects a date that isn't YYYY-MM-DD", async () => {
    const result = await call("update_inventory_item", { itemId: "i1", expiresAt: "next week" });
    expect(result.isError).toBe(true);
    expect(mocks.itemFindFirst).not.toHaveBeenCalled();
  });
});

describe("get_inventory_item", () => {
  it("reads only the household's item and names who changed the stock", async () => {
    mocks.itemFindFirst.mockResolvedValue({
      id: "i1",
      ...flour,
      expiresAtEstimated: true,
      openedAt: new Date("2026-12-01T10:00:00Z"),
      frozenAt: null,
      useWithinDaysFrozen: null,
      barcode: "7310865004703",
      everStocked: true,
      updatedAt: new Date("2026-12-02T00:00:00Z"),
      unitConversions: [{ id: "c1", fromUnit: "cup", factor: 0.12 }],
      aliases: [{ id: "a1", normalizedName: "wheat flour" }],
    });
    mocks.eventFindMany.mockResolvedValue([
      { reason: "used", delta: -0.5, userId: "u1", createdAt: new Date("2026-12-02T08:00:00Z") },
    ] as never);
    mocks.memberFindMany.mockResolvedValue([{ userId: "u1", user: { displayName: "Ada" } }] as never);

    const { data } = await call("get_inventory_item", { itemId: "i1" });

    expect(mocks.itemFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "i1", householdId: "h1" } }));
    expect(mocks.eventFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { itemId: "i1", householdId: "h1" } }));
    expect(data).toMatchObject({
      name: "Flour",
      expiresAt: "2027-01-15",
      expiresAtEstimated: true,
      neverExpires: false,
      openedAt: "2026-12-01",
      frozenAt: null,
      aliases: [{ id: "a1", name: "wheat flour" }],
      history: [{ reason: "used", change: -0.5, by: "Ada" }],
    });
  });

  it("is a tool error for an unknown item", async () => {
    mocks.itemFindFirst.mockResolvedValue(null);
    expect(await call("get_inventory_item", { itemId: "nope" })).toMatchObject({ isError: true });
  });
});

describe("the other pantry tools", () => {
  it("bulk edit sends null as the blank that clears a field", async () => {
    mocks.bulkUpdateFieldAction.mockResolvedValue({ updated: 2, skipped: 0, autoAdded: [] });
    const { data } = await call("set_inventory_items_field", { itemIds: ["a", "b"], field: "expiresAt", value: null });
    expect(mocks.bulkUpdateFieldAction).toHaveBeenCalledWith(["a", "b"], "expiresAt", "");
    expect(data).toMatchObject({ updated: 2, skipped: 0 });

    await call("set_inventory_items_field", { itemIds: ["a"], field: "quantity", value: 3 });
    expect(mocks.bulkUpdateFieldAction).toHaveBeenLastCalledWith(["a"], "quantity", "3");
  });

  it("change_inventory_item_unit posts the item page's form", async () => {
    mocks.changeItemUnitAction.mockResolvedValue({});
    await call("change_inventory_item_unit", { itemId: "i1", unit: "g", factor: 400 });
    const form = mocks.changeItemUnitAction.mock.calls[0][1] as FormData;
    expect(Object.fromEntries(form.entries())).toEqual({ itemId: "i1", unit: "g", factor: "400" });
  });

  it("opened and frozen answer with the new dates, or the action's refusal", async () => {
    mocks.markItemOpenedAction.mockResolvedValue({
      openedAt: new Date("2026-12-09T12:00:00Z"),
      expiresAt: new Date("2026-12-12T00:00:00Z"),
      previous: {},
    });
    expect((await call("mark_inventory_item_opened", { itemId: "i1" })).data).toEqual({
      ok: true,
      openedAt: "2026-12-09",
      expiresAt: "2026-12-12",
    });
    mocks.freezeItemAction.mockResolvedValue({ error: "Item is already frozen" });
    expect(await call("freeze_inventory_item", { itemId: "i1" })).toMatchObject({
      isError: true,
      text: "Item is already frozen",
    });
  });

  it("merge preview errors come back as tool errors", async () => {
    mocks.previewMergeAction.mockResolvedValue({ error: "An item can't be merged into itself." });
    expect(await call("preview_inventory_merge", { keeperId: "a", mergeIds: ["a"] })).toMatchObject({ isError: true });
  });

  it("barcode lookup relays a known item, and an invalid code as an error", async () => {
    mocks.findItemByBarcodeAction.mockResolvedValue({ kind: "known", item: { id: "i1", name: "Flour", unit: "kg" } });
    expect((await call("lookup_barcode", { barcode: "7310865004703" })).data).toEqual({
      kind: "known",
      item: { id: "i1", name: "Flour", unit: "kg" },
    });
    mocks.findItemByBarcodeAction.mockResolvedValue({ kind: "error", error: "Invalid barcode" });
    expect(await call("lookup_barcode", { barcode: "x" })).toMatchObject({ isError: true, text: "Invalid barcode" });
  });

  it("linking a barcode changes no stock unless asked", async () => {
    mocks.linkBarcodeAction.mockResolvedValue({ kind: "applied", item: { id: "i1" }, appliedDelta: 0 });
    await call("link_barcode_to_inventory_item", { barcode: "7310865004703", itemId: "i1" });
    expect(mocks.linkBarcodeAction).toHaveBeenCalledWith("7310865004703", "i1", 0);
  });

  it("catalog issues list duplicate groups keeper first, never-stocked items and unit problems", async () => {
    mocks.loadCatalog.mockResolvedValue({
      rows: [
        { id: "a", name: "Egg", unit: "pcs", neverStocked: false, unitProblems: ["g"] },
        { id: "b", name: "eggs", unit: "pcs", neverStocked: true, unitProblems: [] },
      ],
      groups: [{ strength: 1, members: [{ id: "a", name: "Egg", quantity: 6, unit: "pcs" }, { id: "b", name: "eggs", quantity: 0, unit: "pcs" }] }],
    });
    const { data } = await call("find_inventory_item_issues", {});
    expect(mocks.loadCatalog).toHaveBeenCalledWith("h1");
    expect(data).toEqual({
      duplicateGroups: [{ members: [{ id: "a", name: "Egg", quantity: 6, unit: "pcs" }, { id: "b", name: "eggs", quantity: 0, unit: "pcs" }] }],
      neverStocked: [{ id: "b", name: "eggs" }],
      unitProblems: [{ id: "a", name: "Egg", unit: "pcs", recipeUnitsWithoutConversion: ["g"] }],
    });
  });

  it("marks reads read-only and the irreversible writes destructive", async () => {
    const { tools } = await client.listTools();
    const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations ?? {}]));
    for (const name of ["get_inventory_item", "find_inventory_item_issues", "preview_inventory_merge", "lookup_barcode"]) {
      expect(hints[name].readOnlyHint, name).toBe(true);
    }
    for (const name of ["merge_inventory_items", "delete_inventory_unit_conversion", "remove_inventory_item_alias"]) {
      expect(hints[name].destructiveHint, name).toBe(true);
    }
    for (const name of ["update_inventory_item", "set_inventory_quantities", "add_inventory_items_to_shopping_list"]) {
      expect(hints[name], name).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
  });
});
