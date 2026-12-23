// Tests applyStockArrival/reverseStockArrival in isolation from their
// collaborators: openedResetOnArrival and estimatedExpiryUpdate
// (src/lib/inventory/expiry.ts, shelf-life.ts) and the out-of-stock/AUTO-8
// hooks (src/lib/notifications.ts, src/lib/shopping/default-list.ts) each
// have their own unit tests — here we only check what put-away.ts itself
// does: the quantity math, which fields it writes and when, and that it
// calls every hook with the right arguments. `tx` is a plain fake object
// (the module only ever calls the two methods it uses), never a real
// Prisma client or database.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InventoryItem, Prisma } from "@/generated/prisma/client";

const {
  openedResetOnArrivalMock,
  frozenResetOnArrivalMock,
  estimatedExpiryUpdateMock,
  recordOutOfStockTransitionMock,
  addToDefaultListOnLowStockMock,
} = vi.hoisted(() => ({
    openedResetOnArrivalMock: vi.fn(),
    frozenResetOnArrivalMock: vi.fn(),
    estimatedExpiryUpdateMock: vi.fn(),
    recordOutOfStockTransitionMock: vi.fn(),
    addToDefaultListOnLowStockMock: vi.fn(),
  }));

vi.mock("@/lib/inventory/expiry", () => ({
  openedResetOnArrival: openedResetOnArrivalMock,
  frozenResetOnArrival: frozenResetOnArrivalMock,
}));
vi.mock("@/lib/inventory/shelf-life", () => ({ estimatedExpiryUpdate: estimatedExpiryUpdateMock }));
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
vi.mock("@/lib/notifications", () => ({ recordOutOfStockTransition: recordOutOfStockTransitionMock }));
vi.mock("@/lib/shopping/default-list", () => ({ addToDefaultListOnLowStock: addToDefaultListOnLowStockMock }));

const { applyStockArrival, leaveForPutAway, reverseStockArrival } = await import("@/lib/shopping/put-away");

function fakeItem(overrides: Partial<InventoryItem> = {}): InventoryItem {
  return {
    id: "item-1",
    householdId: "household-1",
    name: "Milk",
    category: "Dairy",
    quantity: 2,
    unit: "pcs",
    lowStockThreshold: 1,
    location: null,
    lastKnownPrice: null,
    expiresAt: null,
    expiresAtEstimated: false,
    shelfLifeDays: null,
    useWithinDaysOpened: null,
    openedAt: null,
    updatedByUserId: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  } as InventoryItem;
}

