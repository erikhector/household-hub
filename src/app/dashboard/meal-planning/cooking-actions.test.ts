// Tests the module-private helpers plus every IDOR guard in
// src/app/dashboard/meal-planning/cooking-actions.ts, indirectly through the
// exported Server Actions. All I/O (Prisma, requireHousehold, next/cache,
// i18n) is mocked — no database call is made. See REQUIREMENTS.md's
// "Testing" section and the identical convention in
// src/lib/actions/household.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireHouseholdMock,
  inventoryItemFindManyMock,
  itemAliasFindManyMock,
  inventoryItemCreateManyAndReturnMock,
  inventoryItemUpdateMock,
  inventoryItemFindFirstMock,
  inventoryItemCreateMock,
  inventoryItemUpdateManyMock,
  inventoryItemDeleteManyMock,
  recipeFindManyMock,
  mealPlanEntryFindManyMock,
  mealPlanPickFindManyMock,
  mealPlanEntryFindFirstMock,
  mealPlanEntryUpdateMock,
  mealPlanEntryUpdateManyMock,
  recipeUpdateManyMock,
  shoppingListCreateMock,
  shoppingListFindFirstMock,
  shoppingListItemFindManyMock,
  shoppingListItemCreateManyMock,
  shoppingListItemUpdateManyMock,
  transactionMock,
  revalidatePathMock,
  addToDefaultListOnLowStockMock,
  preparedBatchCreateMock,
  preparedBatchDeleteManyMock,
  mealPlanEntryCountMock,
  householdMemberFindUniqueMock,
  recipeFindFirstMock,
  mealPlanUpsertMock,
  mealPlanEntryCreateMock,
  mealPlanEntryDeleteManyMock,
} = vi.hoisted(() => ({
  recipeFindFirstMock: vi.fn(),
  mealPlanUpsertMock: vi.fn(),
  mealPlanEntryCreateMock: vi.fn(),
  mealPlanEntryDeleteManyMock: vi.fn(async () => ({ count: 1 })),
  preparedBatchCreateMock: vi.fn(),
  preparedBatchDeleteManyMock: vi.fn(),
  mealPlanEntryCountMock: vi.fn(),
  householdMemberFindUniqueMock: vi.fn(),
  requireHouseholdMock: vi.fn(),
  inventoryItemFindManyMock: vi.fn(),
  itemAliasFindManyMock: vi.fn(async () => [] as { normalizedName: string; inventoryItemId: string | null }[]),
  inventoryItemCreateManyAndReturnMock: vi.fn(),
  inventoryItemUpdateMock: vi.fn(),
  inventoryItemFindFirstMock: vi.fn(),
  inventoryItemCreateMock: vi.fn(),
  inventoryItemUpdateManyMock: vi.fn(),
  inventoryItemDeleteManyMock: vi.fn(),
  recipeFindManyMock: vi.fn(),
  mealPlanEntryFindManyMock: vi.fn(),
  mealPlanPickFindManyMock: vi.fn(async () => [] as unknown[]),
  mealPlanEntryFindFirstMock: vi.fn(),
  mealPlanEntryUpdateMock: vi.fn(),
  // The cook's claim on the entry: won unless a test says otherwise.
  mealPlanEntryUpdateManyMock: vi.fn(async () => ({ count: 1 })),
  recipeUpdateManyMock: vi.fn(),
  shoppingListCreateMock: vi.fn(),
  shoppingListFindFirstMock: vi.fn(),
  // The preview's "already on a list" read (kitchen loop) finds nothing
  // unless a test says otherwise.
  shoppingListItemFindManyMock: vi.fn(async () => [] as unknown[]),
  shoppingListItemCreateManyMock: vi.fn(),
  shoppingListItemUpdateManyMock: vi.fn(async () => ({ count: 1 })),
  transactionMock: vi.fn(),
  revalidatePathMock: vi.fn(),
  addToDefaultListOnLowStockMock: vi.fn(),
}));

// The cook dialog's in-place fixes (applyCookFixes in cook-inventory.ts).
const recipeIngredientFindManyMock = vi.fn(async () => [] as unknown[]);
const recipeIngredientUpdateMock = vi.fn();
const txItemAliasUpsertMock = vi.fn();

const txClient = {
  recipeIngredient: { findMany: recipeIngredientFindManyMock, update: recipeIngredientUpdateMock },
  itemAlias: { upsert: txItemAliasUpsertMock, findUnique: vi.fn(async () => null), deleteMany: vi.fn() },
  itemUnitConversion: { findUnique: vi.fn(async () => null), upsert: vi.fn(), deleteMany: vi.fn() },
  inventoryItem: {
    findMany: inventoryItemFindManyMock,
    update: inventoryItemUpdateMock,
    findFirst: inventoryItemFindFirstMock,
    create: inventoryItemCreateMock,
    updateMany: inventoryItemUpdateManyMock,
    deleteMany: inventoryItemDeleteManyMock,
  },
  mealPlanEntry: {
    update: mealPlanEntryUpdateMock,
    updateMany: mealPlanEntryUpdateManyMock,
    count: mealPlanEntryCountMock,
  },
  recipe: { updateMany: recipeUpdateManyMock },
  preparedBatch: { create: preparedBatchCreateMock, deleteMany: preparedBatchDeleteManyMock },
  householdMember: { findUnique: householdMemberFindUniqueMock },
  // "Add missing" writes its new rows and top-ups in one transaction.
  shoppingListItem: { createMany: shoppingListItemCreateManyMock, updateMany: shoppingListItemUpdateManyMock },
};
transactionMock.mockImplementation(async (cb: (tx: typeof txClient) => unknown) => cb(txClient));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    inventoryItem: {
      findMany: inventoryItemFindManyMock,
      createManyAndReturn: inventoryItemCreateManyAndReturnMock,
    },
    itemAlias: { findMany: itemAliasFindManyMock },
    recipe: { findMany: recipeFindManyMock, findFirst: recipeFindFirstMock },
    mealPlan: { upsert: mealPlanUpsertMock },
    mealPlanEntry: {
      findFirst: mealPlanEntryFindFirstMock,
      findMany: mealPlanEntryFindManyMock,
      create: mealPlanEntryCreateMock,
      deleteMany: mealPlanEntryDeleteManyMock,
    },
    mealPlanPick: { findMany: mealPlanPickFindManyMock },
    shoppingList: { create: shoppingListCreateMock, findFirst: shoppingListFindFirstMock },
    shoppingListItem: { findMany: shoppingListItemFindManyMock, createMany: shoppingListItemCreateManyMock },
    $transaction: transactionMock,
  },
}));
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
      // The invalid-servings error (GAP-8) comes from the real English
      // strings.
      mealPlanning: en.mealPlanning,
      // Backs createCategoryResolver's dictionary tier (AUTO-2b).
      inventory: { uncategorized: "Uncategorized", autoCategories: en.inventory.autoCategories },
    })),
    getLocale: vi.fn(async () => "en"),
  };
});
vi.mock("@/lib/notifications", () => ({
  recordOutOfStockTransition: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: revalidatePathMock }));
// GAP-114: whose "today" an earlier day is measured against.
const { getTimeZoneMock } = vi.hoisted(() => ({ getTimeZoneMock: vi.fn(async () => "UTC") }));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: getTimeZoneMock }));
vi.mock("@/lib/shopping/default-list", () => ({
  addToDefaultListOnLowStock: addToDefaultListOnLowStockMock,
  revalidateAutoAdded: vi.fn(),
}));

const {
  previewMissingIngredientsAction,
  addMissingIngredientsToShoppingListAction,
  undoMarkMealEntryCookedAction,
  markMealEntryCookedAction,
  previewCookedRecipeAction,
  markRecipeCookedTodayAction,
  undoMarkRecipeCookedTodayAction,
} = await import("@/app/dashboard/meal-planning/cooking-actions");
const { NEW_SHOPPING_LIST_SENTINEL } = await import("@/app/dashboard/meal-planning/meal-types");
const { weekRange } = await import("@/app/dashboard/meal-planning/missing-ingredients");

function formData(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

const household = { id: "household-1" };

afterEach(() => {
  vi.clearAllMocks();
  requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
});
requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });

