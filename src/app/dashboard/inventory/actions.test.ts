// Tests the module-private itemSchema in
// src/app/dashboard/inventory/actions.ts indirectly through the exported
// Server Actions, plus every action's household-scoping (IDOR) guard. All
// I/O (Prisma, requireHousehold, next/cache, i18n) is mocked — no database
// is touched. See REQUIREMENTS.md's "Testing" section and the identical
// convention in src/lib/actions/household.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  requireHouseholdMock,
  createMock,
  createManyMock,
  findManyMock,
  updateMock,
  findFirstMock,
  deleteManyMock,
  shoppingListFindFirstMock,
  shoppingListCreateMock,
  shoppingListItemFindFirstMock,
  shoppingListItemCreateMock,
  notificationFindFirstMock,
  notificationCreateMock,
  inventoryItemFindUniqueMock,
  updateManyMock,
  transactionMock,
  revalidatePathMock,
  addToDefaultListOnLowStockMock,
  addToDefaultListOnLowStockBatchMock,
  addItemToDefaultListMock,
  addItemsToDefaultListMock,
  unitConversionCountMock,
  unitConversionFindManyMock,
  executeRawMock,
  notificationFindManyMock,
  notificationCreateManyMock,
  notificationUpdateManyMock,
  shoppingListItemFindManyMock,
  shoppingListItemDeleteManyMock,
} = vi.hoisted(() => ({
  requireHouseholdMock: vi.fn(),
  createMock: vi.fn(),
  createManyMock: vi.fn(),
  findManyMock: vi.fn(),
  updateMock: vi.fn(),
  findFirstMock: vi.fn(),
  deleteManyMock: vi.fn(),
  shoppingListFindFirstMock: vi.fn(),
  shoppingListCreateMock: vi.fn(),
  shoppingListItemFindFirstMock: vi.fn(),
  shoppingListItemCreateMock: vi.fn(),
  notificationFindFirstMock: vi.fn(),
  notificationCreateMock: vi.fn(),
  inventoryItemFindUniqueMock: vi.fn(),
  updateManyMock: vi.fn(),
  transactionMock: vi.fn(),
  revalidatePathMock: vi.fn(),
  addToDefaultListOnLowStockMock: vi.fn(),
  addToDefaultListOnLowStockBatchMock: vi.fn(),
  addItemToDefaultListMock: vi.fn(),
  addItemsToDefaultListMock: vi.fn(),
  unitConversionCountMock: vi.fn(),
  unitConversionFindManyMock: vi.fn(async () => [] as { inventoryItemId: string }[]),
  executeRawMock: vi.fn(),
  notificationFindManyMock: vi.fn(),
  notificationCreateManyMock: vi.fn(),
  notificationUpdateManyMock: vi.fn(),
  shoppingListItemFindManyMock: vi.fn(),
  shoppingListItemDeleteManyMock: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const prisma = {
    // Interactive transactions run against the same mocked client, so
    // assertions see every write regardless of which client made it.
    $transaction: transactionMock,
    $executeRaw: executeRawMock,
    inventoryItem: {
      create: createMock,
      createMany: createManyMock,
      findMany: findManyMock,
      update: updateMock,
      findFirst: findFirstMock,
      findUnique: inventoryItemFindUniqueMock,
      deleteMany: deleteManyMock,
      updateMany: updateManyMock,
    },
    shoppingList: { findFirst: shoppingListFindFirstMock, create: shoppingListCreateMock },
    shoppingListItem: {
      findFirst: shoppingListItemFindFirstMock,
      create: shoppingListItemCreateMock,
      // recordOutOfStockTransition's incoming-stock check
      // (src/lib/incoming-stock.ts): nothing ticked and waiting here
      // (reset to [] after every test).
      findMany: shoppingListItemFindManyMock,
      deleteMany: shoppingListItemDeleteManyMock,
    },
    notification: {
      findFirst: notificationFindFirstMock,
      create: notificationCreateMock,
      findMany: notificationFindManyMock,
      createMany: notificationCreateManyMock,
      updateMany: notificationUpdateManyMock,
    },
    itemUnitConversion: { count: unitConversionCountMock, findMany: unitConversionFindManyMock },
  };
  transactionMock.mockImplementation(async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
  return { prisma };
});
// GAP-66: the history journal has its own unit (src/lib/inventory/stock-history.test.ts);
// here we only check which quantity changes record an event, and for whom.
const { recordStockEventMock, recordStockEventsMock } = vi.hoisted(() => ({
  recordStockEventMock: vi.fn(),
  recordStockEventsMock: vi.fn(),
}));
vi.mock("@/lib/inventory/stock-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/inventory/stock-history")>()),
  recordStockEvent: recordStockEventMock,
  recordStockEvents: recordStockEventsMock,
}));
vi.mock("@/lib/session", () => ({ requireHousehold: requireHouseholdMock }));
vi.mock("@/lib/i18n/get-dictionary", async () => {
  const { en } = await import("@/lib/i18n/dictionaries/en");
  return {
    getDictionary: vi.fn(async () => ({
      shoppingList: { defaultNamePrefix: "Shopping list" },
      inventory: {
        uncategorized: "Uncategorized",
        autoCategories: en.inventory.autoCategories,
        unitChangeNeedsItemPage: en.inventory.unitChangeNeedsItemPage,
      },
    })),
  };
});
vi.mock("next/cache", () => ({ revalidatePath: revalidatePathMock }));
// recordOutOfStockTransition (real here) hands its push to after(), which
// throws outside a request; the push itself is covered in notifications.test.ts.
vi.mock("next/server", () => ({ after: vi.fn() }));
// The default-list helpers have their own unit (src/lib/shopping/
// default-list.test.ts) — here we only check which one each action calls,
// with what, and that its result reaches the client.
vi.mock("@/lib/shopping/default-list", () => ({
  addToDefaultListOnLowStock: addToDefaultListOnLowStockMock,
  addToDefaultListOnLowStockBatch: addToDefaultListOnLowStockBatchMock,
  addItemToDefaultList: addItemToDefaultListMock,
  addItemsToDefaultList: addItemsToDefaultListMock,
  revalidateAutoAdded: vi.fn(),
}));

const { en } = await import("@/lib/i18n/dictionaries/en");
const {
  createInventoryItemAction,
  updateInventoryItemAction,
  quickAddInventoryItemAction,
  bulkCreateInventoryItemsAction,
  adjustQuantityAction,
  markItemEmptyAction,
  addInventoryItemsToShoppingListAction,
  markItemOpenedAction,
  undoMarkItemOpenedAction,
  freezeItemAction,
  undoFreezeItemAction,
  undoMarkItemEmptyAction,
  deleteInventoryItemAction,
  bulkUpdateFieldAction,
  bulkSetInventoryQuantitiesAction,
} = await import("@/app/dashboard/inventory/actions");

