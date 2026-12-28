// Tests loadPriceInsights (GAP-107) with Prisma mocked. The calculators have
// tests of their own; this pins what is read: every query is scoped to the
// household id it was given (the read-only view passes one that isn't the
// active household), over the windows Insights shows.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  priceFindMany: vi.fn(),
  itemFindMany: vi.fn(),
  listItemFindMany: vi.fn(),
  requireHousehold: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    priceHistory: { findMany: m.priceFindMany },
    inventoryItem: { findMany: m.itemFindMany },
    shoppingListItem: { findMany: m.listItemFindMany },
  },
}));
vi.mock("@/lib/session", () => ({ requireHousehold: m.requireHousehold }));

import { loadPriceInsights } from "./load-price-insights";

const now = new Date(2026, 11, 15, 12);

function purchase(id: string, store: string, price: number, date: Date, quantity = 1) {
  return { id: `${id}-${store}`, inventoryItemId: id, price, quantity, unit: "pcs", store, date, inventoryItem: { id, name: id } };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.priceFindMany.mockResolvedValue([]);
  m.itemFindMany.mockResolvedValue([]);
  m.listItemFindMany.mockResolvedValue([]);
});

describe("loadPriceInsights", () => {
  it("scopes every query to the household id it was given, never the session's", async () => {
    await loadPriceInsights("h-viewed", now);

    expect(m.priceFindMany.mock.calls.map(([arg]) => arg.where)).toEqual([
      { inventoryItem: { householdId: "h-viewed" }, date: { gte: new Date(2026, 0, 1) } },
    ]);
    expect(m.itemFindMany.mock.calls.map(([arg]) => arg.where)).toEqual([
      { householdId: "h-viewed", expiresAt: { gte: new Date(2026, 10, 1), lt: now } },
      { householdId: "h-viewed", quantity: { gt: 0 } },
    ]);
    expect(m.listItemFindMany.mock.calls.map(([arg]) => arg.where)).toEqual([
      {
        purchased: false,
        inventoryItemId: { not: null },
        shoppingList: { householdId: "h-viewed", status: "ACTIVE" },
      },
    ]);
    expect(m.requireHousehold).not.toHaveBeenCalled();
  });

  it("sums spending by line price, and compares stores and the basket by unit price", async () => {
    m.priceFindMany.mockResolvedValue([
      purchase("milk", "Coop", 20, new Date(2026, 10, 3)),
      purchase("bread", "Coop", 30, new Date(2026, 10, 3)),
      purchase("milk", "ICA", 30, new Date(2026, 11, 2), 2),
      purchase("bread", "ICA", 35, new Date(2026, 11, 2)),
    ]);
    m.listItemFindMany.mockResolvedValue([{ inventoryItemId: "milk" }, { inventoryItemId: "bread" }]);

    const insights = await loadPriceInsights("h1", now);

    expect(insights.monthlySpending).toEqual([
      { month: "2026-11", total: 50 },
      { month: "2026-12", total: 65 },
    ]);
    expect(insights.storeComparisons).toMatchObject([
      { id: "bread", cheapestStore: "Coop", cheapestPrice: 30 },
      { id: "milk", cheapestStore: "ICA", cheapestPrice: 15 },
    ]);
    // Two milks at every store, as on the last purchase.
    expect(insights.basketComparison).toEqual({
      itemCount: 2,
      stores: [
        { store: "ICA", total: 65, pricedCount: 2 },
        { store: "Coop", total: 70, pricedCount: 2 },
      ],
    });
  });

  it("splits what went past its date into this calendar month and last", async () => {
    const item = { quantity: 1, expiresAtEstimated: false, lastKnownPrice: 12, updatedAt: now };
    m.itemFindMany.mockImplementation(async ({ where }) =>
      where.expiresAt
        ? [
            { ...item, id: "a", name: "Ham", expiresAt: new Date(2026, 11, 10) },
            { ...item, id: "b", name: "Cream", expiresAt: new Date(2026, 10, 20) },
          ]
        : [{ quantity: 1, lastKnownPrice: 12 }, { quantity: 1, lastKnownPrice: null }],
    );

    const insights = await loadPriceInsights("h1", now);

    expect(insights.expiredThisMonth.items.map((i) => i.id)).toEqual(["a"]);
    expect(insights.expiredLastMonth.items.map((i) => i.id)).toEqual(["b"]);
    expect(insights.stockValue).toEqual({ value: 12, pricedCount: 1, unpricedCount: 1, inStockCount: 2 });
  });
});