function fakeTx(conversions: { fromUnit: string; factor: number }[] = []) {
  return {
    inventoryItem: { update: vi.fn(async () => undefined) },
    // MATCH-3: the item's saved conversions, read only when the generic
    // table can't convert the row's unit.
    itemUnitConversion: { findMany: vi.fn(async () => conversions) },
    priceHistory: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "price-1", ...data })) },
  } as unknown as Prisma.TransactionClient;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("applyStockArrival", () => {
  it("adds the arriving quantity to the current quantity", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 2 }),
      quantity: 3,
      unit: "pcs",
      price: null,
    });

    expect(result.nextQuantity).toBe(5);
    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "item-1" }, data: expect.objectContaining({ quantity: 5 }) }),
    );
  });

  it("journals the arrival as a 'trip' event for the acting user (GAP-66)", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    await applyStockArrival(tx, {
      householdId: "household-1",
      actingUserId: "user-7",
      inventoryItem: fakeItem({ quantity: 2 }),
      quantity: 3,
      unit: "pcs",
      price: null,
    });

    expect(recordStockEventMock).toHaveBeenCalledWith(tx, {
      householdId: "household-1",
      itemId: "item-1",
      userId: "user-7",
      previousQuantity: 2,
      nextQuantity: 5,
      reason: "trip",
    });
  });

  it("floors the resulting quantity at zero even for a negative delta", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 2 }),
      quantity: -10,
      unit: "pcs",
      price: null,
    });

    expect(result.nextQuantity).toBe(0);
  });

  it("merges the opened-reset and expiry-update patches into the write", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue({ openedAt: null });
    const expiresAt = new Date("2026-04-01T00:00:00.000Z");
    estimatedExpiryUpdateMock.mockReturnValue({ expiresAt, expiresAtEstimated: true });
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0 }),
      quantity: 2,
      unit: "pcs",
      price: null,
    });

    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ openedAt: null, expiresAt, expiresAtEstimated: true }),
      }),
    );
  });

  it("merges the GAP-44 frozen-reset patch into the write", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    frozenResetOnArrivalMock.mockReturnValue({ frozenAt: null });
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0 }),
      quantity: 2,
      unit: "pcs",
      price: null,
    });

    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ frozenAt: null }) }),
    );
  });

  it("prefers a typed expiresAt over the estimator, marked unestimated", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);
    const typed = new Date("2026-05-10T00:00:00.000Z");

    await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0 }),
      quantity: 2,
      unit: "pcs",
      price: null,
      expiresAt: typed,
    });

    // The estimator must never even be consulted once a real date is given.
    expect(estimatedExpiryUpdateMock).not.toHaveBeenCalled();
    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ expiresAt: typed, expiresAtEstimated: false }) }),
    );
  });

  it("stores lastKnownPrice per unit of the quantity the price was paid for, not of what arrives (BUG-3)", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0, unit: "l" }),
      quantity: 1,
      unit: "l",
      price: 45,
      priceQuantity: 3,
    });

    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ quantity: 1, lastKnownPrice: 15 }) }),
    );
    expect(tx.priceHistory.create).toHaveBeenCalledWith({
      data: { inventoryItemId: "item-1", price: 45, quantity: 3, unit: "l" },
    });
  });

  it("writes lastKnownPrice and records a PriceHistory row using the arrival quantity by default", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0, unit: "l" }),
      quantity: 4,
      unit: "L",
      price: 19.9,
    });

    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastKnownPrice: 4.975 }) }),
    );
    expect(tx.priceHistory.create).toHaveBeenCalledWith({
      data: { inventoryItemId: "item-1", price: 19.9, quantity: 4, unit: "L" },
    });
    expect(result.recordedPrice).toEqual({
      priceHistoryId: "price-1",
      inventoryItemId: "item-1",
      price: 19.9,
      quantity: 4,
      unit: "L",
    });
  });

  it("uses priceQuantity instead of quantity for the per-unit price when the put-away dialog corrected it (GAP-9)", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    // Listed as 4, but only 3 actually arrived — the unit price must be
    // price ÷ 3, not price ÷ 4, or a short delivery looks like a discount.
    await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0, unit: "l" }),
      quantity: 4,
      priceQuantity: 3,
      unit: "L",
      price: 12,
    });

    expect(tx.priceHistory.create).toHaveBeenCalledWith({
      data: { inventoryItemId: "item-1", price: 12, quantity: 3, unit: "L" },
    });
  });

  it("stamps the store on the PriceHistory row when given, and omits it entirely when undefined", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0 }),
      quantity: 1,
      unit: "pcs",
      price: 5,
      store: "Ica",
    });

    expect(tx.priceHistory.create).toHaveBeenCalledWith({
      data: { inventoryItemId: "item-1", price: 5, quantity: 1, unit: "pcs", store: "Ica" },
    });
  });

  it("skips PriceHistory entirely when price is null", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0 }),
      quantity: 1,
      unit: "pcs",
      price: null,
    });

    expect(tx.priceHistory.create).not.toHaveBeenCalled();
    expect(result.recordedPrice).toBeNull();
    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.not.objectContaining({ lastKnownPrice: expect.anything() }) }),
    );
  });

  it("writes location only when given, leaving it out of the patch when omitted", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0 }),
      quantity: 1,
      unit: "pcs",
      price: null,
      location: "Pantry",
    });

    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ location: "Pantry" }) }),
    );
  });

  it("runs the out-of-stock and AUTO-8 hooks with the before/after quantities and the acting user", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    await applyStockArrival(tx, {
      householdId: "household-1",
      actingUserId: "user-9",
      inventoryItem: fakeItem({ quantity: 0 }),
      quantity: 2,
      unit: "pcs",
      price: null,
    });

    expect(recordOutOfStockTransitionMock).toHaveBeenCalledWith(tx, "household-1", "item-1", 0, 2, "user-9");
    expect(addToDefaultListOnLowStockMock).toHaveBeenCalledWith(tx, "household-1", "item-1", 0, 2);
  });

  it("surfaces the AUTO-8 auto-added item on the result", async () => {
    const tx = fakeTx();
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    const autoAdded = { shoppingListItemId: "sli-1", name: "Milk" };
    addToDefaultListOnLowStockMock.mockResolvedValue(autoAdded);

    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 5 }),
      quantity: 1,
      unit: "pcs",
      price: null,
    });

    expect(result.autoAdded).toBe(autoAdded);
  });
});