describe("previewMissingIngredientsAction", () => {
  it("rejects a malformed or over-long range without querying anything (GAP-32)", async () => {
    for (const range of [
      { from: "not-a-day", to: "2026-01-12" },
      { from: "2026-01-12", to: "2026-01-05" },
      { from: "2026-01-05", to: "2026-01-05" },
      // 32 days — one past MAX_MISSING_INGREDIENTS_RANGE_DAYS.
      { from: "2026-01-01", to: "2026-02-02" },
    ]) {
      expect(await previewMissingIngredientsAction(range)).toEqual({ error: "Invalid date range" });
    }
    // A bare week key (the pre-GAP-32 signature) from a stale client too.
    expect(
      await previewMissingIngredientsAction("2026-01-05" as unknown as { from: string; to: string }),
    ).toEqual({ error: "Invalid date range" });
    expect(mealPlanEntryFindManyMock).not.toHaveBeenCalled();
  });

  it("returns an empty list when nothing is planned in the range (never leaks another household's plan)", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    expect(result).toEqual({ items: [] });
    expect(mealPlanEntryFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ mealPlan: { householdId: "household-1" } }),
      }),
    );
  });

  it("scopes the default week to exactly that week's seven days, recipe entries only", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([]);

    await previewMissingIngredientsAction(weekRange("2026-01-05"));

    expect(mealPlanEntryFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          mealPlan: { householdId: "household-1" },
          date: {
            gte: new Date("2026-01-05T00:00:00.000Z"),
            lt: new Date("2026-01-12T00:00:00.000Z"),
          },
          // GAP-58: a custom meal counts only when it lists ingredients.
          OR: [{ recipeId: { not: null } }, { freeformIngredients: { not: null } }],
        },
      }),
    );
  });

  it("lists a custom meal's lines unscaled, matched to inventory by name, with blank lines dropped (GAP-58)", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([
      { recipeId: null, freeformIngredients: "2 tortillas\n\n  \nsalsa\nMilk", portions: 4, recipe: null },
      // Same line on another day adds up; portions scale nothing.
      { recipeId: null, freeformIngredients: "3 tortillas", portions: 8, recipe: null },
      { recipeId: null, freeformIngredients: null, portions: 4, recipe: null },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "inv-milk", name: "Milk", quantity: 5, unit: "pcs", unitConversions: [] },
    ]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    // Milk is on hand (5 >= 1), so only salsa and the tortillas are missing.
    expect(result).toEqual({
      items: [
        { key: "name:salsa::pcs", name: "salsa", unit: "pcs", missingQuantity: 1, unitMismatch: false, note: null, fromCustomOnly: true },
        { key: "name:tortillas::pcs", name: "tortillas", unit: "pcs", missingQuantity: 5, unitMismatch: false, note: null, fromCustomOnly: true },
      ],
    });
    // Household scope is the same entry query's MealPlan guard.
    expect(mealPlanEntryFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ mealPlan: { householdId: "household-1" } }),
      }),
    );
  });

  it("attaches what each active list already has pending for a linked row, oldest row per list (kitchen loop)", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([
      { recipeId: null, freeformIngredients: "2 l milk\nsalsa", portions: 4, recipe: null },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "inv-milk", name: "Milk", quantity: 0, unit: "l", unitConversions: [] },
    ]);
    shoppingListItemFindManyMock.mockResolvedValueOnce([
      { shoppingListId: "list-1", inventoryItemId: "inv-milk", quantity: 1, unit: "l" },
      { shoppingListId: "list-1", inventoryItemId: "inv-milk", quantity: 5, unit: "l" },
      { shoppingListId: "list-2", inventoryItemId: "inv-milk", quantity: 3, unit: "dl" },
    ]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    expect(shoppingListItemFindManyMock).toHaveBeenCalledWith({
      where: {
        purchased: false,
        inventoryItemId: { in: ["inv-milk"] },
        shoppingList: { householdId: "household-1", status: "ACTIVE" },
      },
      select: { shoppingListId: true, inventoryItemId: true, quantity: true, unit: true },
      orderBy: { createdAt: "asc" },
    });
    expect(result).toEqual({
      items: [
        expect.objectContaining({
          key: "inv-milk::l",
          onLists: [
            { listId: "list-1", quantity: 1, unit: "l" },
            { listId: "list-2", quantity: 3, unit: "dl" },
          ],
        }),
        // An unlinked row gets no hint.
        expect.not.objectContaining({ onLists: expect.anything() }),
      ],
    });
  });

  it("skips the pending read when no row is linked", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([
      { recipeId: null, freeformIngredients: "salsa", portions: 4, recipe: null },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([]);

    await previewMissingIngredientsAction(weekRange("2026-01-05"));

    expect(shoppingListItemFindManyMock).not.toHaveBeenCalled();
  });

  it("skips a recipe-less meal with no ingredients and ignores typed lines on a recipe entry (GAP-58)", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([
      { recipeId: null, freeformIngredients: null, portions: 4, recipe: null },
      { recipeId: "soup", freeformIngredients: "99 truffles", portions: 4, recipe: { servings: 4 } },
    ]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "soup",
        ingredients: [{ inventoryItemId: null, inventoryItem: null, name: "Carrot", unit: "kg", quantity: 1 }],
        components: [],
      },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    expect(result).toEqual({
      items: [{ key: "name:carrot::kg", name: "Carrot", unit: "kg", missingQuantity: 1, unitMismatch: false, note: null }],
    });
  });

  it("converts through saved item conversions, linked or matched by name, with no extra query per recipe (MATCH-3)", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([{ recipeId: "bread", portions: 4, recipe: { servings: 4 } }]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "bread",
        ingredients: [
          {
            inventoryItemId: "inv-flour",
            inventoryItem: {
              name: "Flour",
              quantity: 1,
              unit: "pcs",
              unitConversions: [{ fromUnit: "g", factor: 0.0005 }],
            },
            name: "Flour",
            unit: "g",
            quantity: 3000,
          },
          // Its item was deleted; the name fallback finds "Yeast".
          { inventoryItemId: null, inventoryItem: null, name: "Yeast", unit: "g", quantity: 50 },
        ],
        components: [],
      },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "inv-yeast", name: "Yeast", quantity: 1, unit: "pcs", unitConversions: [{ fromUnit: "g", factor: 0.04 }] },
    ]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    // 3000 g = 1.5 bags against 1 on hand; 50 g = 2 packs against 1.
    expect(result).toEqual({
      items: [
        { key: "inv-flour::pcs", name: "Flour", unit: "pcs", missingQuantity: 0.5, unitMismatch: false, note: null },
        { key: "inv-yeast::pcs", name: "Yeast", unit: "pcs", missingQuantity: 1, unitMismatch: false, note: null },
      ],
    });
    expect(recipeFindManyMock).toHaveBeenCalledTimes(1);
    expect(inventoryItemFindManyMock).toHaveBeenCalledWith({
      where: { householdId: "household-1" },
      include: { unitConversions: { select: { fromUnit: true, factor: true } } },
    });
  });

  it("spans several weeks' meal plans for a multi-week range and totals across them (GAP-32)", async () => {
    // Two weeks, one soup entry in each — the MealPlan rows differ, but the
    // date filter picks both up and the shortfall is summed once.
    mealPlanEntryFindManyMock.mockResolvedValue([
      { recipeId: "soup", portions: 4, recipe: { servings: 4 } },
      { recipeId: "soup", portions: 4, recipe: { servings: 4 } },
    ]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "soup",
        ingredients: [{ inventoryItemId: null, inventoryItem: null, name: "Carrot", unit: "kg", quantity: 1 }],
        components: [],
      },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction({ from: "2026-01-05", to: "2026-01-19" });

    expect(mealPlanEntryFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          mealPlan: { householdId: "household-1" },
          date: {
            gte: new Date("2026-01-05T00:00:00.000Z"),
            lt: new Date("2026-01-19T00:00:00.000Z"),
          },
        }),
      }),
    );
    expect(result).toEqual({
      items: [{ key: "name:carrot::kg", name: "Carrot", unit: "kg", missingQuantity: 2, unitMismatch: false, note: null }],
    });
  });

  it("counts picks of every week overlapping the range, scaled by portions, and marks pick-only rows", async () => {
    // Pasta is on a day; the curry is only picked (half a recipe). Onion is
    // needed by both, chicken by the pick alone.
    mealPlanEntryFindManyMock.mockResolvedValue([{ recipeId: "pasta", portions: 4, recipe: { servings: 4 } }]);
    mealPlanPickFindManyMock.mockResolvedValueOnce([{ recipeId: "curry", portions: 2, recipe: { servings: 4 } }]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "pasta",
        ingredients: [{ inventoryItemId: null, inventoryItem: null, name: "Onion", unit: "pcs", quantity: 1 }],
        components: [],
      },
      {
        id: "curry",
        ingredients: [
          { inventoryItemId: null, inventoryItem: null, name: "Onion", unit: "pcs", quantity: 2 },
          { inventoryItemId: null, inventoryItem: null, name: "Chicken", unit: "g", quantity: 800 },
        ],
        components: [],
      },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    // A plan overlaps [5 Jan, 12 Jan) when its week starts after 29 Dec
    // and before 12 Jan: only the week of 5 Jan.
    expect(mealPlanPickFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          mealPlan: {
            householdId: "household-1",
            weekStartDate: { gt: new Date("2025-12-29T00:00:00.000Z"), lt: new Date("2026-01-12T00:00:00.000Z") },
          },
          // GAP-99: a custom pick counts only when it lists ingredients.
          OR: [{ recipeId: { not: null } }, { freeformIngredients: { not: null } }],
        },
      }),
    );
    expect(result).toEqual({
      items: [
        {
          key: "name:chicken::g",
          name: "Chicken",
          unit: "g",
          missingQuantity: 400,
          unitMismatch: false,
          note: null,
          fromPicksOnly: true,
        },
        { key: "name:onion::pcs", name: "Onion", unit: "pcs", missingQuantity: 2, unitMismatch: false, note: null },
      ],
    });
  });

  it("accepts a range of exactly the 31-day cap", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction({ from: "2026-01-01", to: "2026-02-01" });

    expect(result).toEqual({ items: [] });
    expect(mealPlanEntryFindManyMock).toHaveBeenCalledTimes(1);
  });

  it("includes a sub-recipe's ingredients when diffing a planned recipe that uses one", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([{ recipeId: "lasagna", portions: 4, recipe: { servings: 4 } }]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "lasagna",
        ingredients: [],
        components: [{ componentRecipeId: "bolognese", quantity: 1 }],
      },
      {
        id: "bolognese",
        ingredients: [
          {
            inventoryItemId: null,
            inventoryItem: null,
            name: "Ground beef",
            unit: "kg",
            quantity: 0.5,
          },
        ],
        components: [],
      },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    expect(result).toEqual({
      items: [
        { key: "name:ground beef::kg", name: "Ground beef", unit: "kg", missingQuantity: 0.5, unitMismatch: false, note: null },
      ],
    });
  });

  it("never lists a Don't-track row as missing, but keeps a row whose item was deleted (MATCH-2)", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([{ recipeId: "bread", portions: 4, recipe: { servings: 4 } }]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "bread",
        ingredients: [
          { inventoryItemId: null, inventoryItem: null, untracked: true, name: "Vatten", unit: "dl", quantity: 3 },
          { inventoryItemId: null, inventoryItem: null, untracked: false, name: "Flour", unit: "g", quantity: 500 },
        ],
        components: [],
      },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    expect(result).toEqual({
      items: [{ key: "name:flour::g", name: "Flour", unit: "g", missingQuantity: 500, unitMismatch: false, note: null }],
    });
  });

  it("scales each entry's ingredients by its portions relative to the recipe's own servings, instead of always counting a full recipe per entry", async () => {
    // A 4-serving soup recipe planned twice in the week (e.g. dinner Thursday
    // and lunch Friday), 2 portions each — together that's exactly one batch
    // of the recipe, not two.
    mealPlanEntryFindManyMock.mockResolvedValue([
      { recipeId: "soup", portions: 2, recipe: { servings: 4 } },
      { recipeId: "soup", portions: 2, recipe: { servings: 4 } },
    ]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "soup",
        ingredients: [
          { inventoryItemId: null, inventoryItem: null, name: "Carrot", unit: "kg", quantity: 2 },
        ],
        components: [],
      },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    expect(result).toEqual({
      items: [{ key: "name:carrot::kg", name: "Carrot", unit: "kg", missingQuantity: 2, unitMismatch: false, note: null }],
    });
  });

  it("fetches the household's recipe graph once for the whole range, not once per entry (PERF-1)", async () => {
    // Three entries across three different recipes — before PERF-1 each one
    // called expandRecipeIngredients, and so re-ran recipe.findMany, on its
    // own. Loading the graph once and walking it per entry with
    // expandFromGraph must produce the identical totals at one query.
    mealPlanEntryFindManyMock.mockResolvedValue([
      { recipeId: "soup", portions: 4, recipe: { servings: 4 } },
      { recipeId: "lasagna", portions: 4, recipe: { servings: 4 } },
      { recipeId: "soup", portions: 4, recipe: { servings: 4 } },
    ]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "soup",
        ingredients: [{ inventoryItemId: null, inventoryItem: null, name: "Carrot", unit: "kg", quantity: 1 }],
        components: [],
      },
      {
        id: "lasagna",
        ingredients: [{ inventoryItemId: null, inventoryItem: null, name: "Pasta sheets", unit: "pcs", quantity: 12 }],
        components: [{ componentRecipeId: "bolognese", quantity: 1 }],
      },
      {
        id: "bolognese",
        ingredients: [{ inventoryItemId: null, inventoryItem: null, name: "Ground beef", unit: "kg", quantity: 0.5 }],
        components: [],
      },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    expect(recipeFindManyMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      items: [
        { key: "name:carrot::kg", name: "Carrot", unit: "kg", missingQuantity: 2, unitMismatch: false, note: null },
        { key: "name:ground beef::kg", name: "Ground beef", unit: "kg", missingQuantity: 0.5, unitMismatch: false, note: null },
        { key: "name:pasta sheets::pcs", name: "Pasta sheets", unit: "pcs", missingQuantity: 12, unitMismatch: false, note: null },
      ],
    });
  });

  it("scales up for a bigger crowd, and leaves a recipe with no usable servings count unscaled", async () => {
    // 6 portions of a 4-serving soup is 1.5 batches. The stew's servings of
    // 0 can't come from the recipe form (it validates ≥ 1), but if a row
    // ever holds one it must not zero out or blow up the shopping list, so
    // the recipe counts as written (portionsMultiplier's fallback).
    mealPlanEntryFindManyMock.mockResolvedValue([
      { recipeId: "soup", portions: 6, recipe: { servings: 4 } },
      { recipeId: "stew", portions: 2, recipe: { servings: 0 } },
    ]);
    recipeFindManyMock.mockResolvedValue([
      {
        id: "soup",
        ingredients: [{ inventoryItemId: null, inventoryItem: null, name: "Carrot", unit: "kg", quantity: 2 }],
        components: [],
      },
      {
        id: "stew",
        ingredients: [{ inventoryItemId: null, inventoryItem: null, name: "Potato", unit: "kg", quantity: 1 }],
        components: [],
      },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction(weekRange("2026-01-05"));

    expect(result).toEqual({
      items: [
        { key: "name:carrot::kg", name: "Carrot", unit: "kg", missingQuantity: 3, unitMismatch: false, note: null },
        { key: "name:potato::kg", name: "Potato", unit: "kg", missingQuantity: 1, unitMismatch: false, note: null },
      ],
    });
  });
});