function formData(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

const household = { id: "household-1" };
const userId = "user-1";

afterEach(() => {
  vi.clearAllMocks();
  requireHouseholdMock.mockResolvedValue({ household, userId });
  findManyMock.mockResolvedValue([]);
  shoppingListItemFindManyMock.mockResolvedValue([]);
  notificationFindFirstMock.mockResolvedValue(null);
  notificationCreateMock.mockResolvedValue({});
  notificationFindManyMock.mockResolvedValue([]);
  notificationCreateManyMock.mockResolvedValue({ count: 0 });
  addToDefaultListOnLowStockBatchMock.mockResolvedValue([]);
  inventoryItemFindUniqueMock.mockResolvedValue({ name: "Flour" });
});
requireHouseholdMock.mockResolvedValue({ household, userId });
shoppingListItemFindManyMock.mockResolvedValue([]);

const validItem = {
  name: "Flour",
  category: "Baking",
  quantity: "2",
  unit: "kg",
  lowStockThreshold: "1",
};

describe("createInventoryItemAction validation (itemSchema)", () => {
  it("rejects a missing name", async () => {
    const result = await createInventoryItemAction({}, formData({ ...validItem, name: " " }));
    expect(result.error).toBe("Name is required");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("guesses a blank category from the name instead of rejecting it (AUTO-2)", async () => {
    createMock.mockResolvedValue({});

    const result = await createInventoryItemAction({}, formData({ ...validItem, category: " " }));

    expect(result).toEqual({});
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ category: "Pantry basics" }) }),
    );
  });

  it("reuses the household's own category for a name it already has, over the built-in guess", async () => {
    createMock.mockResolvedValue({});
    findManyMock.mockResolvedValue([{ name: "flour", category: "Baking" }]);

    await createInventoryItemAction({}, formData({ ...validItem, category: "" }));

    expect(findManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: household.id } }));
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ category: "Baking" }) }),
    );
  });

  it("falls back to the locale's 'Uncategorized' label when the name can't be guessed", async () => {
    createMock.mockResolvedValue({});

    const result = await createInventoryItemAction({}, formData({ ...validItem, name: "AA batteries", category: " " }));

    expect(result).toEqual({});
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ category: "Uncategorized" }) }),
    );
  });

  it("reads a quantity and threshold typed with a decimal comma (UX-30)", async () => {
    createMock.mockResolvedValue({});

    const result = await createInventoryItemAction({}, formData({ ...validItem, quantity: "12,5", lowStockThreshold: "0,5" }));

    expect(result).toEqual({});
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ quantity: 12.5, lowStockThreshold: 0.5 }) }),
    );
  });

  it("rejects a negative quantity", async () => {
    const result = await createInventoryItemAction({}, formData({ ...validItem, quantity: "-1" }));
    expect(result.error).toBe("Quantity can't be negative");
  });

  it("rejects a negative low-stock threshold", async () => {
    const result = await createInventoryItemAction(
      {},
      formData({ ...validItem, lowStockThreshold: "-1" }),
    );
    expect(result.error).toBe("Threshold can't be negative");
  });

  it("defaults unit to 'pcs' when omitted", async () => {
    createMock.mockResolvedValue({});
    const fd = formData(validItem);
    fd.delete("unit");

    await createInventoryItemAction({}, fd);

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ unit: "pcs" }) }),
    );
  });

  it("parses a provided expiresAt date and persists it as a Date", async () => {
    createMock.mockResolvedValue({});

    await createInventoryItemAction({}, formData({ ...validItem, expiresAt: "2026-12-25" }));

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ expiresAt: new Date("2026-12-25") }) }),
    );
  });

  it("defaults expiresAt to null when left blank", async () => {
    createMock.mockResolvedValue({});
    const fd = formData(validItem);
    fd.delete("expiresAt");

    await createInventoryItemAction({}, fd);

    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ expiresAt: null }) }));
  });

  it("creates the item scoped to the caller's household on valid input", async () => {
    createMock.mockResolvedValue({});

    const result = await createInventoryItemAction({}, formData(validItem));

    expect(result).toEqual({});
    expect(createMock).toHaveBeenCalledWith({
      data: {
        householdId: "household-1",
        name: "Flour",
        category: "Baking",
        quantity: 2,
        unit: "kg",
        location: undefined,
        lowStockThreshold: 1,
        expiresAt: null,
        expiresAtEstimated: false,
        shelfLifeDays: null,
        useWithinDaysOpened: null,
        updatedByUserId: "user-1",
        everStocked: true,
      },
    });
  });

  // AUTO-7
  it("sets shelfLifeDays to -1 and clears expiresAt when 'doesn't expire' is checked", async () => {
    createMock.mockResolvedValue({});
    const fd = formData({ ...validItem, expiresAt: "2026-12-25" });
    fd.set("neverExpires", "on");

    await createInventoryItemAction({}, fd);

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ expiresAt: null, shelfLifeDays: -1 }) }),
    );
  });
});

describe("updateInventoryItemAction", () => {
  it("returns 'Item not found' for an item belonging to another household (IDOR guard)", async () => {
    findFirstMock.mockResolvedValue(null);

    const result = await updateInventoryItemAction(
      {},
      formData({ ...validItem, itemId: "other-households-item" }),
    );

    expect(result.error).toBe("Item not found");
    expect(findFirstMock).toHaveBeenCalledWith({
      where: { id: "other-households-item", householdId: "household-1" },
    });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("changes the unit as a plain edit when nothing is measured in it (MATCH-6)", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", unit: "pcs", quantity: 0 });
    unitConversionCountMock.mockResolvedValue(0);
    updateMock.mockResolvedValue({});

    const result = await updateInventoryItemAction({}, formData({ ...validItem, itemId: "item-1", unit: "g" }));

    expect(result.error).toBeUndefined();
    expect(unitConversionCountMock).toHaveBeenCalledWith({ where: { inventoryItemId: "item-1" } });
    expect(updateMock).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ unit: "g" }) }));
  });

  it("sends a unit change on an item with stock to the item page instead (MATCH-6)", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", unit: "pcs", quantity: 1 });

    const result = await updateInventoryItemAction({}, formData({ ...validItem, itemId: "item-1", unit: "g" }));

    expect(result.error).toBe(en.inventory.unitChangeNeedsItemPage);
    expect(result.errorField).toBe("unit");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("sends a unit change on an item with saved conversions to the item page instead (MATCH-6)", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", unit: "pcs", quantity: 0 });
    unitConversionCountMock.mockResolvedValue(1);

    const result = await updateInventoryItemAction({}, formData({ ...validItem, itemId: "item-1", unit: "g" }));

    expect(result.error).toBe(en.inventory.unitChangeNeedsItemPage);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("lets the unit be respelled on an item with stock (MATCH-6)", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", unit: "pcs", quantity: 3 });
    updateMock.mockResolvedValue({});

    const result = await updateInventoryItemAction({}, formData({ ...validItem, itemId: "item-1", unit: "st" }));

    expect(result.error).toBeUndefined();
    expect(unitConversionCountMock).not.toHaveBeenCalled();
  });

  it("nulls out location explicitly when cleared, instead of leaving it stale", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", unit: "kg" });
    updateMock.mockResolvedValue({});
    const fd = formData({ ...validItem, itemId: "item-1" });
    fd.delete("location");

    await updateInventoryItemAction({}, fd);

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ location: null }) }),
    );
  });

  it("clears expiresAt back to null when the date input is emptied", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", unit: "kg" });
    updateMock.mockResolvedValue({});
    const fd = formData({ ...validItem, itemId: "item-1", expiresAt: "2026-01-01" });
    fd.delete("expiresAt");

    await updateInventoryItemAction({}, fd);

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ expiresAt: null }) }),
    );
  });

  it("updates the item when it belongs to the caller's household", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", unit: "kg" });
    updateMock.mockResolvedValue({});

    const result = await updateInventoryItemAction(
      {},
      formData({ ...validItem, itemId: "item-1", location: "Pantry" }),
    );

    expect(result).toEqual({});
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: "item-1" },
      data: expect.objectContaining({ location: "Pantry" }),
    });
  });

  // AUTO-7: "editing the date makes it real" means the date, not the form —
  // saving the form for an unrelated reason must not silently turn an
  // existing estimate into a "real" one.
  describe("expiresAtEstimated (AUTO-7)", () => {
    const estimatedDate = new Date("2026-10-01T20:49:39.440Z");

    it("keeps an existing estimate when the submitted date is the same calendar day (an untouched, re-submitted date input)", async () => {
      findFirstMock.mockResolvedValue({
        id: "item-1",
        unit: "kg",
        expiresAt: estimatedDate,
        expiresAtEstimated: true,
      });
      updateMock.mockResolvedValue({});
      // The date input round-trips only the YYYY-MM-DD portion of the
      // estimate — same calendar day, different time of day.
      const fd = formData({ ...validItem, itemId: "item-1", expiresAt: "2026-10-01" });

      await updateInventoryItemAction({}, fd);

      const data = updateMock.mock.calls[0][0].data;
      expect(data).not.toHaveProperty("expiresAtEstimated");
      expect(data.expiresAt).toEqual(new Date("2026-10-01"));
    });

    it("makes the date real when the submitted date is a different day", async () => {
      findFirstMock.mockResolvedValue({
        id: "item-1",
        unit: "kg",
        expiresAt: estimatedDate,
        expiresAtEstimated: true,
      });
      updateMock.mockResolvedValue({});
      const fd = formData({ ...validItem, itemId: "item-1", expiresAt: "2026-11-15" });

      await updateInventoryItemAction({}, fd);

      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ expiresAt: new Date("2026-11-15"), expiresAtEstimated: false }),
        }),
      );
    });

    it("clears the estimate flag when the date is cleared", async () => {
      findFirstMock.mockResolvedValue({
        id: "item-1",
        unit: "kg",
        expiresAt: estimatedDate,
        expiresAtEstimated: true,
      });
      updateMock.mockResolvedValue({});
      const fd = formData({ ...validItem, itemId: "item-1", expiresAt: "2026-10-01" });
      fd.delete("expiresAt");

      await updateInventoryItemAction({}, fd);

      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ expiresAt: null, expiresAtEstimated: false }),
        }),
      );
    });
  });
});

