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

// The stock-change hooks have their own units; deductCookedIngredients only
// has to call them.
vi.mock("@/lib/inventory/stock-history", () => ({ recordStockEvent: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ recordOutOfStockTransition: vi.fn() }));
vi.mock("@/lib/shopping/default-list", () => ({ addToDefaultListOnLowStock: vi.fn(async () => null) }));

import {
  applyCookFixes,
  deductCookedIngredients,
  revertCookFixes,
  parseCookFixes,
  previewCookForRecipe,
  previewCookedIngredientsForRecipe,
} from "./cook-inventory";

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
  // A8: a plural fold over-generates ("cream" → Creamer), so with nobody
  // confirming it, it's not counted; the dialog offers it as the guess.
  it("deducts from an aliased item, and drops a plural fold and a fuzzy look-alike", async () => {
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

    expect(rows.map((row) => [row.inventoryItemId, row.requiredQuantity])).toEqual([["inv-flour", 200]]);
    expect(inventoryItemFindManyMock).toHaveBeenCalledTimes(1);
    expect(inventoryItemFindManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: "household-1" } }));
    expect(itemAliasFindManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: "household-1" } }));
  });
});

describe("previewCookForRecipe: Not counted", () => {
  it("lists an ingredient it can't count, with the resolver's guess and the items to pick from", async () => {
    recipeFindManyMock.mockResolvedValue([
      {
        id: "r1",
        ingredients: [
          { ...unlinked("eggs", 3, "pcs"), id: "ing-eggs" },
          { ...unlinked("mjöl", 1, "dl"), id: "ing-mjol" },
          { ...unlinked("saffron", 1, "pinch"), id: "ing-saffron" },
        ],
        components: [
          { componentRecipeId: "r2", quantity: 1 },
          { componentRecipeId: "r2", quantity: 1 },
        ],
      },
      // A sub-recipe used twice: its uncounted row sums into one.
      { id: "r2", ingredients: [{ ...unlinked("tahini", 2, "msk"), id: "ing-tahini" }], components: [] },
    ]);

    const preview = await previewCookForRecipe("household-1", "r1", 4, 4);

    expect(preview.items.map((row) => row.inventoryItemId)).toEqual([]);
    expect(preview.notCounted).toEqual([
      // "eggs" folds onto Egg and "mjöl" only looks like Mjölk: each offered
      // as the guess, never counted without the tap.
      { ingredientId: "ing-eggs", name: "eggs", quantity: 3, unit: "pcs", guessItemId: "inv-egg" },
      { ingredientId: "ing-mjol", name: "mjöl", quantity: 1, unit: "dl", guessItemId: "inv-milk" },
      { ingredientId: "ing-saffron", name: "saffron", quantity: 1, unit: "pinch", guessItemId: null },
      { ingredientId: "ing-tahini", name: "tahini", quantity: 4, unit: "msk", guessItemId: null },
    ]);
    expect(preview.pickerItems.map((item) => item.id)).toEqual(["inv-egg", "inv-milk", "inv-flour"]);
  });

  it("sends no picker when everything is counted", async () => {
    recipeFindManyMock.mockResolvedValue([
      { id: "r1", ingredients: [{ ...unlinked("Egg", 3, "pcs"), id: "ing-eggs" }], components: [] },
    ]);

    const preview = await previewCookForRecipe("household-1", "r1", 4, 4);

    expect(preview.notCounted).toEqual([]);
    expect(preview.pickerItems).toEqual([]);
  });
});

describe("parseCookFixes", () => {
  it("reads the dialog's fixes and drops malformed entries", () => {
    const fd = new FormData();
    fd.append("linkIngredientId", "ing-1");
    fd.append("linkItemId", "inv-1");
    fd.append("linkIngredientId", "ing-2");
    fd.append("linkItemId", "");
    fd.append("untrackIngredientId", "ing-3");
    fd.append("untrackIngredientId", " ");
    fd.append("rememberItemId", "inv-1");
    fd.append("rememberFromUnit", "dl");
    fd.append("rememberFactor", "0,5");
    fd.append("rememberItemId", "inv-2");
    fd.append("rememberFromUnit", "dl");
    fd.append("rememberFactor", "abc");

    expect(parseCookFixes(fd)).toEqual({
      links: [{ ingredientId: "ing-1", itemId: "inv-1" }],
      untracked: ["ing-3"],
      conversions: [{ itemId: "inv-1", fromUnit: "dl", factor: 0.5 }],
    });
  });
});