describe("addMissingIngredientsToShoppingListAction", () => {
  it("requires at least one valid ingredient row", async () => {
    const result = await addMissingIngredientsToShoppingListAction(
      {},
      formData({ targetListId: "list-1" }),
    );
    expect(result.error).toBe("Select at least one ingredient to add");
  });

  // MAINT-6: the dialog shows `{ error }` inline; a throw would hit the boundary.
  it("returns a friendly error when the write fails", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([]);
    inventoryItemFindManyMock.mockResolvedValue([]);
    shoppingListItemCreateManyMock.mockRejectedValueOnce(new Error("connection reset"));
    const fd = formData({ targetListId: "list-1" });
    fd.append("itemName", "Carrot");
    fd.append("itemQuantity", "2");
    fd.append("itemUnit", "pcs");

    const result = await addMissingIngredientsToShoppingListAction({}, fd);

    expect(result.error).toBeTruthy();
    expect(result.error).not.toContain("connection reset");
  });

  // SEC-7: the rows are a raw FormData payload, so nothing but these caps
  // stops a client from posting an arbitrarily long or wide one.
  it("rejects more than 300 ingredient rows", async () => {
    const fd = formData({ targetListId: "list-1" });
    for (let i = 0; i < 301; i++) {
      fd.append("itemName", `Carrot ${i}`);
      fd.append("itemQuantity", "1");
      fd.append("itemUnit", "pcs");
    }

    const result = await addMissingIngredientsToShoppingListAction({}, fd);

    expect(result.error).toBe("Select at most 300 ingredients at once");
    expect(shoppingListItemCreateManyMock).not.toHaveBeenCalled();
  });

  it("drops a row with an over-long name or unit", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([]);
    inventoryItemFindManyMock.mockResolvedValue([]);
    shoppingListItemCreateManyMock.mockResolvedValue({});
    const fd = formData({ targetListId: "list-1" });
    fd.append("itemName", "C".repeat(121));
    fd.append("itemQuantity", "1");
    fd.append("itemUnit", "pcs");
    fd.append("itemName", "Kale");
    fd.append("itemQuantity", "1");
    fd.append("itemUnit", "u".repeat(21));
    fd.append("itemName", "Carrot");
    fd.append("itemQuantity", "2");
    fd.append("itemUnit", "pcs");

    const result = await addMissingIngredientsToShoppingListAction({}, fd);

    expect(result).toEqual({ listId: "list-1", addedCount: 1, toppedUpCount: 0 });
    expect(shoppingListItemCreateManyMock).toHaveBeenCalledWith({
      data: [expect.objectContaining({ name: "Carrot", quantity: 2 })],
    });
  });

  it("reports zero added when every row is already pending on the list (UX-91)", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([
      { id: "row-carrot", inventoryItemId: null, name: "carrot", quantity: 2, unit: "pcs", estimatedPrice: null },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([]);
    const fd = formData({ targetListId: "list-1" });
    fd.append("itemName", "Carrot");
    fd.append("itemQuantity", "2");
    fd.append("itemUnit", "pcs");

    const result = await addMissingIngredientsToShoppingListAction({}, fd);

    expect(result).toEqual({ listId: "list-1", addedCount: 0, toppedUpCount: 0 });
    expect(shoppingListItemCreateManyMock).not.toHaveBeenCalled();
  });

  it("returns 'Shopping list not found' for a list outside the caller's household (IDOR guard)", async () => {
    shoppingListFindFirstMock.mockResolvedValue(null);
    const fd = formData({ targetListId: "someone-elses-list" });
    fd.append("itemName", "Carrot");
    fd.append("itemQuantity", "2");
    fd.append("itemUnit", "pcs");

    const result = await addMissingIngredientsToShoppingListAction({}, fd);

    expect(result.error).toBe("Shopping list not found");
  });

  it("creates a new list scoped to the caller's household when targetListId is the 'new list' sentinel", async () => {
    shoppingListCreateMock.mockResolvedValue({ id: "new-list" });
    shoppingListItemFindManyMock.mockResolvedValue([]);
    inventoryItemFindManyMock.mockResolvedValue([]);
    shoppingListItemCreateManyMock.mockResolvedValue({});
    const fd = formData({ targetListId: NEW_SHOPPING_LIST_SENTINEL });
    fd.append("itemName", "Carrot");
    fd.append("itemQuantity", "2");
    fd.append("itemUnit", "pcs");

    const result = await addMissingIngredientsToShoppingListAction({}, fd);

    expect(result).toEqual({ listId: "new-list", addedCount: 1, toppedUpCount: 0 });
    expect(shoppingListCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ householdId: "household-1" }) }),
    );
  });

  // A1: lastKnownPrice is per one of the item's unit, so "300 g" of an item
  // counted in kg at 60 per kg is 18; a "1 pack" of an item counted in g
  // with its saved conversion (500 g) at 0.05 per g is 25.
  it("converts each row's unit into the item's for the default estimate", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([]);
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "inv-mince", name: "mince", unit: "kg", lastKnownPrice: 60, unitConversions: [] },
      { id: "inv-flour", name: "flour", unit: "g", lastKnownPrice: 0.05, unitConversions: [{ fromUnit: "pack", factor: 500 }] },
    ]);
    shoppingListItemCreateManyMock.mockResolvedValue({});
    const fd = formData({ targetListId: "list-1" });
    fd.append("itemName", "Mince");
    fd.append("itemQuantity", "300");
    fd.append("itemUnit", "g");
    fd.append("itemName", "Flour");
    fd.append("itemQuantity", "1");
    fd.append("itemUnit", "pack");

    await addMissingIngredientsToShoppingListAction({}, fd);

    expect(shoppingListItemCreateManyMock).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ inventoryItemId: "inv-mince", estimatedPrice: 18 }),
        expect.objectContaining({ inventoryItemId: "inv-flour", estimatedPrice: 25 }),
      ],
    });
  });

  it("links a known ingredient and leaves an unmatched one unlinked, never creating an inventory item (MATCH-1)", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([]);
    // "Carrot" exists (case-insensitive match); "Kale" doesn't.
    inventoryItemFindManyMock.mockResolvedValue([{ id: "inv-carrot", name: "carrot", unit: "pcs", lastKnownPrice: 4 }]);
    shoppingListItemCreateManyMock.mockResolvedValue({});
    const fd = formData({ targetListId: "list-1" });
    fd.append("itemName", "Carrot");
    fd.append("itemQuantity", "2");
    fd.append("itemUnit", "pcs");
    fd.append("itemName", "Kale");
    fd.append("itemQuantity", "1");
    fd.append("itemUnit", "pcs");

    const result = await addMissingIngredientsToShoppingListAction({}, fd);

    expect(result).toEqual({ listId: "list-1", addedCount: 2, toppedUpCount: 0 });
    // One household-scoped inventory fetch for every row, and no create.
    expect(inventoryItemFindManyMock).toHaveBeenCalledTimes(1);
    expect(inventoryItemFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { householdId: "household-1" } }),
    );
    expect(inventoryItemCreateManyAndReturnMock).not.toHaveBeenCalled();
    expect(shoppingListItemCreateManyMock).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ inventoryItemId: "inv-carrot", name: "Carrot", estimatedPrice: 8 }),
        expect.objectContaining({ inventoryItemId: null, name: "Kale" }),
      ],
    });
  });

  it("links a row through the household's learned alias (MATCH-5)", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([]);
    inventoryItemFindManyMock.mockResolvedValue([{ id: "inv-egg", name: "Egg", lastKnownPrice: null }]);
    itemAliasFindManyMock.mockResolvedValueOnce([{ normalizedName: "ägg", inventoryItemId: "inv-egg" }]);
    shoppingListItemCreateManyMock.mockResolvedValue({});
    const fd = formData({ targetListId: "list-1" });
    fd.append("itemName", "Ägg");
    fd.append("itemQuantity", "6");
    fd.append("itemUnit", "pcs");

    await addMissingIngredientsToShoppingListAction({}, fd);

    expect(itemAliasFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { householdId: "household-1" } }),
    );
    expect(shoppingListItemCreateManyMock).toHaveBeenCalledWith({
      data: [expect.objectContaining({ inventoryItemId: "inv-egg", name: "Ägg" })],
    });
  });

  it("doesn't add a second pending row for an item or unlinked name already on the list", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([
      { id: "row-carrot", inventoryItemId: "inv-carrot", name: "Carrot", quantity: 1, unit: "pcs", estimatedPrice: null },
      { id: "row-kale", inventoryItemId: null, name: "kale", quantity: 1, unit: "pcs", estimatedPrice: null },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "inv-carrot", name: "Carrot", unit: "pcs", lastKnownPrice: null, unitConversions: [] },
    ]);
    shoppingListItemCreateManyMock.mockResolvedValue({});
    const fd = formData({ targetListId: "list-1" });
    for (const name of ["Carrot", "Kale", "Leek", "leek"]) {
      fd.append("itemName", name);
      fd.append("itemQuantity", "1");
      fd.append("itemUnit", "pcs");
    }

    await addMissingIngredientsToShoppingListAction({}, fd);

    expect(shoppingListItemCreateManyMock).toHaveBeenCalledWith({
      data: [expect.objectContaining({ inventoryItemId: null, name: "Leek" })],
    });
    // The pending rows already cover the 1 asked for.
    expect(shoppingListItemUpdateManyMock).not.toHaveBeenCalled();
  });

  // Kitchen loop: a pending row is raised to the amount asked for, never
  // summed with it, so a second "Add missing" over the same plan can't
  // double what the first one put there.
  it("raises a pending row to the amount asked for when that's more, converting units, and counts it", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([
      { id: "row-cream", inventoryItemId: "inv-cream", name: "Cream", quantity: 2, unit: "dl", estimatedPrice: 10 },
      { id: "row-milk", inventoryItemId: "inv-milk", name: "Milk", quantity: 2, unit: "l", estimatedPrice: null },
      { id: "row-salt", inventoryItemId: "inv-salt", name: "Salt", quantity: 1, unit: "pcs", estimatedPrice: null },
      { id: "row-dill", inventoryItemId: null, name: "dill", quantity: 1, unit: "pcs", estimatedPrice: null },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "inv-cream", name: "Cream", unit: "dl", lastKnownPrice: null, unitConversions: [] },
      { id: "inv-milk", name: "Milk", unit: "l", lastKnownPrice: null, unitConversions: [] },
      { id: "inv-salt", name: "Salt", unit: "pcs", lastKnownPrice: null, unitConversions: [] },
    ]);
    const fd = formData({ targetListId: "list-1" });
    for (const [name, quantity, unit] of [
      ["Cream", "0.4", "l"], // 4 dl > 2 dl: raised
      ["Milk", "1", "l"], // 2 l pending already covers it
      ["Salt", "500", "g"], // g doesn't convert to pcs: left alone
      ["Dill", "2", "pcs"], // an unlinked name is raised the same way
    ]) {
      fd.append("itemName", name);
      fd.append("itemQuantity", quantity);
      fd.append("itemUnit", unit);
    }

    const result = await addMissingIngredientsToShoppingListAction({}, fd);

    expect(shoppingListItemCreateManyMock).not.toHaveBeenCalled();
    expect(shoppingListItemUpdateManyMock).toHaveBeenCalledTimes(2);
    // Scoped to the list, to still-pending rows and to a row still below
    // the target (a member may have raised it since); an estimate scales.
    expect(shoppingListItemUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "row-cream", shoppingListId: "list-1", purchased: false, quantity: { lt: 4 } },
      data: { quantity: 4, estimatedPrice: { multiply: 2 } },
    });
    expect(shoppingListItemUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "row-dill", shoppingListId: "list-1", purchased: false, quantity: { lt: 2 } },
      data: { quantity: 2 },
    });
    expect(result).toEqual({ listId: "list-1", addedCount: 0, toppedUpCount: 2 });
  });

  it("raises through the item's saved conversion, and doesn't count a row ticked off meanwhile", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([
      { id: "row-flour", inventoryItemId: "inv-flour", name: "Flour", quantity: 1, unit: "pcs", estimatedPrice: null },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "inv-flour", name: "Flour", unit: "pcs", lastKnownPrice: null, unitConversions: [{ fromUnit: "g", factor: 0.001 }] },
    ]);
    shoppingListItemUpdateManyMock.mockResolvedValueOnce({ count: 0 });
    const fd = formData({ targetListId: "list-1" });
    fd.append("itemName", "Flour");
    fd.append("itemQuantity", "2000");
    fd.append("itemUnit", "g");

    const result = await addMissingIngredientsToShoppingListAction({}, fd);

    expect(shoppingListItemUpdateManyMock).toHaveBeenCalledWith(expect.objectContaining({ data: { quantity: 2 } }));
    expect(result).toEqual({ listId: "list-1", addedCount: 0, toppedUpCount: 0 });
  });

  // A10: Home's one-tap button posts the plan's amounts, which nobody can
  // edit there, so a bad one can't fail the batch with an unfixable error.
  it("caps a too-large suggested amount and drops an unusable one when the amounts weren't editable", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([]);
    inventoryItemFindManyMock.mockResolvedValue([]);
    shoppingListItemCreateManyMock.mockResolvedValue({});
    const fd = formData({ targetListId: "list-1", quantitiesSuggested: "1" });
    for (const [name, quantity] of [
      ["Carrot", "2"],
      ["Rice", "2000000"],
      ["Milk", "0"],
    ]) {
      fd.append("itemName", name);
      fd.append("itemQuantity", quantity);
      fd.append("itemUnit", "pcs");
    }

    const result = await addMissingIngredientsToShoppingListAction({}, fd);

    expect(result.error).toBeUndefined();
    expect(shoppingListItemCreateManyMock).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ name: "Carrot", quantity: 2 }),
        expect.objectContaining({ name: "Rice", quantity: 1_000_000 }),
      ],
    });
  });

  it("takes an edited quantity, decimal comma included, and names a row whose quantity is invalid", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([]);
    inventoryItemFindManyMock.mockResolvedValue([]);
    shoppingListItemCreateManyMock.mockResolvedValue({});
    const ok = formData({ targetListId: "list-1" });
    ok.append("itemName", "Milk");
    ok.append("itemQuantity", "1,5");
    ok.append("itemUnit", "l");

    await addMissingIngredientsToShoppingListAction({}, ok);

    expect(shoppingListItemCreateManyMock).toHaveBeenCalledWith({
      data: [expect.objectContaining({ name: "Milk", quantity: 1.5, unit: "l" })],
    });

    for (const bad of ["0", "", "abc", "1000001", "-2"]) {
      shoppingListItemCreateManyMock.mockClear();
      const fd = formData({ targetListId: "list-1" });
      fd.append("itemName", "Carrot");
      fd.append("itemQuantity", "2");
      fd.append("itemUnit", "pcs");
      fd.append("itemName", "Milk");
      fd.append("itemQuantity", bad);
      fd.append("itemUnit", "l");

      const result = await addMissingIngredientsToShoppingListAction({}, fd);

      expect(result.error).toBe("Check the amount for Milk: enter a number greater than 0");
      expect(shoppingListItemCreateManyMock).not.toHaveBeenCalled();
    }
  });

  // GAP-62: the note rides along as the row's own note.
  it("copies an ingredient's note onto the row, trimmed and cut to 200 characters, and keeps a blank one null", async () => {
    shoppingListFindFirstMock.mockResolvedValue({ id: "list-1" });
    shoppingListItemFindManyMock.mockResolvedValue([]);
    inventoryItemFindManyMock.mockResolvedValue([]);
    shoppingListItemCreateManyMock.mockResolvedValue({});
    const fd = formData({ targetListId: "list-1" });
    for (const [name, note] of [
      ["Butter", "  unsalted  "],
      ["Banana", "n".repeat(250)],
      ["Leek", ""],
    ]) {
      fd.append("itemName", name);
      fd.append("itemQuantity", "1");
      fd.append("itemUnit", "pcs");
      fd.append("itemNote", note);
    }

    await addMissingIngredientsToShoppingListAction({}, fd);

    expect(shoppingListItemCreateManyMock).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ name: "Butter", note: "unsalted" }),
        expect.objectContaining({ name: "Banana", note: "n".repeat(200) }),
        expect.objectContaining({ name: "Leek", note: null }),
      ],
    });
  });
});