describe("useWithinDaysOpened on the item form (GAP-28)", () => {
  it("saves a positive whole number of days", async () => {
    createMock.mockResolvedValue({});

    const result = await createInventoryItemAction({}, formData({ ...validItem, useWithinDaysOpened: "3" }));

    expect(result).toEqual({});
    expect(createMock.mock.calls[0][0].data.useWithinDaysOpened).toBe(3);
  });

  it("saves null when left blank", async () => {
    createMock.mockResolvedValue({});

    await createInventoryItemAction({}, formData({ ...validItem, useWithinDaysOpened: "" }));

    expect(createMock.mock.calls[0][0].data.useWithinDaysOpened).toBeNull();
  });

  it.each(["0", "-2", "1.5", "abc"])("rejects %s", async (value) => {
    const result = await createInventoryItemAction({}, formData({ ...validItem, useWithinDaysOpened: value }));

    expect(result.error).toBe("Use-within days must be a whole number above 0");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("drops the window for an item that doesn't expire", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", unit: "kg", quantity: 2, expiresAt: null, expiresAtEstimated: false });
    updateMock.mockResolvedValue({});

    await updateInventoryItemAction(
      {},
      formData({ ...validItem, itemId: "item-1", useWithinDaysOpened: "3", neverExpires: "on" }),
    );

    expect(updateMock.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ shelfLifeDays: -1, useWithinDaysOpened: null }),
    );
  });
});

