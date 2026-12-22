import { afterEach, describe, expect, it, vi } from "vitest";

const { groupByMock } = vi.hoisted(() => ({ groupByMock: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { shoppingListItem: { groupBy: groupByMock } } }));
const { getRecipeCostPurchases } = await import("./recipe-cost-purchases");

afterEach(() => {
  vi.clearAllMocks();
});

describe("getRecipeCostPurchases", () => {
  it("reads each distinct purchase once, scoped to the household, newest first", async () => {
    groupByMock.mockResolvedValue([]);
    await getRecipeCostPurchases("household-1", ["flour", "milk"]);
    expect(groupByMock).toHaveBeenCalledTimes(1);
    // The whole call, so a cap (take) or a key that splits the repeats
    // again fails here too.
    expect(groupByMock).toHaveBeenCalledWith({
      by: ["inventoryItemId", "quantity", "unit", "estimatedPrice"],
      where: {
        shoppingList: { householdId: "household-1" },
        inventoryItemId: { in: ["flour", "milk"] },
        purchased: true,
        estimatedPrice: { not: null },
      },
      orderBy: { _max: { createdAt: "desc" } },
    });
  });

  it("groups the lines by item, keeping the order the database returned", async () => {
    groupByMock.mockResolvedValue([
      { inventoryItemId: "flour", quantity: 1000, unit: "g", estimatedPrice: 40 },
      { inventoryItemId: "milk", quantity: 1, unit: "l", estimatedPrice: 15 },
      { inventoryItemId: "flour", quantity: 500, unit: "g", estimatedPrice: 24 },
    ]);
    const purchases = await getRecipeCostPurchases("household-1", ["flour", "milk"]);
    expect(purchases).toEqual(
      new Map([
        [
          "flour",
          [
            { quantity: 1000, unit: "g", price: 40 },
            { quantity: 500, unit: "g", price: 24 },
          ],
        ],
        ["milk", [{ quantity: 1, unit: "l", price: 15 }]],
      ]),
    );
  });

  it("asks the database nothing when no linked item has a price", async () => {
    expect(await getRecipeCostPurchases("household-1", [])).toEqual(new Map());
    expect(groupByMock).not.toHaveBeenCalled();
  });
});