describe("undoMarkMealEntryCookedAction", () => {
  it("returns 'Meal not found' for an entry outside the caller's household (IDOR guard)", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue(null);

    const result = await undoMarkMealEntryCookedAction("someone-elses-entry", [
      { itemId: "inv-1", quantity: 2 },
    ]);

    expect(result).toEqual({ error: "Meal not found" });
    expect(mealPlanEntryFindFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "someone-elses-entry", mealPlan: { householdId: "household-1" } }),
      }),
    );
  });

  it("is a no-op when the entry was already undone (stale/double-clicked toast action)", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-1", consumedAt: null });

    const result = await undoMarkMealEntryCookedAction("entry-1", [{ itemId: "inv-1", quantity: 2 }]);

    expect(result).toEqual({});
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("credits inventory back by the submitted quantities and clears consumedAt", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-1", consumedAt: new Date() });
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "inv-1", quantity: 3, lowStockThreshold: 1 },
    ]);
    inventoryItemUpdateMock.mockResolvedValue({});
    mealPlanEntryUpdateMock.mockResolvedValue({});

    const result = await undoMarkMealEntryCookedAction("entry-1", [{ itemId: "inv-1", quantity: 2 }]);

    expect(result).toEqual({});
    expect(inventoryItemUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "inv-1" }, data: expect.objectContaining({ quantity: 5 }) }),
    );
    expect(mealPlanEntryUpdateMock).toHaveBeenCalledWith({
      where: { id: "entry-1" },
      data: { consumedAt: null },
    });
  });

  it("silently skips a row whose inventory item isn't in this household (IDOR guard)", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-1", consumedAt: new Date() });
    inventoryItemFindManyMock.mockResolvedValue([]); // findMany is itself householdId-scoped
    mealPlanEntryUpdateMock.mockResolvedValue({});

    const result = await undoMarkMealEntryCookedAction("entry-1", [
      { itemId: "someone-elses-item", quantity: 2 },
    ]);

    expect(result).toEqual({});
    expect(inventoryItemUpdateMock).not.toHaveBeenCalled();
    expect(mealPlanEntryUpdateMock).toHaveBeenCalled();
  });
});