describe("markItemOpenedAction (GAP-28)", () => {
  const unopened = {
    id: "item-1",
    householdId: "household-1",
    openedAt: null,
    useWithinDaysOpened: 3,
    expiresAt: new Date("2030-01-01T00:00:00Z"),
    expiresAtEstimated: false,
  };

  it("scopes the lookup to the caller's household and refuses another household's item", async () => {
    findFirstMock.mockResolvedValue(null);

    const result = await markItemOpenedAction("other-household-item");

    expect(findFirstMock).toHaveBeenCalledWith({ where: { id: "other-household-item", householdId: "household-1" } });
    expect(result).toEqual({ error: "Item not found" });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("sets openedAt, pulls expiresAt in and returns the previous values for Undo", async () => {
    findFirstMock.mockResolvedValue(unopened);
    updateMock.mockResolvedValue({});

    const before = Date.now();
    const result = await markItemOpenedAction("item-1");

    expect(result.error).toBeUndefined();
    const data = updateMock.mock.calls[0][0].data;
    expect(updateMock.mock.calls[0][0].where).toEqual({ id: "item-1" });
    expect(data.openedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(data.expiresAt.getTime()).toBe(data.openedAt.getTime() + 3 * 24 * 60 * 60 * 1000);
    expect(data.expiresAtEstimated).toBe(true);
    expect(data.updatedByUserId).toBe("user-1");
    expect(result.openedAt).toEqual(data.openedAt);
    expect(result.expiresAt).toEqual(data.expiresAt);
    expect(result.previous).toEqual({
      openedAt: null,
      expiresAt: unopened.expiresAt,
      expiresAtEstimated: false,
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/inventory");
  });

  it("refuses an item that's already opened, so a double click can't restart the clock", async () => {
    findFirstMock.mockResolvedValue({ ...unopened, openedAt: new Date("2026-09-20T00:00:00Z") });

    const result = await markItemOpenedAction("item-1");

    expect(result.error).toBe("Item is already opened");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("refuses an item with no use-within window", async () => {
    findFirstMock.mockResolvedValue({ ...unopened, useWithinDaysOpened: null });

    const result = await markItemOpenedAction("item-1");

    expect(result.error).toBe("Item has no use-within days set");
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe("undoMarkItemOpenedAction (GAP-28)", () => {
  const markedOpenedAt = new Date("2026-09-25T10:00:00Z");
  const previous = { openedAt: null, expiresAt: new Date("2030-01-01T00:00:00Z"), expiresAtEstimated: false };

  it("restores the previous expiry fields while the item still carries this click's openedAt", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", openedAt: new Date(markedOpenedAt) });
    updateMock.mockResolvedValue({});

    const result = await undoMarkItemOpenedAction("item-1", markedOpenedAt, previous);

    expect(result).toEqual({});
    expect(findFirstMock).toHaveBeenCalledWith({ where: { id: "item-1", householdId: "household-1" } });
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: "item-1" },
      data: { ...previous, updatedByUserId: "user-1" },
    });
  });

  it("is a no-op when the item has moved on since (restocked, or re-marked)", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", openedAt: null });

    const result = await undoMarkItemOpenedAction("item-1", markedOpenedAt, previous);

    expect(result).toEqual({});
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("refuses another household's item", async () => {
    findFirstMock.mockResolvedValue(null);

    const result = await undoMarkItemOpenedAction("other-household-item", markedOpenedAt, previous);

    expect(result).toEqual({ error: "Item not found" });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed snapshot", async () => {
    const result = await undoMarkItemOpenedAction("item-1", markedOpenedAt, {
      openedAt: null,
      expiresAt: "2030-01-01" as unknown as Date,
      expiresAtEstimated: false,
    });

    expect(result).toEqual({ error: "Invalid input" });
    expect(findFirstMock).not.toHaveBeenCalled();
  });
});

describe("freezeItemAction (GAP-44)", () => {
  const fresh = {
    id: "item-1",
    householdId: "household-1",
    frozenAt: null,
    useWithinDaysFrozen: null,
    expiresAt: new Date("2030-01-01T00:00:00Z"),
    expiresAtEstimated: false,
  };

  it("scopes the lookup to the caller's household and refuses another household's item", async () => {
    findFirstMock.mockResolvedValue(null);

    const result = await freezeItemAction("other-household-item");

    expect(findFirstMock).toHaveBeenCalledWith({ where: { id: "other-household-item", householdId: "household-1" } });
    expect(result).toEqual({ error: "Item not found" });
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("sets frozenAt, moves expiresAt 90 days out as an estimate and returns the previous values", async () => {
    findFirstMock.mockResolvedValue(fresh);
    updateManyMock.mockResolvedValue({ count: 1 });

    const result = await freezeItemAction("item-1");

    expect(result.error).toBeUndefined();
    const data = updateManyMock.mock.calls[0][0].data;
    expect(updateManyMock.mock.calls[0][0].where).toEqual({ id: "item-1", householdId: "household-1", frozenAt: null });
    expect(data.expiresAt.getTime()).toBe(data.frozenAt.getTime() + 90 * 24 * 60 * 60 * 1000);
    expect(data.expiresAtEstimated).toBe(true);
    expect(data.updatedByUserId).toBe("user-1");
    expect(result.previous).toEqual({ frozenAt: null, expiresAt: fresh.expiresAt, expiresAtEstimated: false });
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/inventory");
  });

  it("honours the item's own freezer window", async () => {
    findFirstMock.mockResolvedValue({ ...fresh, useWithinDaysFrozen: 30 });
    updateManyMock.mockResolvedValue({ count: 1 });

    await freezeItemAction("item-1");

    const data = updateManyMock.mock.calls[0][0].data;
    expect(data.expiresAt.getTime()).toBe(data.frozenAt.getTime() + 30 * 24 * 60 * 60 * 1000);
  });

  it("refuses an item that's already frozen", async () => {
    findFirstMock.mockResolvedValue({ ...fresh, frozenAt: new Date("2026-09-20T00:00:00Z") });

    const result = await freezeItemAction("item-1");

    expect(result.error).toBe("Item is already frozen");
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("refuses when a concurrent freeze lands between the read and the write", async () => {
    // The read sees an unfrozen item, but the guarded updateMany matches no
    // row because another click froze it first: same error, no revalidate.
    findFirstMock.mockResolvedValue(fresh);
    updateManyMock.mockResolvedValue({ count: 0 });

    const result = await freezeItemAction("item-1");

    expect(result).toEqual({ error: "Item is already frozen" });
    expect(updateManyMock.mock.calls[0][0].where).toEqual({ id: "item-1", householdId: "household-1", frozenAt: null });
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("refuses an item with no expiry date", async () => {
    findFirstMock.mockResolvedValue({ ...fresh, expiresAt: null });

    const result = await freezeItemAction("item-1");

    expect(result.error).toBe("Item has no expiry date to extend");
    expect(updateManyMock).not.toHaveBeenCalled();
  });
});

describe("undoFreezeItemAction (GAP-44)", () => {
  const markedFrozenAt = new Date("2026-09-25T10:00:00Z");
  const previous = { frozenAt: null, expiresAt: new Date("2030-01-01T00:00:00Z"), expiresAtEstimated: false };

  it("restores the previous expiry fields while the item still carries this click's frozenAt", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", frozenAt: new Date(markedFrozenAt) });
    updateMock.mockResolvedValue({});

    const result = await undoFreezeItemAction("item-1", markedFrozenAt, previous);

    expect(result).toEqual({});
    expect(findFirstMock).toHaveBeenCalledWith({ where: { id: "item-1", householdId: "household-1" } });
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: "item-1" },
      data: { ...previous, updatedByUserId: "user-1" },
    });
  });

  it("is a no-op when the item has moved on since", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", frozenAt: null });

    expect(await undoFreezeItemAction("item-1", markedFrozenAt, previous)).toEqual({});
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("refuses another household's item", async () => {
    findFirstMock.mockResolvedValue(null);

    expect(await undoFreezeItemAction("other-household-item", markedFrozenAt, previous)).toEqual({ error: "Item not found" });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed snapshot", async () => {
    const result = await undoFreezeItemAction("item-1", markedFrozenAt, {
      frozenAt: null,
      expiresAt: "2030-01-01" as unknown as Date,
      expiresAtEstimated: false,
    });

    expect(result).toEqual({ error: "Invalid input" });
    expect(findFirstMock).not.toHaveBeenCalled();
  });
});

describe("adjustQuantityAction", () => {
  it("returns 'Item not found' for an item belonging to another household (IDOR guard)", async () => {
    findFirstMock.mockResolvedValue(null);

    const result = await adjustQuantityAction("other-households-item", 1);

    expect(result.error).toBe("Item not found");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("floors the resulting quantity at zero rather than going negative", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", quantity: 2 });
    updateMock.mockResolvedValue({});

    await adjustQuantityAction("item-1", -10);

    expect(updateMock).toHaveBeenCalledWith({
      where: { id: "item-1" },
      data: { quantity: 0, updatedByUserId: "user-1" },
      select: { updatedAt: true },
    });
  });

  it("adds a positive delta normally", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", quantity: 2 });
    updateMock.mockResolvedValue({});

    await adjustQuantityAction("item-1", 3);

    expect(updateMock).toHaveBeenCalledWith({
      where: { id: "item-1" },
      data: { quantity: 5, everStocked: true, updatedByUserId: "user-1" },
      select: { updatedAt: true },
    });
  });

  // UX-124: the item page has its own stepper, which only shows the new
  // number if the save revalidates that page too.
  it("revalidates the item page as well as the list", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", quantity: 2 });
    updateMock.mockResolvedValue({});

    await adjustQuantityAction("item-1", 1);

    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/inventory/items/[id]", "page");
  });

  // UX-197: the quantity sheet saves through here, so a typed amount on a
  // stale row comes off the server's stock rather than zeroing it, and the
  // "marked as empty" Undo comes back only when the server really emptied it.
  describe("emptying Undo (UX-197)", () => {
    const updatedAt = new Date("2026-11-16T10:00:00Z");

    it("hands back an Undo snapshot, with the auto-added row, when the delta empties an in-stock item", async () => {
      findFirstMock.mockResolvedValue({ id: "item-1", quantity: 5, lowStockThreshold: 1 });
      updateMock.mockResolvedValue({ updatedAt });
      const autoAdded = { shoppingListItemId: "row-1", listId: "default-list", listName: "Next shop", itemName: "Milk" };
      addToDefaultListOnLowStockMock.mockResolvedValue(autoAdded);

      const result = await adjustQuantityAction("item-1", -5);

      expect(result).toEqual({
        autoAdded: [autoAdded],
        undo: { previousQuantity: 5, emptiedAt: updatedAt, shoppingListItemId: "row-1" },
      });
    });

    it("applies the delta to the server's amount on a stale row and offers no Undo", async () => {
      // The row showed 5; another member bought 4 more since.
      findFirstMock.mockResolvedValue({ id: "item-1", quantity: 9, lowStockThreshold: 1 });
      updateMock.mockResolvedValue({ updatedAt });
      addToDefaultListOnLowStockMock.mockResolvedValue(null);

      const result = await adjustQuantityAction("item-1", -5);

      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({ data: { quantity: 4, everStocked: true, updatedByUserId: "user-1" } }),
      );
      expect(result).toEqual({});
    });

    it("offers no Undo when the item was already at 0", async () => {
      findFirstMock.mockResolvedValue({ id: "item-1", quantity: 0, lowStockThreshold: 1 });
      updateMock.mockResolvedValue({ updatedAt });
      addToDefaultListOnLowStockMock.mockResolvedValue(null);

      expect(await adjustQuantityAction("item-1", -1)).toEqual({});
    });
  });
});

describe("markItemEmptyAction", () => {
  const emptiedAt = new Date("2026-11-16T10:00:00Z");

  it("returns 'Item not found' for an item belonging to another household (IDOR guard)", async () => {
    findFirstMock.mockResolvedValue(null);

    const result = await markItemEmptyAction("other-households-item", true);

    expect(result.error).toBe("Item not found");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("plain mark-empty leaves the list to the low-stock auto-add and hands back an Undo for both (UX-197)", async () => {
    const item = { id: "item-1", name: "Milk", quantity: 3, lowStockThreshold: 2 };
    findFirstMock.mockResolvedValue(item);
    updateMock.mockResolvedValue({ updatedAt: emptiedAt });
    const autoAdded = { shoppingListItemId: "row-1", listId: "default-list", listName: "Next shop", itemName: "Milk" };
    addToDefaultListOnLowStockMock.mockResolvedValue(autoAdded);

    const result = await markItemEmptyAction("item-1", false);

    expect(updateMock).toHaveBeenCalledWith({
      where: { id: "item-1" },
      data: { quantity: 0, updatedByUserId: "user-1" },
      select: { updatedAt: true },
    });
    expect(addToDefaultListOnLowStockMock).toHaveBeenCalledWith(expect.anything(), "household-1", "item-1", 3, 0);
    expect(addItemToDefaultListMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      listName: "Next shop",
      undo: { previousQuantity: 3, emptiedAt, shoppingListItemId: "row-1" },
    });
  });

  it("plain mark-empty still hands back an Undo for the amount when nothing was auto-added", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", name: "Milk", quantity: 1, lowStockThreshold: 2 });
    updateMock.mockResolvedValue({ updatedAt: emptiedAt });
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    const result = await markItemEmptyAction("item-1", false);

    expect(result).toEqual({ undo: { previousQuantity: 1, emptiedAt, shoppingListItemId: null } });
  });

  it("'& add to shopping list' targets the default list explicitly (AUTO-8), not the latest active list", async () => {
    const item = { id: "item-1", name: "Milk", quantity: 1, lowStockThreshold: 2 };
    findFirstMock.mockResolvedValue(item);
    updateMock.mockResolvedValue({ updatedAt: emptiedAt });
    addItemToDefaultListMock.mockResolvedValue({
      list: { id: "default-list", name: "Next shop" },
      created: { shoppingListItemId: "row-1" },
    });

    const result = await markItemEmptyAction("item-1", true);

    // Explicit request: added as a person's own row (not flagged
    // addedAutomatically), sized as if the item were at 0, and the
    // auto-add path isn't consulted at all.
    expect(addItemToDefaultListMock).toHaveBeenCalledWith(
      expect.anything(),
      "household-1",
      { ...item, quantity: 0 },
      false,
    );
    expect(addToDefaultListOnLowStockMock).not.toHaveBeenCalled();
    expect(shoppingListFindFirstMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      listName: "Next shop",
      undo: { previousQuantity: 1, emptiedAt, shoppingListItemId: "row-1" },
    });
  });

  it("still reports the default list when the item was already pending there, but never offers to remove that row", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", name: "Milk", quantity: 0, lowStockThreshold: 2 });
    updateMock.mockResolvedValue({ updatedAt: emptiedAt });
    addItemToDefaultListMock.mockResolvedValue({ list: { id: "default-list", name: "Next shop" }, created: null });

    const result = await markItemEmptyAction("item-1", true);

    expect(result).toEqual({
      listName: "Next shop",
      undo: { previousQuantity: 0, emptiedAt, shoppingListItemId: null },
    });
  });
});

describe("undoMarkItemEmptyAction (UX-197)", () => {
  const emptiedAt = new Date("2026-11-16T10:00:00Z");
  const snapshot = { previousQuantity: 6, emptiedAt, shoppingListItemId: "row-1" };

  it("puts the amount back, dismisses the out-of-stock alert and removes the row the emptying added", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", name: "Milk" });
    updateManyMock.mockResolvedValue({ count: 1 });
    shoppingListItemFindManyMock.mockResolvedValue([{ shoppingListId: "default-list" }]);
    shoppingListItemDeleteManyMock.mockResolvedValue({ count: 1 });

    const result = await undoMarkItemEmptyAction("item-1", snapshot);

    expect(result).toEqual({});
    expect(findFirstMock).toHaveBeenCalledWith({
      where: { id: "item-1", householdId: "household-1" },
      select: { id: true, name: true },
    });
    // Only while the item is exactly as the emptying left it.
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: "item-1", householdId: "household-1", quantity: 0, updatedAt: emptiedAt },
      data: { quantity: 6, everStocked: true, updatedByUserId: "user-1" },
    });
    expect(recordStockEventMock).toHaveBeenCalledWith(expect.anything(), {
      householdId: "household-1",
      itemId: "item-1",
      userId: "user-1",
      previousQuantity: 0,
      nextQuantity: 6,
      reason: "adjusted",
    });
    expect(notificationUpdateManyMock).toHaveBeenCalledWith({
      where: { householdId: "household-1", inventoryItemId: "item-1", kind: "OUT_OF_STOCK", dismissedAt: null },
      data: { dismissedAt: expect.any(Date) },
    });
    // Only that one unpurchased row of this item, on one of this household's lists.
    expect(shoppingListItemDeleteManyMock).toHaveBeenCalledWith({
      where: {
        id: "row-1",
        inventoryItemId: "item-1",
        purchased: false,
        shoppingList: { householdId: "household-1" },
      },
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/shopping-list/default-list");
  });

  it("leaves the list alone when the emptying added no row", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", name: "Milk" });
    updateManyMock.mockResolvedValue({ count: 1 });

    const result = await undoMarkItemEmptyAction("item-1", { ...snapshot, shoppingListItemId: null });

    expect(result).toEqual({});
    expect(shoppingListItemDeleteManyMock).not.toHaveBeenCalled();
  });

  it("refuses with a message once the item has changed since, and touches nothing else", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", name: "Milk" });
    // Restocked, edited or re-emptied since: the guarded update matches nothing.
    updateManyMock.mockResolvedValue({ count: 0 });

    const result = await undoMarkItemEmptyAction("item-1", snapshot);

    expect(result).toEqual({ error: "Milk has changed since, so the old amount wasn't put back" });
    expect(recordStockEventMock).not.toHaveBeenCalled();
    expect(notificationUpdateManyMock).not.toHaveBeenCalled();
    expect(shoppingListItemDeleteManyMock).not.toHaveBeenCalled();
  });

  it("refuses another household's item (tenancy)", async () => {
    findFirstMock.mockResolvedValue(null);

    const result = await undoMarkItemEmptyAction("other-household-item", snapshot);

    expect(result).toEqual({ error: "Item not found" });
    expect(findFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "other-household-item", householdId: "household-1" } }),
    );
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(shoppingListItemDeleteManyMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed snapshot", async () => {
    const result = await undoMarkItemEmptyAction("item-1", {
      previousQuantity: -1,
      emptiedAt: "2026-11-16" as unknown as Date,
      shoppingListItemId: null,
    });

    expect(result).toEqual({ error: "Invalid input" });
    expect(findFirstMock).not.toHaveBeenCalled();
  });
});

describe("low-stock auto-add from quantity changes (AUTO-8)", () => {
  const autoAdded = { shoppingListItemId: "row-1", listId: "default-list", listName: "Next shop", itemName: "Milk" };

  it("adjustQuantityAction passes the before/after quantity and returns the auto-added row", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", quantity: 3, lowStockThreshold: 3 });
    updateMock.mockResolvedValue({});
    addToDefaultListOnLowStockMock.mockResolvedValue(autoAdded);

    const result = await adjustQuantityAction("item-1", -1);

    expect(addToDefaultListOnLowStockMock).toHaveBeenCalledWith(expect.anything(), "household-1", "item-1", 3, 2);
    expect(result).toEqual({ autoAdded: [autoAdded] });
  });

  it("adjustQuantityAction returns a plain {} when nothing was auto-added", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", quantity: 3, lowStockThreshold: 1 });
    updateMock.mockResolvedValue({});
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    expect(await adjustQuantityAction("item-1", -1)).toEqual({});
  });

  it("updateInventoryItemAction checks the edit form's new quantity for a crossing", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", quantity: 5, lowStockThreshold: 2, unit: "l" });
    updateMock.mockResolvedValue({});
    addToDefaultListOnLowStockMock.mockResolvedValue(autoAdded);

    const result = await updateInventoryItemAction(
      {},
      formData({ itemId: "item-1", name: "Milk", category: "Dairy", quantity: "1", unit: "l", lowStockThreshold: "2" }),
    );

    expect(addToDefaultListOnLowStockMock).toHaveBeenCalledWith(expect.anything(), "household-1", "item-1", 5, 1);
    expect(result).toEqual({ autoAdded: [autoAdded] });
  });
});