describe("applyCookFixes", () => {
  function txMock() {
    return {
      recipeIngredient: {
        findMany: vi.fn(async () => [
          { id: "ing-mjol", name: "mjöl", untracked: false, inventoryItemId: null },
          { id: "ing-water", name: "Water, cold", untracked: false, inventoryItemId: "inv-water" },
        ]),
        update: vi.fn(),
      },
      inventoryItem: {
        findMany: vi.fn(async () => [
          { id: "inv-flour", name: "Vetemjöl", unit: "g" },
          { id: "inv-garlic", name: "Garlic", unit: "pcs" },
        ]),
      },
      itemAlias: {
        upsert: vi.fn(),
        // "water cold" was already learned for an item; "mjöl" was new.
        findUnique: vi.fn(async ({ where }: { where: { householdId_normalizedName: { normalizedName: string } } }) =>
          where.householdId_normalizedName.normalizedName === "water cold" ? { inventoryItemId: "inv-water" } : null,
        ),
      },
      itemUnitConversion: { upsert: vi.fn(), findUnique: vi.fn(async () => null) },
    };
  }

  it("links, untracks and remembers only the household's rows, inside the transaction", async () => {
    const tx = txMock();

    await applyCookFixes(tx as never, "household-1", {
      links: [
        { ingredientId: "ing-mjol", itemId: "inv-flour" },
        // Not the household's ingredient, or not its item: skipped.
        { ingredientId: "ing-foreign", itemId: "inv-flour" },
        { ingredientId: "ing-mjol", itemId: "inv-foreign" },
      ],
      untracked: ["ing-water"],
      conversions: [
        { itemId: "inv-garlic", fromUnit: "tsk", factor: 2 },
        // g → kg is the generic table's job: nothing saved.
        { itemId: "inv-flour", fromUnit: "kg", factor: 1000 },
      ],
    });

    expect(tx.recipeIngredient.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["ing-mjol", "ing-foreign", "ing-water"] }, recipe: { householdId: "household-1" } },
      select: { id: true, name: true, untracked: true, inventoryItemId: true },
    });
    expect(tx.inventoryItem.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["inv-flour", "inv-foreign", "inv-garlic"] }, householdId: "household-1" },
      select: { id: true, name: true, unit: true },
    });
    expect(tx.recipeIngredient.update).toHaveBeenCalledTimes(2);
    expect(tx.recipeIngredient.update).toHaveBeenCalledWith({
      where: { id: "ing-mjol" },
      data: { inventoryItemId: "inv-flour", untracked: false },
    });
    expect(tx.recipeIngredient.update).toHaveBeenCalledWith({
      where: { id: "ing-water" },
      data: { untracked: true, inventoryItemId: null },
    });
    // The link teaches "mjöl" → Vetemjöl; Don't track remembers the name as untracked.
    expect(tx.itemAlias.upsert).toHaveBeenCalledWith({
      where: { householdId_normalizedName: { householdId: "household-1", normalizedName: "mjöl" } },
      create: { householdId: "household-1", normalizedName: "mjöl", inventoryItemId: "inv-flour" },
      update: { inventoryItemId: "inv-flour" },
    });
    expect(tx.itemAlias.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ inventoryItemId: null }) }),
    );
    expect(tx.itemUnitConversion.upsert).toHaveBeenCalledTimes(1);
    expect(tx.itemUnitConversion.upsert).toHaveBeenCalledWith({
      where: { inventoryItemId_fromUnit: { inventoryItemId: "inv-garlic", fromUnit: "tsp" } },
      create: { inventoryItemId: "inv-garlic", fromUnit: "tsp", factor: 2 },
      update: { factor: 2 },
    });
  });

  // A14: the cook's Undo puts every fix back, so applyCookFixes reports what
  // it changed with the values from before.
  it("returns each change with its earlier value, for Undo", async () => {
    const tx = txMock();

    const undo = await applyCookFixes(tx as never, "household-1", {
      links: [{ ingredientId: "ing-mjol", itemId: "inv-flour" }],
      untracked: ["ing-water"],
      conversions: [{ itemId: "inv-garlic", fromUnit: "tsk", factor: 2 }],
    });

    expect(undo).toEqual({
      ingredients: [
        { ingredientId: "ing-mjol", untracked: false, inventoryItemId: null },
        { ingredientId: "ing-water", untracked: false, inventoryItemId: "inv-water" },
      ],
      aliases: [
        { normalizedName: "mjöl", existed: false, inventoryItemId: null },
        { normalizedName: "water cold", existed: true, inventoryItemId: "inv-water" },
      ],
      conversions: [{ itemId: "inv-garlic", fromUnit: "tsp", factor: null }],
    });
  });

  it("reads nothing when there's nothing to fix", async () => {
    const tx = txMock();

    await applyCookFixes(tx as never, "household-1", { links: [], untracked: [], conversions: [] });

    expect(tx.recipeIngredient.findMany).not.toHaveBeenCalled();
    expect(tx.inventoryItem.findMany).not.toHaveBeenCalled();
  });
});

