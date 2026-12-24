// Tests loadMissingIngredients' fallback for unlinked ingredients and custom
// meal lines (missing-for-range.ts): they go through the shared item
// resolver (src/lib/item-resolve.ts) and count against an item only on a
// confident hit. Prisma is mocked — no database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mealPlanEntryFindManyMock,
  mealPlanPickFindManyMock,
  recipeFindManyMock,
  inventoryItemFindManyMock,
  itemAliasFindManyMock,
} = vi.hoisted(() => ({
  mealPlanEntryFindManyMock: vi.fn(),
  mealPlanPickFindManyMock: vi.fn(),
  recipeFindManyMock: vi.fn(),
  inventoryItemFindManyMock: vi.fn(),
  itemAliasFindManyMock: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    mealPlanEntry: { findMany: mealPlanEntryFindManyMock },
    mealPlanPick: { findMany: mealPlanPickFindManyMock },
    recipe: { findMany: recipeFindManyMock },
    inventoryItem: { findMany: inventoryItemFindManyMock },
    itemAlias: { findMany: itemAliasFindManyMock },
  },
}));

import { loadMissingIngredients } from "./missing-for-range";

const range = { from: new Date("2026-01-05T00:00:00Z"), to: new Date("2026-01-12T00:00:00Z") };

const ingredient = (name: string, quantity: number, unit: string, linked?: { id: string; name: string; quantity: number }) => ({
  name,
  quantity,
  unit,
  note: null,
  untracked: false,
  inventoryItemId: linked?.id ?? null,
  inventoryItem: linked ? { ...linked, unit, unitConversions: [] } : null,
});

beforeEach(() => {
  mealPlanEntryFindManyMock.mockResolvedValue([]);
  mealPlanPickFindManyMock.mockResolvedValue([]);
  recipeFindManyMock.mockResolvedValue([]);
  inventoryItemFindManyMock.mockResolvedValue([]);
  itemAliasFindManyMock.mockResolvedValue([]);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("loadMissingIngredients: unlinked names", () => {
  // A8: with no UI to confirm it, a plural fold ("eggs" → Egg, but also
  // "cream" → Creamer) stays a name, like a fuzzy look-alike.
  it("counts an alias and a prep-noted name against the pantry, but not a plural fold or a fuzzy look-alike", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([
      { recipeId: "r1", freeformIngredients: null, portions: 4, recipe: { servings: 4 } },
      { recipeId: null, freeformIngredients: "6 eggs\n1 mjöl", portions: 4, recipe: null },
    ]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "r1",
        ingredients: [ingredient("Tomat (hackad)", 3, "pcs"), ingredient("Ägg", 3, "pcs")],
        components: [],
      },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "inv-egg", name: "Egg", quantity: 2, unit: "pcs", unitConversions: [] },
      { id: "inv-tomat", name: "Tomat", quantity: 1, unit: "pcs", unitConversions: [] },
      { id: "inv-milk", name: "Mjölk", quantity: 0, unit: "l", unitConversions: [] },
    ]);
    itemAliasFindManyMock.mockResolvedValue([{ normalizedName: "ägg", inventoryItemId: "inv-egg" }]);

    const { items } = await loadMissingIngredients("household-1", range);

    // "Ägg" (alias) needs Egg: 3 needed, 2 on hand. "eggs" stays a name.
    expect(items).toContainEqual(expect.objectContaining({ key: "inv-egg::pcs", name: "Egg", missingQuantity: 1 }));
    expect(items).toContainEqual(expect.objectContaining({ key: "name:eggs::pcs", name: "eggs", missingQuantity: 6 }));
    expect(items).toContainEqual(expect.objectContaining({ key: "inv-tomat::pcs", name: "Tomat", missingQuantity: 2 }));
    // "mjöl" (flour) only looks like Mjölk (milk): it stays a name.
    expect(items).toContainEqual(expect.objectContaining({ key: "name:mjöl::pcs", name: "mjöl" }));
    // One household-scoped read each, not one per row.
    expect(inventoryItemFindManyMock).toHaveBeenCalledTimes(1);
    expect(inventoryItemFindManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: "household-1" } }));
    expect(itemAliasFindManyMock).toHaveBeenCalledTimes(1);
    expect(itemAliasFindManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: "household-1" } }));
  });

  it("reads no inventory or aliases when every ingredient is linked", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([
      { recipeId: "r1", freeformIngredients: null, portions: 4, recipe: { servings: 4 } },
    ]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "r1",
        ingredients: [ingredient("Egg", 2, "pcs", { id: "inv-egg", name: "Egg", quantity: 0 })],
        components: [],
      },
    ]);

    const { items } = await loadMissingIngredients("household-1", range);

    expect(items).toEqual([expect.objectContaining({ key: "inv-egg::pcs", missingQuantity: 2 })]);
    expect(inventoryItemFindManyMock).not.toHaveBeenCalled();
    expect(itemAliasFindManyMock).not.toHaveBeenCalled();
  });
});

describe("loadMissingIngredients: week picks", () => {
  it("counts a custom pick's typed lines, unscaled and marked as picks only (GAP-99)", async () => {
    mealPlanPickFindManyMock.mockResolvedValue([
      { recipeId: null, freeformIngredients: "2 tortillas\nsalsa", portions: 8, recipe: null },
    ]);

    const { items } = await loadMissingIngredients("household-1", range);

    expect(items).toEqual([
      expect.objectContaining({ name: "salsa", missingQuantity: 1, fromPicksOnly: true }),
      expect.objectContaining({ name: "tortillas", missingQuantity: 2, fromPicksOnly: true }),
    ]);
    // One group per row, so the review doesn't head it "From custom meals" too.
    for (const item of items) expect(item).not.toHaveProperty("fromCustomOnly");
    // No recipe planned or picked, so no recipe graph is read.
    expect(recipeFindManyMock).not.toHaveBeenCalled();
  });

  it("lists a line a planned custom meal needs too under custom meals, summed", async () => {
    const tacos = { recipeId: null, freeformIngredients: "2 tortillas", portions: 4, recipe: null };
    mealPlanEntryFindManyMock.mockResolvedValue([tacos]);
    mealPlanPickFindManyMock.mockResolvedValue([tacos]);

    const { items } = await loadMissingIngredients("household-1", range);

    expect(items).toEqual([expect.objectContaining({ name: "tortillas", missingQuantity: 4, fromCustomOnly: true })]);
    expect(items[0]).not.toHaveProperty("fromPicksOnly");
  });
});