describe("deleteInventoryItemAction", () => {
  it("scopes the delete to the caller's household (IDOR guard)", async () => {
    deleteManyMock.mockResolvedValue({ count: 0 });

    const result = await deleteInventoryItemAction("some-item");

    expect(result).toEqual({});
    expect(deleteManyMock).toHaveBeenCalledWith({
      where: { id: "some-item", householdId: "household-1" },
    });
  });
});

describe("auto-categorizing quick-add and bulk-add (AUTO-2)", () => {
  it("quick-add guesses a category when none is given", async () => {
    createMock.mockResolvedValue({});

    await quickAddInventoryItemAction({ name: "Mjölk" });

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ category: "Dairy & eggs" }) }),
    );
  });

  it("quick-add never passes the form-only neverExpires flag to Prisma", async () => {
    createMock.mockResolvedValue({});

    await quickAddInventoryItemAction({ name: "Mjölk" });

    expect(createMock.mock.calls[0][0].data).not.toHaveProperty("neverExpires");
  });

  it("quick-add keeps a category the user typed", async () => {
    createMock.mockResolvedValue({});

    await quickAddInventoryItemAction({ name: "Mjölk", category: "Kylskåp" });

    expect(findManyMock).not.toHaveBeenCalled();
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ category: "Kylskåp" }) }),
    );
  });

  it("bulk-add files each item on its own when there's no shared category", async () => {
    createManyMock.mockResolvedValue({ count: 3 });

    await bulkCreateInventoryItemsAction([
      { name: "Bananer" },
      { name: "Zoégas Skånerost", category: "Pantry basics" },
      { name: "AA batteries" },
    ]);

    const rows = createManyMock.mock.calls[0][0].data;
    expect(rows.map((row: { category: string }) => row.category)).toEqual([
      "Produce",
      "Pantry basics",
      "Uncategorized",
    ]);
    // The dedupe query doubles as the resolver's household memory — no second read.
    expect(findManyMock).toHaveBeenCalledTimes(1);
  });

  it("bulk-add applies a shared category to every item, over any guess or suggestion", async () => {
    createManyMock.mockResolvedValue({ count: 2 });

    await bulkCreateInventoryItemsAction([{ name: "Bananer" }, { name: "Milk", category: "Dairy & eggs" }], {
      category: "Skafferi",
    });

    const rows = createManyMock.mock.calls[0][0].data;
    expect(rows.map((row: { category: string }) => row.category)).toEqual(["Skafferi", "Skafferi"]);
  });

  // AUTO-7: a brand-new bulk-created row has no prior expiresAt to protect,
  // so it gets an estimate whenever its (guessed or shared) category has a
  // default shelf life — never for one that doesn't.
  it("bulk-add estimates an expiry for items whose category has a default shelf life", async () => {
    createManyMock.mockResolvedValue({ count: 3 });

    await bulkCreateInventoryItemsAction([
      { name: "Bananer" }, // guesses "Produce" (5 days)
      { name: "Zoégas Skånerost", category: "Pantry basics" }, // no default
      { name: "AA batteries" }, // falls back to "Uncategorized", no default
    ]);

    const rows = createManyMock.mock.calls[0][0].data;
    expect(rows[0].expiresAtEstimated).toBe(true);
    expect(rows[0].expiresAt).toBeInstanceOf(Date);
    expect(rows[1].expiresAtEstimated).toBeUndefined();
    expect(rows[2].expiresAtEstimated).toBeUndefined();
  });
});