describe("markMealEntryCookedAction → two cooks at once", () => {
  // Both read the entry as uncooked before either writes (a double tap, or
  // an assistant retrying cook_meal after a lost response). The claim
  // inside the transaction lets exactly one through: the database's row
  // lock makes the second updateMany wait and then match nothing, which
  // this mock plays out in order.
  const uncooked = {
    id: "entry-1",
    recipeId: "recipe-1",
    portions: 2,
    consumedAt: null,
    preparedBatchId: null,
    recipe: { servings: 2 },
  };
  function cookForm() {
    const fd = new FormData();
    fd.set("entryId", "entry-1");
    fd.set("leftoverServings", "2");
    fd.append("itemId", "inv-1");
    fd.append("itemQuantity", "3");
    return fd;
  }

  it("deducts once and answers the loser as already cooked", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue(uncooked);
    inventoryItemFindManyMock.mockResolvedValue([{ id: "inv-1", quantity: 5, lowStockThreshold: null }]);
    preparedBatchCreateMock.mockResolvedValue({ id: "batch-1" });
    let claimed = false;
    mealPlanEntryUpdateManyMock.mockImplementation(async () => {
      await Promise.resolve();
      if (claimed) return { count: 0 };
      claimed = true;
      return { count: 1 };
    });

    try {
      const results = await Promise.all([
        markMealEntryCookedAction({}, cookForm()),
        markMealEntryCookedAction({}, cookForm()),
      ]);

      expect(results).toContainEqual({ alreadyCooked: true });
      expect(results).toContainEqual(
        expect.objectContaining({
          undo: { taken: [{ itemId: "inv-1", quantity: 3 }] },
          leftovers: { batchId: "batch-1" },
        }),
      );
      expect(mealPlanEntryUpdateManyMock).toHaveBeenCalledTimes(2);
      for (const [args] of mealPlanEntryUpdateManyMock.mock.calls as unknown as [{ where: object }][]) {
        expect(args.where).toEqual({ id: "entry-1", consumedAt: null });
      }
      expect(inventoryItemFindManyMock).toHaveBeenCalledTimes(1);
      expect(preparedBatchCreateMock).toHaveBeenCalledTimes(1);
      expect(recipeUpdateManyMock).toHaveBeenCalledTimes(1);
      // The claim is the cook's only write to consumedAt.
      expect(mealPlanEntryUpdateMock).not.toHaveBeenCalled();
    } finally {
      mealPlanEntryUpdateManyMock.mockImplementation(async () => ({ count: 1 }));
    }
  });

  it("writes nothing when the claim is lost", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue(uncooked);
    mealPlanEntryUpdateManyMock.mockResolvedValueOnce({ count: 0 });

    expect(await markMealEntryCookedAction({}, cookForm())).toEqual({ alreadyCooked: true });
    expect(inventoryItemFindManyMock).not.toHaveBeenCalled();
    expect(inventoryItemUpdateMock).not.toHaveBeenCalled();
    expect(preparedBatchCreateMock).not.toHaveBeenCalled();
    expect(recipeUpdateManyMock).not.toHaveBeenCalled();
    // The page that lost still shows the meal as uncooked.
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/meal-planning");
  });
});

describe("markMealEntryCookedAction → low-stock auto-add (AUTO-8)", () => {
  it("runs the auto-add for each decremented item inside the transaction and returns what it added", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({
      id: "entry-1",
      recipeId: "recipe-1",
      portions: 2,
      consumedAt: null,
      recipe: { servings: 2 },
    });
    inventoryItemFindManyMock.mockResolvedValue([{ id: "inv-1", quantity: 5, lowStockThreshold: 3 }]);
    const autoAdded = { shoppingListItemId: "row-1", listId: "default", listName: "Next shop", itemName: "Eggs" };
    addToDefaultListOnLowStockMock.mockResolvedValueOnce(autoAdded);

    const fd = new FormData();
    fd.set("entryId", "entry-1");
    fd.append("itemId", "inv-1");
    fd.append("itemQuantity", "3");
    const result = await markMealEntryCookedAction({}, fd);

    expect(addToDefaultListOnLowStockMock).toHaveBeenCalledWith(txClient, "household-1", "inv-1", 5, 2);
    expect(result).toEqual({ autoAdded: [autoAdded], undo: { taken: [{ itemId: "inv-1", quantity: 3 }] } });
  });
});

describe("markMealEntryCookedAction → Not counted fixes", () => {
  it("links a Not counted ingredient for next time and takes it off in the same cook", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({
      id: "entry-1",
      recipeId: "recipe-1",
      portions: 2,
      consumedAt: null,
      recipe: { servings: 2 },
    });
    recipeIngredientFindManyMock.mockResolvedValueOnce([
      { id: "ing-garlic", name: "vitlök", untracked: false, inventoryItemId: null },
    ]);
    inventoryItemFindManyMock.mockResolvedValue([{ id: "inv-garlic", name: "Garlic", unit: "pcs", quantity: 5 }]);

    const fd = new FormData();
    fd.set("entryId", "entry-1");
    fd.append("linkIngredientId", "ing-garlic");
    fd.append("linkItemId", "inv-garlic");
    fd.append("itemId", "inv-garlic");
    fd.append("itemQuantity", "2");
    const result = await markMealEntryCookedAction({}, fd);

    // A14: the link and the alias it taught come back for Undo.
    expect(result).toEqual({
      undo: {
        taken: [{ itemId: "inv-garlic", quantity: 2 }],
        fixes: {
          ingredients: [{ ingredientId: "ing-garlic", untracked: false, inventoryItemId: null }],
          aliases: [{ normalizedName: "vitlök", existed: false, inventoryItemId: null }],
          conversions: [],
        },
      },
    });
    expect(recipeIngredientFindManyMock).toHaveBeenCalledWith({
      where: { id: { in: ["ing-garlic"] }, recipe: { householdId: "household-1" } },
      select: { id: true, name: true, untracked: true, inventoryItemId: true },
    });
    expect(recipeIngredientUpdateMock).toHaveBeenCalledWith({
      where: { id: "ing-garlic" },
      data: { inventoryItemId: "inv-garlic", untracked: false },
    });
    expect(txItemAliasUpsertMock).toHaveBeenCalledWith(
      expect.objectContaining({ create: { householdId: "household-1", normalizedName: "vitlök", inventoryItemId: "inv-garlic" } }),
    );
    expect(inventoryItemUpdateMock).toHaveBeenCalledWith({
      where: { id: "inv-garlic" },
      data: { quantity: 3, updatedByUserId: "user-1" },
    });
  });
});