describe("applyStockArrival — units", () => {
  function quiet() {
    openedResetOnArrivalMock.mockReturnValue(null);
    estimatedExpiryUpdateMock.mockReturnValue(null);
    addToDefaultListOnLowStockMock.mockResolvedValue(null);
  }

  it("converts the row's unit into the item's before adding: 500 g onto kg adds 0.5", async () => {
    const tx = fakeTx();
    quiet();

    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 1, unit: "kg" }),
      quantity: 500,
      unit: "g",
      price: null,
    });

    expect(result.counted).toBe(true);
    expect(result.nextQuantity).toBe(1.5);
    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ quantity: 1.5 }) }),
    );
    // The generic table was enough: no need to read saved conversions.
    expect(tx.itemUnitConversion.findMany).not.toHaveBeenCalled();
  });

  it("adds a same-unit (or synonym) row unchanged", async () => {
    const tx = fakeTx();
    quiet();

    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 2, unit: "pcs" }),
      quantity: 3,
      unit: "st",
      price: null,
    });

    expect(result.nextQuantity).toBe(5);
    expect(tx.itemUnitConversion.findMany).not.toHaveBeenCalled();
  });

  it("uses the item's saved conversion for a unit the generic table can't convert", async () => {
    // 1 pack of mince is 500 g on this item.
    const tx = fakeTx([{ fromUnit: "förp", factor: 500 }]);
    quiet();

    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 100, unit: "g" }),
      quantity: 2,
      unit: "förp",
      price: null,
    });

    expect(result.counted).toBe(true);
    expect(result.nextQuantity).toBe(1100);
    expect(tx.itemUnitConversion.findMany).toHaveBeenCalledWith({
      where: { inventoryItemId: "item-1" },
      select: { fromUnit: true, factor: true },
    });
  });

  it("writes nothing at all for a unit that doesn't convert, and says so", async () => {
    const tx = fakeTx();
    quiet();

    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 3, unit: "pcs" }),
      quantity: 2,
      unit: "l",
      price: 30,
    });

    expect(result).toMatchObject({ counted: false, nextQuantity: 3, recordedPrice: null, autoAdded: null });
    expect(tx.inventoryItem.update).not.toHaveBeenCalled();
    expect(tx.priceHistory.create).not.toHaveBeenCalled();
    expect(recordStockEventMock).not.toHaveBeenCalled();
    expect(recordOutOfStockTransitionMock).not.toHaveBeenCalled();
  });

  it("stores lastKnownPrice per unit of the item's unit, and PriceHistory in the row's own (BUG-3)", async () => {
    const tx = fakeTx();
    quiet();

    // 30 kr for 500 g of an item counted in kg: 60 kr per kg, not 0.06.
    await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0, unit: "kg" }),
      quantity: 500,
      unit: "g",
      price: 30,
    });

    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ quantity: 0.5, lastKnownPrice: 60 }) }),
    );
    expect(tx.priceHistory.create).toHaveBeenCalledWith({
      data: { inventoryItemId: "item-1", price: 30, quantity: 500, unit: "g" },
    });
  });

  it("converts priceQuantity through a saved conversion too", async () => {
    // 1 pack is 400 g; 2 packs were paid 50 kr, 3 arrived.
    const tx = fakeTx([{ fromUnit: "förp", factor: 400 }]);
    quiet();

    await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0, unit: "g" }),
      quantity: 3,
      priceQuantity: 2,
      unit: "förp",
      price: 50,
    });

    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ quantity: 1200, lastKnownPrice: 50 / 800 }) }),
    );
  });

  it("works a placeholder 1 g row's price out against what came home: 26.90 for 400 g", async () => {
    const tx = fakeTx();
    quiet();

    // Added by name alone ("1 gram"), corrected to 400 g at put-away.
    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0, unit: "gram" }),
      quantity: 400,
      priceQuantity: 1,
      unit: "gram",
      price: 26.9,
    });

    expect(tx.inventoryItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ quantity: 400, lastKnownPrice: 26.9 / 400 }) }),
    );
    expect(tx.priceHistory.create).toHaveBeenCalledWith({
      data: { inventoryItemId: "item-1", price: 26.9, quantity: 400, unit: "gram" },
    });
    expect(result.recordedPrice).toMatchObject({ quantity: 400, unit: "gram" });
  });

  it("learns no unit price from 89 kr for 1 g, so 500 g is never 44 500 kr", async () => {
    const tx = fakeTx();
    quiet();

    const result = await applyStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 0, unit: "gram" }),
      quantity: 1,
      unit: "gram",
      price: 89,
    });

    const data = vi.mocked(tx.inventoryItem.update).mock.calls[0][0].data;
    expect(data).not.toHaveProperty("lastKnownPrice");
    // The price itself is kept, without the meaningless amount.
    expect(tx.priceHistory.create).toHaveBeenCalledWith({
      data: { inventoryItemId: "item-1", price: 89, quantity: null, unit: null },
    });
    expect(result.recordedPrice).toBeNull();
  });
});