describe("remembering a scanned barcode on create (AUTO-6)", () => {
  it("stores the form's scanned code on the new item, moving it off any other item first", async () => {
    createMock.mockResolvedValue({});

    await createInventoryItemAction({}, formData({ ...validItem, barcode: "036000291452" }));

    // 12-digit UPC-A is stored in its GTIN-13 form (normalizeBarcode).
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { householdId: "household-1", barcode: "0036000291452" },
      data: { barcode: null },
    });
    expect(createMock).toHaveBeenCalledWith({
      data: expect.objectContaining({ householdId: "household-1", name: "Flour", barcode: "0036000291452" }),
    });
  });

  it("ignores a barcode field that isn't barcode-shaped", async () => {
    createMock.mockResolvedValue({});

    await createInventoryItemAction({}, formData({ ...validItem, barcode: "not-a-code" }));

    expect(transactionMock).not.toHaveBeenCalled();
    expect(createMock.mock.calls[0][0].data).not.toHaveProperty("barcode");
  });

  it("bulk-add keeps each scanned row's code, once per code, and releases it from older items", async () => {
    createManyMock.mockResolvedValue({ count: 3 });

    await bulkCreateInventoryItemsAction([
      { name: "Milk", barcode: "7310865004703" },
      { name: "Oat milk", barcode: "7310865004703" },
      { name: "Bread" },
    ]);

    const rows = createManyMock.mock.calls[0][0].data;
    expect(rows.map((row: { barcode: string | null }) => row.barcode)).toEqual(["7310865004703", null, null]);
    expect(updateManyMock).toHaveBeenCalledTimes(1);
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { householdId: "household-1", barcode: "7310865004703" },
      data: { barcode: null },
    });
  });
});