describe("markMealEntryCookedAction → Cook soon shelf (GAP-51)", () => {
  it("takes the cooked recipe off the shelf inside the cook's transaction", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({
      id: "entry-1",
      recipeId: "recipe-1",
      portions: 2,
      consumedAt: null,
      recipe: { servings: 2 },
    });

    const fd = new FormData();
    fd.set("entryId", "entry-1");
    await markMealEntryCookedAction({}, fd);

    expect(recipeUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "recipe-1", householdId: "household-1", cookSoonAt: { not: null } },
      data: { cookSoonAt: null },
    });
  });

  it("does not touch the shelf for an already-cooked entry", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({
      id: "entry-1",
      recipeId: "recipe-1",
      portions: 2,
      consumedAt: new Date(),
      recipe: { servings: 2 },
    });

    const fd = new FormData();
    fd.set("entryId", "entry-1");
    await markMealEntryCookedAction({}, fd);

    expect(recipeUpdateManyMock).not.toHaveBeenCalled();
  });

  it("says a retried cook had already happened, and takes nothing off again (UX-237)", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({
      id: "entry-1",
      recipeId: "recipe-1",
      portions: 2,
      consumedAt: new Date(),
      recipe: { servings: 2 },
    });

    const fd = new FormData();
    fd.set("entryId", "entry-1");
    fd.append("itemId", "inv-1");
    fd.append("itemQuantity", "2");

    expect(await markMealEntryCookedAction({}, fd)).toEqual({ alreadyCooked: true });
    expect(inventoryItemUpdateMock).not.toHaveBeenCalled();
    // The page that retried still shows the meal as uncooked.
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/meal-planning");
  });
});

describe("markMealEntryCookedAction → leftovers (GAP-8)", () => {
  const cookableEntry = {
    id: "entry-1",
    recipeId: "recipe-1",
    portions: 2,
    consumedAt: null,
    preparedBatchId: null,
    recipe: { servings: 4, name: "Lasagna" },
  };

  function cookForm(leftoverServings?: string) {
    const fd = new FormData();
    fd.set("entryId", "entry-1");
    if (leftoverServings !== undefined) fd.set("leftoverServings", leftoverServings);
    return fd;
  }

  it("records no leftovers when the field is left blank or 0 (never auto-created)", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue(cookableEntry);
    mealPlanEntryUpdateMock.mockResolvedValue({});

    for (const value of [undefined, "", "0"]) {
      const result = await markMealEntryCookedAction({}, cookForm(value));
      expect(result).toEqual({});
    }

    expect(preparedBatchCreateMock).not.toHaveBeenCalled();
    expect(inventoryItemCreateMock).not.toHaveBeenCalled();
    expect(mealPlanEntryUpdateManyMock).toHaveBeenCalledTimes(3);
  });

  it("rejects an invalid servings count before writing anything", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue(cookableEntry);

    for (const value of ["-1", "2.5", "abc", "101"]) {
      const result = await markMealEntryCookedAction({}, cookForm(value));
      expect(result).toEqual({ error: expect.any(String) });
    }

    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("leftovers create a prepared batch", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue(cookableEntry);
    householdMemberFindUniqueMock.mockResolvedValue({ id: "member-1" });
    preparedBatchCreateMock.mockResolvedValue({ id: "batch-1" });
    mealPlanEntryUpdateMock.mockResolvedValue({});

    const before = Date.now();
    const result = await markMealEntryCookedAction({}, cookForm("2"));

    expect(householdMemberFindUniqueMock).toHaveBeenCalledWith({
      where: { householdId_userId: { householdId: "household-1", userId: "user-1" } },
      select: { id: true },
    });
    const { data, select } = preparedBatchCreateMock.mock.calls[0][0];
    expect(select).toEqual({ id: true });
    expect(data).toMatchObject({
      householdId: "household-1",
      recipeId: "recipe-1",
      cookedByMemberId: "member-1",
      totalPortions: 2,
      remainingPortions: 2,
    });
    // defaultBatchExpiry: the 3-day leftovers shelf life after the cook.
    expect(data.expiryDate.getTime() - data.cookedAt.getTime()).toBe(3 * 24 * 60 * 60 * 1000);
    expect(data.cookedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(result).toEqual({ leftovers: { batchId: "batch-1" } });
    // No "Leftovers: …" inventory row any more — the batch is the record.
    expect(inventoryItemFindFirstMock).not.toHaveBeenCalled();
    expect(inventoryItemCreateMock).not.toHaveBeenCalled();
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(mealPlanEntryUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "entry-1", consumedAt: null },
      data: { consumedAt: expect.any(Date) },
    });
  });

  it("records no leftovers for a freeform meal (no recipe to batch)", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ ...cookableEntry, recipeId: null, recipe: null });
    mealPlanEntryUpdateMock.mockResolvedValue({});

    expect(await markMealEntryCookedAction({}, cookForm("2"))).toEqual({});
    expect(preparedBatchCreateMock).not.toHaveBeenCalled();
  });

  it("marks a prepped entry eaten without touching inventory", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ ...cookableEntry, preparedBatchId: "batch-1" });
    mealPlanEntryUpdateMock.mockResolvedValue({});

    // A stale dialog might still post ingredient rows and leftovers; a
    // prepped meal was cooked at prep time, so neither applies.
    const fd = cookForm("3");
    fd.append("itemId", "inv-1");
    fd.append("itemQuantity", "2");
    const result = await markMealEntryCookedAction({}, fd);

    expect(result).toEqual({});
    expect(inventoryItemFindManyMock).not.toHaveBeenCalled();
    expect(inventoryItemUpdateMock).not.toHaveBeenCalled();
    expect(preparedBatchCreateMock).not.toHaveBeenCalled();
    expect(mealPlanEntryUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "entry-1", consumedAt: null },
      data: { consumedAt: expect.any(Date) },
    });
  });
});

describe("markMealEntryCookedAction → the day it was cooked (GAP-114)", () => {
  // Wednesday 30 Dec 2026, so the week, the month and the year all turn
  // inside the leftovers' three days.
  const now = new Date("2026-12-30T18:30:00.000Z");
  const threeDaysOn = new Date("2027-01-02T18:30:00.000Z");

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now });
    preparedBatchCreateMock.mockResolvedValue({ id: "batch-1" });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function plannedOn(day: string, extra: object = {}) {
    mealPlanEntryFindFirstMock.mockResolvedValue({
      id: "entry-1",
      date: new Date(`${day}T00:00:00.000Z`),
      recipeId: "recipe-1",
      portions: 2,
      consumedAt: null,
      preparedBatchId: null,
      recipe: { servings: 4 },
      ...extra,
    });
  }
  function cook(cookDay?: string) {
    return markMealEntryCookedAction(
      {},
      formData({ entryId: "entry-1", leftoverServings: "2", ...(cookDay === undefined ? {} : { cookDay }) }),
    );
  }
  const batchDates = () => {
    const { cookedAt, expiryDate } = preparedBatchCreateMock.mock.calls[0][0].data;
    return { cookedAt, expiryDate };
  };

  it("dates the leftovers by the planned day, and the cook itself by the tap", async () => {
    plannedOn("2026-12-28");

    expect(await cook("planned")).toEqual({ leftovers: { batchId: "batch-1" } });

    expect(batchDates()).toEqual({
      cookedAt: new Date("2026-12-28T00:00:00.000Z"),
      expiryDate: new Date("2026-12-31T00:00:00.000Z"),
    });
    // cook_recipe's retry guard looks for a consumedAt minutes old.
    expect(mealPlanEntryUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "entry-1", consumedAt: null },
      data: { consumedAt: now },
    });
  });

  it.each([["today"], [undefined]])("dates them now for an earlier meal with cookDay %s", async (cookDay) => {
    plannedOn("2026-12-28");

    await cook(cookDay);

    expect(batchDates()).toEqual({ cookedAt: now, expiryDate: threeDaysOn });
  });

  it.each([
    ["today's", "2026-12-30"],
    ["a future", "2027-01-01"],
  ])("dates them now for %s meal with planned", async (_, day) => {
    plannedOn(day);

    await cook("planned");

    expect(batchDates()).toEqual({ cookedAt: now, expiryDate: threeDaysOn });
  });

  it("goes by the user's own day, not the server's", async () => {
    // 18:30 UTC on the 30th is already the 31st in Auckland…
    getTimeZoneMock.mockResolvedValueOnce("Pacific/Auckland");
    plannedOn("2026-12-30");
    await cook("planned");
    expect(batchDates().cookedAt).toEqual(new Date("2026-12-30T00:00:00.000Z"));

    // …and at 02:00 UTC on the 31st it's still the 30th in New York.
    preparedBatchCreateMock.mockClear();
    const late = new Date("2026-12-31T02:00:00.000Z");
    vi.setSystemTime(late);
    getTimeZoneMock.mockResolvedValueOnce("America/New_York");
    await cook("planned");
    expect(batchDates().cookedAt).toEqual(late);
  });

  it("rejects any other value before writing anything", async () => {
    plannedOn("2026-12-28");

    for (const value of ["", "PLANNED", "yesterday", "2026-12-28"]) {
      expect(await cook(value)).toEqual({ error: "Invalid value" });
    }

    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("dates cook_recipe's leftovers by an earlier date, whatever the form says", async () => {
    recipeFindFirstMock.mockResolvedValueOnce({ id: "recipe-1", servings: 4 });
    mealPlanUpsertMock.mockResolvedValueOnce({ id: "plan-1" });
    mealPlanEntryCreateMock.mockResolvedValueOnce({ id: "entry-1" });
    plannedOn("2026-12-28");
    // Nothing of it planned that day yet.
    mealPlanEntryFindFirstMock.mockResolvedValueOnce(null);

    const result = await markRecipeCookedTodayAction(
      {},
      formData({
        recipeId: "recipe-1",
        portions: "2",
        date: "2026-12-28",
        mealType: "DINNER",
        leftoverServings: "2",
        cookDay: "today",
      }),
    );

    expect(result).toMatchObject({ entryId: "entry-1", leftovers: { batchId: "batch-1" } });
    expect(batchDates()).toEqual({
      cookedAt: new Date("2026-12-28T00:00:00.000Z"),
      expiryDate: new Date("2026-12-31T00:00:00.000Z"),
    });
  });
});