describe("deductCookedIngredients", () => {
  it("takes two rows for the same item off one after the other, not both off the stale read", async () => {
    const tx = {
      inventoryItem: {
        findMany: vi.fn(async () => [{ id: "inv-milk", quantity: 2 }]),
        update: vi.fn(),
      },
    };

    await deductCookedIngredients(tx as never, "household-1", "user-1", [
      { itemId: "inv-milk", quantity: 0.5 },
      { itemId: "inv-milk", quantity: 1 },
    ]);

    expect(tx.inventoryItem.update.mock.calls.map(([args]) => (args as { data: { quantity: number } }).data.quantity)).toEqual([
      1.5, 0.5,
    ]);
  });
});

describe("deductCookedIngredients → taken (A17)", () => {
  // Stock stops at 0, so with 1 in stock two rows of 1 take off 1 in all;
  // an Undo crediting the 2 that were posted would leave 2 behind.
  it("reports what actually came off each item, not what was posted", async () => {
    const tx = {
      inventoryItem: {
        findMany: vi.fn(async () => [
          { id: "inv-egg", quantity: 1 },
          { id: "inv-milk", quantity: 3 },
        ]),
        update: vi.fn(),
      },
    };
    const taken: { itemId: string; quantity: number }[] = [];

    await deductCookedIngredients(
      tx as never,
      "household-1",
      "user-1",
      [
        { itemId: "inv-egg", quantity: 1 },
        { itemId: "inv-egg", quantity: 1 },
        { itemId: "inv-milk", quantity: 0.5 },
      ],
      taken,
    );

    expect(taken).toEqual([
      { itemId: "inv-egg", quantity: 1 },
      { itemId: "inv-milk", quantity: 0.5 },
    ]);
  });
});

describe("revertCookFixes", () => {
  function txMock() {
    return {
      recipeIngredient: { findMany: vi.fn(async () => [{ id: "ing-water" }]), update: vi.fn() },
      inventoryItem: { findMany: vi.fn(async () => [{ id: "inv-water" }, { id: "inv-garlic" }]) },
      itemAlias: { upsert: vi.fn(), deleteMany: vi.fn() },
      itemUnitConversion: { upsert: vi.fn(), deleteMany: vi.fn() },
    };
  }

  // A14: an undone "Don't track" must not keep the ingredient out of every
  // later missing list, auto-add and cook.
  it("puts back the ingredient, the alias and the conversion the cook changed", async () => {
    const tx = txMock();

    await revertCookFixes(tx as never, "household-1", {
      ingredients: [
        { ingredientId: "ing-water", untracked: false, inventoryItemId: "inv-water" },
        // Not the household's ingredient: skipped.
        { ingredientId: "ing-foreign", untracked: false, inventoryItemId: null },
      ],
      aliases: [
        { normalizedName: "water", existed: true, inventoryItemId: "inv-water" },
        { normalizedName: "mjöl", existed: false, inventoryItemId: null },
        // An earlier target that isn't the household's: skipped.
        { normalizedName: "salt", existed: true, inventoryItemId: "inv-foreign" },
      ],
      conversions: [
        { itemId: "inv-garlic", fromUnit: "tsp", factor: null },
        { itemId: "inv-water", fromUnit: "glass", factor: 2.5 },
      ],
    });

    expect(tx.recipeIngredient.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["ing-water", "ing-foreign"] }, recipe: { householdId: "household-1" } },
      select: { id: true },
    });
    expect(tx.recipeIngredient.update).toHaveBeenCalledTimes(1);
    expect(tx.recipeIngredient.update).toHaveBeenCalledWith({
      where: { id: "ing-water" },
      data: { untracked: false, inventoryItemId: "inv-water" },
    });
    expect(tx.itemAlias.upsert).toHaveBeenCalledTimes(1);
    expect(tx.itemAlias.upsert).toHaveBeenCalledWith({
      where: { householdId_normalizedName: { householdId: "household-1", normalizedName: "water" } },
      create: { householdId: "household-1", normalizedName: "water", inventoryItemId: "inv-water" },
      update: { inventoryItemId: "inv-water" },
    });
    expect(tx.itemAlias.deleteMany).toHaveBeenCalledWith({ where: { householdId: "household-1", normalizedName: "mjöl" } });
    expect(tx.itemUnitConversion.deleteMany).toHaveBeenCalledWith({
      where: { inventoryItemId: "inv-garlic", fromUnit: "tsp" },
    });
    expect(tx.itemUnitConversion.upsert).toHaveBeenCalledWith({
      where: { inventoryItemId_fromUnit: { inventoryItemId: "inv-water", fromUnit: "glass" } },
      create: { inventoryItemId: "inv-water", fromUnit: "glass", factor: 2.5 },
      update: { factor: 2.5 },
    });
  });
});