describe("bulkUpdateFieldAction", () => {
  it("reads a bulk quantity typed with a decimal comma (UX-30), but leaves text fields as typed", async () => {
    updateManyMock.mockResolvedValue({ count: 1 });

    await bulkUpdateFieldAction(["item-1"], "quantity", "1,5");
    expect(updateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ quantity: 1.5 }) }),
    );

    updateManyMock.mockClear();
    await bulkUpdateFieldAction(["item-1"], "location", "Shelf 1,5");
    expect(updateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ location: "Shelf 1,5" }) }),
    );
  });

  it("scopes the update to the caller's household (IDOR guard)", async () => {
    updateManyMock.mockResolvedValue({ count: 2 });

    const result = await bulkUpdateFieldAction(["item-1", "item-2"], "location", "Fridge");

    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: { in: ["item-1", "item-2"] }, householdId: "household-1" },
      data: { location: "Fridge", updatedByUserId: "user-1" },
    });
    expect(result.updated).toBe(2);
  });

  // SEC-7: the id list comes straight from the client, so without a cap one
  // request can build an arbitrarily large `IN (…)` query. The cap clears
  // "select all" on any realistic pantry — 500 ids still go through.
  it("rejects more than 1000 ids but allows a whole large pantry", async () => {
    updateManyMock.mockResolvedValue({ count: 500 });
    const wholePantry = Array.from({ length: 500 }, (_, i) => `item-${i}`);
    expect(await bulkUpdateFieldAction(wholePantry, "location", "Fridge")).toEqual(
      expect.objectContaining({ updated: 500 }),
    );

    updateManyMock.mockClear();
    const ids = Array.from({ length: 1001 }, (_, i) => `item-${i}`);

    const result = await bulkUpdateFieldAction(ids, "location", "Fridge");

    expect(result.error).toBe("You can update at most 1000 items at once");
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("counts the cap after de-duplicating ids", async () => {
    updateManyMock.mockResolvedValue({ count: 1 });
    const ids = Array.from({ length: 1200 }, () => "item-1");

    const result = await bulkUpdateFieldAction(ids, "location", "Fridge");

    expect(result.error).toBeUndefined();
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: { in: ["item-1"] }, householdId: "household-1" },
      data: { location: "Fridge", updatedByUserId: "user-1" },
    });
  });

  it("sets an expiry date as a real date, and lifts a \"Doesn't expire\" opt-out", async () => {
    updateManyMock.mockResolvedValue({ count: 2 });

    const result = await bulkUpdateFieldAction(["item-1", "item-2"], "expiresAt", "2026-12-24");

    expect(result).toEqual(expect.objectContaining({ updated: 2, skipped: 0 }));
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: { in: ["item-1", "item-2"] }, householdId: "household-1" },
      data: { expiresAt: new Date("2026-12-24"), expiresAtEstimated: false, updatedByUserId: "user-1" },
    });
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: { in: ["item-1", "item-2"] }, householdId: "household-1", shelfLifeDays: -1 },
      data: { shelfLifeDays: null },
    });
  });

  it("clears the expiry date when the value is blank", async () => {
    updateManyMock.mockResolvedValue({ count: 1 });

    await bulkUpdateFieldAction(["item-1"], "expiresAt", "");

    expect(updateManyMock).toHaveBeenCalledTimes(1);
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: { in: ["item-1"] }, householdId: "household-1" },
      data: { expiresAt: null, expiresAtEstimated: false, updatedByUserId: "user-1" },
    });
  });

  // A5: "2026-02-31" and "2026-04-31" parse, rolled over into the next month.
  it.each(["24/12/2026", "2026-13-45", "soon", "2026-02-31", "2026-04-31", "2025-02-29"])("rejects the expiry value %s", async (value) => {
    const result = await bulkUpdateFieldAction(["item-1"], "expiresAt", value);

    expect(result.error).toBe("Invalid date");
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  // MATCH-6, as in the single-item form: a unit rename would rescale the
  // stock or conversions measured in the old unit. The guard sits in the
  // write's own `where`, so stock or a conversion saved after the read
  // still blocks the rename (no check-then-write race).
  it("guards a unit change in the write itself and counts what it refused", async () => {
    findManyMock.mockResolvedValueOnce([
      { id: "empty", unit: "pcs" },
      { id: "stocked", unit: "pcs" },
      { id: "converted", unit: "pcs" },
      // "gram" and "g" are the same unit: a spelling fix, allowed with stock.
      { id: "respelled", unit: "gram" },
    ]);
    updateManyMock.mockResolvedValue({ count: 2 });

    const result = await bulkUpdateFieldAction(["empty", "stocked", "converted", "respelled"], "unit", "g");

    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["empty", "stocked", "converted", "respelled"] }, householdId: "household-1" },
      }),
    );
    expect(updateManyMock).toHaveBeenCalledWith({
      where: {
        id: { in: ["empty", "stocked", "converted", "respelled"] },
        householdId: "household-1",
        OR: [
          { id: { in: ["respelled"] } },
          { id: { in: ["empty", "stocked", "converted"] }, quantity: { lte: 0 }, unitConversions: { none: {} } },
        ],
      },
      data: { unit: "g", updatedByUserId: "user-1" },
    });
    expect(result).toEqual(expect.objectContaining({ updated: 2, skipped: 2 }));
  });

  it("counts every item as skipped when the guarded write changes none", async () => {
    findManyMock.mockResolvedValueOnce([{ id: "stocked", unit: "pcs" }]);
    updateManyMock.mockResolvedValue({ count: 0 });

    const result = await bulkUpdateFieldAction(["stocked"], "unit", "kg");

    expect(result).toEqual(expect.objectContaining({ updated: 0, skipped: 1 }));
  });

  it("skips nothing for an id outside the household on a unit change", async () => {
    findManyMock.mockResolvedValueOnce([]);

    const result = await bulkUpdateFieldAction(["foreign"], "unit", "kg");

    expect(updateManyMock).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ updated: 0, skipped: 0 }));
  });
});

describe("bulkSetInventoryQuantitiesAction (PERF-15)", () => {
  const row = (id: string, quantity: number) => ({
    id,
    name: `Item ${id}`,
    unit: "pcs",
    quantity,
    lowStockThreshold: 1,
    lastKnownPrice: null,
  });

  // Every query the action can issue through the mocked client, so the count
  // below is the number of database round trips (the default-list helper is
  // mocked separately and asserted on its own).
  const queryCount = () =>
    findManyMock.mock.calls.length +
    updateMock.mock.calls.length +
    executeRawMock.mock.calls.length +
    notificationFindManyMock.mock.calls.length +
    notificationCreateManyMock.mock.calls.length +
    notificationFindFirstMock.mock.calls.length +
    notificationCreateMock.mock.calls.length;

  async function runBatch(size: number) {
    // Every item goes from 5 to 0: the most expensive path (out-of-stock
    // alert and auto-add for each).
    const ids = Array.from({ length: size }, (_, i) => `i${i}`);
    findManyMock.mockResolvedValue(ids.map((id) => row(id, 5)));
    vi.clearAllMocks();
    findManyMock.mockResolvedValue(ids.map((id) => row(id, 5)));
    notificationFindManyMock.mockResolvedValue([]);
    addToDefaultListOnLowStockBatchMock.mockResolvedValue([]);
    const result = await bulkSetInventoryQuantitiesAction(ids.map((itemId) => ({ itemId, quantity: 0 })));
    return { result, queries: queryCount() };
  }

  it("issues the same number of queries however many items are updated", async () => {
    const small = await runBatch(2);
    const large = await runBatch(300);

    expect(small.result.updated).toBe(2);
    expect(large.result.updated).toBe(300);
    expect(large.queries).toBe(small.queries);
    // Never one update per row.
    expect(updateMock).not.toHaveBeenCalled();
    expect(executeRawMock).toHaveBeenCalledTimes(1);
    expect(addToDefaultListOnLowStockBatchMock).toHaveBeenCalledTimes(1);
  });

  it("scopes the read to the household and skips ids that are not its items", async () => {
    findManyMock.mockResolvedValue([row("mine", 3)]);

    const result = await bulkSetInventoryQuantitiesAction([
      { itemId: "mine", quantity: 1 },
      { itemId: "someone-elses", quantity: 1 },
    ]);

    expect(findManyMock).toHaveBeenCalledWith({
      where: { householdId: "household-1", id: { in: ["mine", "someone-elses"] } },
    });
    expect(result.updated).toBe(1);
    // The write is also household-filtered and only carries the found id.
    const sqlArgs = executeRawMock.mock.calls[0].slice(1);
    expect(sqlArgs).toContain("household-1");
    expect(sqlArgs).toContainEqual(["mine"]);
  });

  it("sets one counted amount (GAP-69 stock check) for the session household, as a value not a delta", async () => {
    findManyMock.mockResolvedValue([row("flour", 2)]);

    const result = await bulkSetInventoryQuantitiesAction([{ itemId: "flour", quantity: 0.5 }]);

    expect(result.updated).toBe(1);
    expect(findManyMock).toHaveBeenCalledWith({ where: { householdId: "household-1", id: { in: ["flour"] } } });
    const sqlArgs = executeRawMock.mock.calls[0].slice(1);
    expect(sqlArgs).toContainEqual([0.5]);
    expect(sqlArgs).toContain("household-1");
  });

  it("creates one out-of-stock alert for each item that hit zero and none for the rest", async () => {
    findManyMock.mockResolvedValue([row("a", 2), row("b", 2), row("c", 0)]);
    notificationFindManyMock.mockResolvedValue([{ inventoryItemId: "b" }]);

    await bulkSetInventoryQuantitiesAction([
      { itemId: "a", quantity: 0 },
      { itemId: "b", quantity: 0 },
      { itemId: "c", quantity: 0 },
    ]);

    // b already has an undismissed alert, c was already out.
    expect(notificationCreateManyMock).toHaveBeenCalledWith({
      data: [{ householdId: "household-1", kind: "OUT_OF_STOCK", inventoryItemId: "a" }],
    });
  });

  it("returns what the batch auto-add put on the list", async () => {
    const added = { shoppingListItemId: "s1", listId: "l1", listName: "Next shop", itemName: "Item a" };
    findManyMock.mockResolvedValue([row("a", 2)]);
    addToDefaultListOnLowStockBatchMock.mockResolvedValue([added]);

    const result = await bulkSetInventoryQuantitiesAction([{ itemId: "a", quantity: 0 }]);

    expect(result).toEqual({ updated: 1, autoAdded: [added] });
  });

  it("rejects an empty batch without touching the database", async () => {
    const result = await bulkSetInventoryQuantitiesAction([]);
    expect(result.error).toBeDefined();
    expect(findManyMock).not.toHaveBeenCalled();
  });
});