describe("undoMarkMealEntryCookedAction → the cook's fixes (A14)", () => {
  // A "Don't track" tapped by mistake and undone must not keep the
  // ingredient out of every later missing list and cook.
  it("puts the fixes the cook saved back, household-scoped", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-1", consumedAt: new Date(), preparedBatchId: null });
    recipeIngredientFindManyMock.mockResolvedValueOnce([{ id: "ing-water" }]);
    inventoryItemFindManyMock.mockResolvedValue([{ id: "inv-water", quantity: 0 }]);
    mealPlanEntryUpdateMock.mockResolvedValue({});

    const result = await undoMarkMealEntryCookedAction("entry-1", [], undefined, {
      ingredients: [{ ingredientId: "ing-water", untracked: false, inventoryItemId: "inv-water" }],
      aliases: [{ normalizedName: "water", existed: false, inventoryItemId: null }],
      conversions: [],
    });

    expect(result).toEqual({});
    expect(recipeIngredientFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["ing-water"] }, recipe: { householdId: "household-1" } } }),
    );
    expect(recipeIngredientUpdateMock).toHaveBeenCalledWith({
      where: { id: "ing-water" },
      data: { untracked: false, inventoryItemId: "inv-water" },
    });
    expect(txClient.itemAlias.deleteMany).toHaveBeenCalledWith({
      where: { householdId: "household-1", normalizedName: "water" },
    });
  });

  it("ignores a malformed fixes payload and still undoes the cook", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-1", consumedAt: new Date(), preparedBatchId: null });
    mealPlanEntryUpdateMock.mockResolvedValue({});

    const result = await undoMarkMealEntryCookedAction("entry-1", [], undefined, { ingredients: "nope" } as never);

    expect(result).toEqual({});
    expect(recipeIngredientUpdateMock).not.toHaveBeenCalled();
    expect(mealPlanEntryUpdateMock).toHaveBeenCalledWith({ where: { id: "entry-1" }, data: { consumedAt: null } });
  });
});

describe("undoMarkMealEntryCookedAction → leftovers (GAP-8)", () => {
  it("undo deletes the leftovers batch", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-1", consumedAt: new Date(), preparedBatchId: null });
    mealPlanEntryCountMock.mockResolvedValue(0);
    mealPlanEntryUpdateMock.mockResolvedValue({});

    const result = await undoMarkMealEntryCookedAction("entry-1", [], { batchId: "batch-1" });

    expect(result).toEqual({});
    expect(mealPlanEntryCountMock).toHaveBeenCalledWith({
      where: { preparedBatchId: "batch-1", mealPlan: { householdId: "household-1" } },
    });
    expect(preparedBatchDeleteManyMock).toHaveBeenCalledWith({
      where: { id: "batch-1", householdId: "household-1" },
    });
    expect(mealPlanEntryUpdateMock).toHaveBeenCalledWith({ where: { id: "entry-1" }, data: { consumedAt: null } });
  });

  it("undo keeps a leftovers batch that was planned", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-1", consumedAt: new Date(), preparedBatchId: null });
    // "Plan leftovers" already put a portion on Thursday.
    mealPlanEntryCountMock.mockResolvedValue(1);
    inventoryItemFindManyMock.mockResolvedValue([{ id: "inv-1", quantity: 3, lowStockThreshold: 1 }]);
    inventoryItemUpdateMock.mockResolvedValue({});
    mealPlanEntryUpdateMock.mockResolvedValue({});

    const result = await undoMarkMealEntryCookedAction("entry-1", [{ itemId: "inv-1", quantity: 2 }], {
      batchId: "batch-1",
    });

    expect(result).toEqual({});
    expect(preparedBatchDeleteManyMock).not.toHaveBeenCalled();
    // The rest of the undo still happens.
    expect(inventoryItemUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "inv-1" }, data: expect.objectContaining({ quantity: 5 }) }),
    );
    expect(mealPlanEntryUpdateMock).toHaveBeenCalledWith({ where: { id: "entry-1" }, data: { consumedAt: null } });
  });

  it("undo of a prepped entry only clears consumedAt", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-1", consumedAt: new Date(), preparedBatchId: "batch-1" });
    mealPlanEntryUpdateMock.mockResolvedValue({});

    const result = await undoMarkMealEntryCookedAction("entry-1", [{ itemId: "inv-1", quantity: 2 }], {
      batchId: "batch-9",
    });

    expect(result).toEqual({});
    expect(inventoryItemFindManyMock).not.toHaveBeenCalled();
    expect(inventoryItemUpdateMock).not.toHaveBeenCalled();
    expect(preparedBatchDeleteManyMock).not.toHaveBeenCalled();
    expect(mealPlanEntryUpdateMock).toHaveBeenCalledWith({ where: { id: "entry-1" }, data: { consumedAt: null } });
  });

  it("doesn't touch leftovers when the undo is a stale no-op", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-1", consumedAt: null, preparedBatchId: null });

    await undoMarkMealEntryCookedAction("entry-1", [], { batchId: "batch-1" });

    expect(preparedBatchDeleteManyMock).not.toHaveBeenCalled();
  });

  it("ignores a malformed leftovers payload but still undoes the cook", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-1", consumedAt: new Date(), preparedBatchId: null });
    mealPlanEntryUpdateMock.mockResolvedValue({});

    const result = await undoMarkMealEntryCookedAction("entry-1", [], { batchId: "" });

    expect(result).toEqual({});
    expect(preparedBatchDeleteManyMock).not.toHaveBeenCalled();
    expect(mealPlanEntryUpdateMock).toHaveBeenCalled();
  });
});

// Kitchen loop: the recipe sheet's "Add missing to list" previews one recipe
// at a portion count through the same loader as the planner's range.
describe("previewMissingIngredientsAction → one recipe (kitchen loop)", () => {
  const soupGraph = [
    {
      id: "soup",
      ingredients: [{ inventoryItemId: null, inventoryItem: null, name: "Carrot", unit: "kg", quantity: 2 }],
      components: [],
    },
  ];

  it("rejects an invalid portion count without querying anything", async () => {
    const result = await previewMissingIngredientsAction({ recipeId: "soup", portions: 0 });

    expect(result).toEqual({ error: "Portions must be at least 1" });
    expect(recipeFindFirstMock).not.toHaveBeenCalled();
    expect(mealPlanEntryFindManyMock).not.toHaveBeenCalled();
  });

  it("returns 'Recipe not found' for a recipe outside the caller's household (IDOR guard)", async () => {
    recipeFindFirstMock.mockResolvedValueOnce(null);

    const result = await previewMissingIngredientsAction({ recipeId: "someone-elses", portions: 4 });

    expect(result).toEqual({ error: "Recipe not found" });
    expect(recipeFindFirstMock).toHaveBeenCalledWith({
      where: { id: "someone-elses", householdId: "household-1" },
      select: { id: true, servings: true },
    });
    expect(recipeFindManyMock).not.toHaveBeenCalled();
  });

  it("diffs the recipe scaled to the portions against the pantry, without reading the plan", async () => {
    recipeFindFirstMock.mockResolvedValueOnce({ id: "soup", servings: 4 });
    recipeFindManyMock.mockResolvedValue(soupGraph);
    inventoryItemFindManyMock.mockResolvedValue([]);

    const result = await previewMissingIngredientsAction({ recipeId: "soup", portions: 2 });

    // 2 of 4 servings: half the recipe's 2 kg.
    expect(result).toEqual({
      items: [{ key: "name:carrot::kg", name: "Carrot", unit: "kg", missingQuantity: 1, unitMismatch: false, note: null }],
    });
    expect(recipeFindManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: "household-1" } }));
    expect(mealPlanEntryFindManyMock).not.toHaveBeenCalled();
    expect(mealPlanPickFindManyMock).not.toHaveBeenCalled();
  });
});

describe("previewCookedRecipeAction (kitchen loop)", () => {
  it("returns 'Recipe not found' for a recipe outside the caller's household (IDOR guard)", async () => {
    recipeFindFirstMock.mockResolvedValueOnce(null);

    expect(await previewCookedRecipeAction({ recipeId: "someone-elses", portions: 2 })).toEqual({
      error: "Recipe not found",
    });
    expect(recipeFindManyMock).not.toHaveBeenCalled();
  });

  it("previews the linked rows scaled to the portions asked for", async () => {
    recipeFindFirstMock.mockResolvedValueOnce({ id: "soup", servings: 4 });
    recipeFindManyMock.mockResolvedValue([
      {
        id: "soup",
        ingredients: [
          {
            inventoryItemId: "inv-carrot",
            inventoryItem: { id: "inv-carrot", name: "Carrot", quantity: 3, unit: "kg", unitConversions: [] },
            name: "Carrot",
            unit: "kg",
            quantity: 2,
          },
        ],
        components: [],
      },
    ]);

    const result = await previewCookedRecipeAction({ recipeId: "soup", portions: 8 });

    expect(result).toEqual({
      items: [expect.objectContaining({ inventoryItemId: "inv-carrot", requiredQuantity: 4, requiredUnit: "kg" })],
      notCounted: [],
      pickerItems: [],
    });
  });
});