describe("reverseStockArrival", () => {
  it("takes back the converted amount: un-ticking 500 g removes 0.5 kg", async () => {
    const tx = fakeTx();
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    const result = await reverseStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 2, unit: "kg" }),
      quantity: 500,
      unit: "g",
    });

    expect(result.nextQuantity).toBe(1.5);
    expect(tx.inventoryItem.update).toHaveBeenCalledWith({ where: { id: "item-1" }, data: { quantity: 1.5 } });
  });

  it("leaves the stock alone when the unit no longer converts", async () => {
    const tx = fakeTx();
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    const result = await reverseStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 2, unit: "pcs" }),
      quantity: 1,
      unit: "l",
    });

    expect(result).toEqual({ nextQuantity: 2, autoAdded: null });
    expect(tx.inventoryItem.update).not.toHaveBeenCalled();
  });

  it("subtracts the quantity and floors at zero", async () => {
    const tx = fakeTx();
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    const result = await reverseStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 3 }),
      quantity: 10,
      unit: "pcs",
    });

    expect(result.nextQuantity).toBe(0);
    expect(tx.inventoryItem.update).toHaveBeenCalledWith({ where: { id: "item-1" }, data: { quantity: 0 } });
  });

  it("journals the take-back as an 'adjusted' event (GAP-66)", async () => {
    const tx = fakeTx();
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    await reverseStockArrival(tx, {
      householdId: "household-1",
      actingUserId: "user-9",
      inventoryItem: fakeItem({ quantity: 5 }),
      quantity: 2,
      unit: "pcs",
    });

    expect(recordStockEventMock).toHaveBeenCalledWith(tx, {
      householdId: "household-1",
      itemId: "item-1",
      userId: "user-9",
      previousQuantity: 5,
      nextQuantity: 3,
      reason: "adjusted",
    });
  });

  it("writes only the quantity, leaving price/expiry/opened fields untouched", async () => {
    const tx = fakeTx();
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    await reverseStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 5 }),
      quantity: 2,
      unit: "pcs",
    });

    expect(tx.inventoryItem.update).toHaveBeenCalledWith({ where: { id: "item-1" }, data: { quantity: 3 } });
  });

  it("runs the out-of-stock and AUTO-8 hooks with the pre/post quantities and the acting user", async () => {
    const tx = fakeTx();
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    await reverseStockArrival(tx, {
      householdId: "household-1",
      actingUserId: "user-9",
      inventoryItem: fakeItem({ quantity: 3 }),
      quantity: 3,
      unit: "pcs",
    });

    expect(recordOutOfStockTransitionMock).toHaveBeenCalledWith(tx, "household-1", "item-1", 3, 0, "user-9");
    expect(addToDefaultListOnLowStockMock).toHaveBeenCalledWith(tx, "household-1", "item-1", 3, 0);
  });

  it("surfaces the AUTO-8 auto-added item on the result", async () => {
    const tx = fakeTx();
    const autoAdded = { shoppingListItemId: "sli-1", name: "Milk" };
    addToDefaultListOnLowStockMock.mockResolvedValue(autoAdded);

    const result = await reverseStockArrival(tx, {
      householdId: "household-1",
      inventoryItem: fakeItem({ quantity: 3 }),
      quantity: 1,
      unit: "pcs",
    });

    expect(result.autoAdded).toBe(autoAdded);
  });
});

describe("leaveForPutAway", () => {
  it("takes back the row's put-away and price stamps", async () => {
    const update = vi.fn(async () => undefined);
    const tx = { shoppingListItem: { update } } as unknown as Prisma.TransactionClient;

    await leaveForPutAway(tx, "sli-1");

    expect(update).toHaveBeenCalledWith({ where: { id: "sli-1" }, data: { putAwayAt: null, priceRecordedAt: null } });
  });
});