describe("addInventoryItemsToShoppingListAction (UX-122)", () => {
  it("adds the household's items to the default list as the person's own rows and leaves stock alone", async () => {
    const a = { id: "item-1", name: "Spaghetti", quantity: 1, lowStockThreshold: 2 };
    const b = { id: "item-2", name: "Rice", quantity: 5, lowStockThreshold: 1 };
    findManyMock.mockResolvedValue([a, b]);
    addItemsToDefaultListMock.mockResolvedValue({ list: { id: "default-list", name: "Next shop" }, added: 1 });

    const result = await addInventoryItemsToShoppingListAction(["item-1", "item-2", "item-1"]);

    expect(findManyMock).toHaveBeenCalledWith({
      where: { id: { in: ["item-1", "item-2"] }, householdId: "household-1" },
    });
    expect(addItemsToDefaultListMock).toHaveBeenCalledTimes(1);
    expect(addItemsToDefaultListMock).toHaveBeenCalledWith(expect.anything(), "household-1", [a, b], false);
    expect(updateMock).not.toHaveBeenCalled();
    expect(result).toEqual({ listName: "Next shop", added: 1, alreadyOnList: 1 });
  });

  it("returns 'Item not found' when none of the ids are in this household (IDOR guard)", async () => {
    findManyMock.mockResolvedValue([]);

    const result = await addInventoryItemsToShoppingListAction(["other-households-item"]);

    expect(result.error).toBe("Item not found");
    expect(addItemsToDefaultListMock).not.toHaveBeenCalled();
  });

  it("rejects an empty selection", async () => {
    const result = await addInventoryItemsToShoppingListAction([]);

    expect(result.error).toBe("Item not found");
    expect(findManyMock).not.toHaveBeenCalled();
  });
});

// GAP-66: every quantity write records one history event for the *session*
// user (never an id from the client), under the session's household.
describe("stock history events (GAP-66)", () => {
  const event = (over: Record<string, unknown>) => ({
    householdId: "household-1",
    userId: "user-1",
    ...over,
  });

  it("+/- records 'used' for a decrease and 'restocked' for an increase", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", quantity: 3 });
    updateMock.mockResolvedValue({});

    await adjustQuantityAction("item-1", -1);
    await adjustQuantityAction("item-1", 2);

    expect(recordStockEventMock).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      event({ itemId: "item-1", previousQuantity: 3, nextQuantity: 2, reason: "used" }),
    );
    expect(recordStockEventMock).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      event({ itemId: "item-1", previousQuantity: 3, nextQuantity: 5, reason: "restocked" }),
    );
  });

  it("records nothing for an item that isn't this household's", async () => {
    findFirstMock.mockResolvedValue(null);

    await adjustQuantityAction("other-households-item", -1);

    expect(recordStockEventMock).not.toHaveBeenCalled();
  });

  it("the edit form records an 'adjusted' event with the new quantity", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", unit: "kg", quantity: 5 });
    unitConversionCountMock.mockResolvedValue(0);
    updateMock.mockResolvedValue({});

    await updateInventoryItemAction({}, formData({ ...validItem, itemId: "item-1" }));

    expect(recordStockEventMock).toHaveBeenCalledWith(
      expect.anything(),
      event({ itemId: "item-1", previousQuantity: 5, nextQuantity: 2, reason: "adjusted" }),
    );
  });

  it("mark-empty records a 'used' event down to zero", async () => {
    findFirstMock.mockResolvedValue({ id: "item-1", name: "Milk", quantity: 3, lowStockThreshold: 2 });
    updateMock.mockResolvedValue({});

    await markItemEmptyAction("item-1", false);

    expect(recordStockEventMock).toHaveBeenCalledWith(
      expect.anything(),
      event({ itemId: "item-1", previousQuantity: 3, nextQuantity: 0, reason: "used" }),
    );
  });

  it("a bulk quantity edit records one 'adjusted' event per household item", async () => {
    findManyMock.mockResolvedValue([
      { id: "item-1", quantity: 4, lowStockThreshold: 1 },
      { id: "item-2", quantity: 0, lowStockThreshold: 1 },
    ]);
    updateManyMock.mockResolvedValue({ count: 2 });

    await bulkUpdateFieldAction(["item-1", "item-2"], "quantity", "2");

    expect(recordStockEventsMock).toHaveBeenCalledWith(expect.anything(), [
      event({ itemId: "item-1", previousQuantity: 4, nextQuantity: 2, reason: "adjusted" }),
      event({ itemId: "item-2", previousQuantity: 0, nextQuantity: 2, reason: "adjusted" }),
    ]);
  });

  it("a counted stock-check batch records its events in one call", async () => {
    findManyMock.mockResolvedValue([{ id: "i1", name: "A", unit: "pcs", quantity: 5, lowStockThreshold: 1, lastKnownPrice: null }]);

    await bulkSetInventoryQuantitiesAction([{ itemId: "i1", quantity: 2 }]);

    expect(recordStockEventsMock).toHaveBeenCalledWith(expect.anything(), [
      event({ itemId: "i1", previousQuantity: 5, nextQuantity: 2, reason: "adjusted" }),
    ]);
  });
});