describe("markRecipeCookedTodayAction (kitchen loop)", () => {
  function cookTodayForm(fields: Record<string, string> = {}) {
    const fd = formData({ recipeId: "soup", portions: "2", date: "2026-01-07", mealType: "DINNER", ...fields });
    fd.append("itemId", "inv-1");
    fd.append("itemQuantity", "3");
    return fd;
  }

  it("rejects an impossible date or meal type before writing anything", async () => {
    const invalid: Record<string, string>[] = [{ date: "2026-02-31" }, { date: "today" }, { mealType: "BRUNCH" }];
    for (const fields of invalid) {
      const result = await markRecipeCookedTodayAction({}, cookTodayForm(fields));
      expect(result.error).toBeTruthy();
    }
    expect(mealPlanUpsertMock).not.toHaveBeenCalled();
    expect(mealPlanEntryCreateMock).not.toHaveBeenCalled();
  });

  it("returns 'Recipe not found' for a recipe outside the caller's household without creating a meal (IDOR guard)", async () => {
    recipeFindFirstMock.mockResolvedValueOnce(null);

    const result = await markRecipeCookedTodayAction({}, cookTodayForm());

    expect(result).toEqual({ error: "Recipe not found" });
    expect(recipeFindFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "soup", householdId: "household-1" } }),
    );
    expect(mealPlanEntryCreateMock).not.toHaveBeenCalled();
  });

  it("creates today's meal in the caller's week and marks it cooked through the planner's own action", async () => {
    recipeFindFirstMock.mockResolvedValueOnce({ id: "soup", servings: 4 });
    mealPlanUpsertMock.mockResolvedValueOnce({ id: "plan-1" });
    mealPlanEntryCreateMock.mockResolvedValueOnce({ id: "entry-new" });
    // Nothing planned for today yet, then the new meal as the cook loads it.
    mealPlanEntryFindFirstMock.mockResolvedValueOnce(null).mockResolvedValue({
      id: "entry-new",
      recipeId: "soup",
      portions: 2,
      consumedAt: null,
      preparedBatchId: null,
      recipe: { servings: 4 },
    });
    inventoryItemFindManyMock.mockResolvedValue([{ id: "inv-1", quantity: 5, lowStockThreshold: null }]);
    inventoryItemUpdateMock.mockResolvedValue({});
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    const result = await markRecipeCookedTodayAction({}, cookTodayForm());

    expect(result).toEqual({
      entryId: "entry-new",
      entryCreated: true,
      undo: { taken: [{ itemId: "inv-1", quantity: 3 }] },
    });
    // Wednesday 7 Jan 2026 is in the week starting Monday 5 Jan.
    expect(mealPlanUpsertMock).toHaveBeenCalledWith({
      where: {
        householdId_weekStartDate: {
          householdId: "household-1",
          weekStartDate: new Date("2026-01-05T00:00:00.000Z"),
        },
      },
      update: {},
      create: { householdId: "household-1", weekStartDate: new Date("2026-01-05T00:00:00.000Z") },
      select: { id: true },
    });
    expect(mealPlanEntryCreateMock).toHaveBeenCalledWith({
      data: {
        mealPlanId: "plan-1",
        date: new Date("2026-01-07T00:00:00.000Z"),
        mealType: "DINNER",
        recipeId: "soup",
        portions: 2,
      },
      select: { id: true },
    });
    // The planner's decrement, on the new meal.
    expect(mealPlanEntryFindFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "entry-new", mealPlan: { householdId: "household-1" } } }),
    );
    expect(inventoryItemUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "inv-1" }, data: expect.objectContaining({ quantity: 2 }) }),
    );
    expect(mealPlanEntryUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "entry-new", consumedAt: null },
      data: { consumedAt: expect.any(Date) },
    });
    expect(mealPlanEntryDeleteManyMock).not.toHaveBeenCalled();
  });

  it("takes the meal back off the plan when the cook itself is rejected", async () => {
    recipeFindFirstMock.mockResolvedValueOnce({ id: "soup", servings: 4 });
    mealPlanUpsertMock.mockResolvedValueOnce({ id: "plan-1" });
    mealPlanEntryCreateMock.mockResolvedValueOnce({ id: "entry-new" });
    // Nothing planned for today yet, then the new meal as the cook loads it.
    mealPlanEntryFindFirstMock.mockResolvedValueOnce(null).mockResolvedValue({
      id: "entry-new",
      recipeId: "soup",
      portions: 2,
      consumedAt: null,
      preparedBatchId: null,
      recipe: { servings: 4 },
    });

    const result = await markRecipeCookedTodayAction({}, cookTodayForm({ leftoverServings: "-1" }));

    expect(result.error).toBeTruthy();
    expect(result).not.toHaveProperty("entryId");
    expect(transactionMock).not.toHaveBeenCalled();
    expect(mealPlanEntryDeleteManyMock).toHaveBeenCalledWith({
      where: { id: "entry-new", mealPlan: { householdId: "household-1" }, consumedAt: null },
    });
  });
});

describe("markRecipeCookedTodayAction → a meal already planned today (A7)", () => {
  function cookTodayForm(fields: Record<string, string> = {}) {
    const fd = formData({ recipeId: "soup", portions: "2", date: "2026-01-07", mealType: "DINNER", ...fields });
    fd.append("itemId", "inv-1");
    fd.append("itemQuantity", "3");
    return fd;
  }
  const plannedEntry = {
    id: "entry-planned",
    recipeId: "soup",
    portions: 2,
    consumedAt: null,
    preparedBatchId: null,
    recipe: { servings: 4 },
  };

  // A new entry would leave the planned one to be cooked again later
  // (taking the ingredients off twice) and count the cook twice.
  it("cooks the planned, uncooked meal instead of creating another", async () => {
    recipeFindFirstMock.mockResolvedValueOnce({ id: "soup", servings: 4 });
    mealPlanEntryFindFirstMock.mockResolvedValueOnce({ id: "entry-planned" }).mockResolvedValue(plannedEntry);
    inventoryItemFindManyMock.mockResolvedValue([{ id: "inv-1", quantity: 5, lowStockThreshold: null }]);
    inventoryItemUpdateMock.mockResolvedValue({});
    addToDefaultListOnLowStockMock.mockResolvedValue(null);

    const result = await markRecipeCookedTodayAction({}, cookTodayForm());

    expect(mealPlanEntryFindFirstMock).toHaveBeenNthCalledWith(1, {
      where: {
        mealPlan: { householdId: "household-1" },
        date: new Date("2026-01-07T00:00:00.000Z"),
        recipeId: "soup",
        consumedAt: null,
        preparedBatchId: null,
      },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    expect(mealPlanEntryCreateMock).not.toHaveBeenCalled();
    expect(mealPlanEntryUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "entry-planned", consumedAt: null },
      data: { consumedAt: expect.any(Date) },
    });
    // Undo then only un-cooks it (no entryCreated), never deletes it.
    expect(result).toMatchObject({ entryId: "entry-planned", entryCreated: false });
  });

  it("leaves the planned meal on the plan when the cook is rejected", async () => {
    recipeFindFirstMock.mockResolvedValueOnce({ id: "soup", servings: 4 });
    mealPlanEntryFindFirstMock.mockResolvedValueOnce({ id: "entry-planned" }).mockResolvedValue(plannedEntry);

    const result = await markRecipeCookedTodayAction({}, cookTodayForm({ leftoverServings: "-1" }));

    expect(result.error).toBeTruthy();
    expect(mealPlanEntryDeleteManyMock).not.toHaveBeenCalled();
  });
});

describe("undoMarkRecipeCookedTodayAction (kitchen loop)", () => {
  it("is a no-op when the meal is already gone (stale toast)", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue(null);

    expect(await undoMarkRecipeCookedTodayAction("entry-new", [{ itemId: "inv-1", quantity: 3 }])).toEqual({});
    expect(transactionMock).not.toHaveBeenCalled();
    expect(mealPlanEntryDeleteManyMock).not.toHaveBeenCalled();
  });

  it("credits the rows back and then removes the meal it created, household-scoped", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-new", consumedAt: new Date(), preparedBatchId: null });
    inventoryItemFindManyMock.mockResolvedValue([{ id: "inv-1", quantity: 2, lowStockThreshold: null }]);
    inventoryItemUpdateMock.mockResolvedValue({});
    mealPlanEntryUpdateMock.mockResolvedValue({});

    const result = await undoMarkRecipeCookedTodayAction("entry-new", [{ itemId: "inv-1", quantity: 3 }]);

    expect(result).toEqual({});
    expect(inventoryItemUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "inv-1" }, data: expect.objectContaining({ quantity: 5 }) }),
    );
    expect(mealPlanEntryDeleteManyMock).toHaveBeenCalledWith({
      where: { id: "entry-new", mealPlan: { householdId: "household-1" }, consumedAt: null },
    });
  });

  it("keeps the meal when crediting the rows back fails", async () => {
    mealPlanEntryFindFirstMock.mockResolvedValue({ id: "entry-new", consumedAt: new Date(), preparedBatchId: null });
    transactionMock.mockRejectedValueOnce(new Error("db down"));

    const result = await undoMarkRecipeCookedTodayAction("entry-new", [{ itemId: "inv-1", quantity: 3 }]);

    expect(result.error).toBeTruthy();
    expect(mealPlanEntryDeleteManyMock).not.toHaveBeenCalled();
  });
});
