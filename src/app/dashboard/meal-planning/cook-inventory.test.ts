// Tests previewCookedIngredientsForRecipe's fallback for unlinked
// ingredients (cook-inventory.ts): "Mark as cooked" counts one against an
// item only when the shared resolver (src/lib/item-resolve.ts) is
// confident, so a fuzzy look-alike never moves stock. Prisma is mocked — no
// database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { recipeFindManyMock, inventoryItemFindManyMock, itemAliasFindManyMock } = vi.hoisted(() => ({
  recipeFindManyMock: vi.fn(),
  inventoryItemFindManyMock: vi.fn(),
  itemAliasFindManyMock: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    recipe: { findMany: recipeFindManyMock },
    inventoryItem: { findMany: inventoryItemFindManyMock },
    itemAlias: { findMany: itemAliasFindManyMock },
  },
}));

// Pulled in through the low-stock notification helpers this module also
// exports; nothing here reaches them.
vi.mock("@/lib/i18n/get-dictionary", async () => {
  const { en } = await import("@/lib/i18n/dictionaries/en");
  return { getDictionary: vi.fn(async () => en) };
});

import { previewCookedIngredientsForRecipe } from "./cook-inventory";

const unlinked = (name: string, quantity: number, unit: string) => ({
  name,
  quantity,
  unit,
  note: null,
  untracked: false,
  inventoryItemId: null,
  inventoryItem: null,
});

beforeEach(() => {
  inventoryItemFindManyMock.mockResolvedValue([
    { id: "inv-egg", name: "Egg", quantity: 6, unit: "pcs", unitConversions: [] },
    { id: "inv-flour", name: "Vetemjöl", quantity: 1000, unit: "g", unitConversions: [] },
    { id: "inv-milk", name: "Mjölk", quantity: 2, unit: "l", unitConversions: [] },
  ]);
  itemAliasFindManyMock.mockResolvedValue([{ normalizedName: "vetemjöl special", inventoryItemId: "inv-flour" }]);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("previewCookedIngredientsForRecipe: unlinked ingredients", () => {
  it("deducts from a plural or aliased item, and drops a fuzzy look-alike", async () => {
    recipeFindManyMock.mockResolvedValue([
      {
        id: "r1",
        ingredients: [
          unlinked("eggs", 3, "pcs"),
          unlinked("Vetemjöl special (sifted)", 200, "g"),
          // "mjöl" (flour) only looks like Mjölk (milk).
          unlinked("mjöl", 1, "dl"),
        ],
        components: [],
      },
    ]);

    const rows = await previewCookedIngredientsForRecipe("household-1", "r1", 4, 4);

    expect(rows.map((row) => [row.inventoryItemId, row.requiredQuantity])).toEqual(
      expect.arrayContaining([
        ["inv-egg", 3],
        ["inv-flour", 200],
      ]),
    );
    expect(rows.some((row) => row.inventoryItemId === "inv-milk")).toBe(false);
    expect(inventoryItemFindManyMock).toHaveBeenCalledTimes(1);
    expect(inventoryItemFindManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: "household-1" } }));
    expect(itemAliasFindManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: "household-1" } }));
  });
});
