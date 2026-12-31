// MCP-5: the meal-planning tools (meals.ts, meal-recipes.ts, meal-cooking.ts).
// They wrap the meal-planning Server Actions, so the actions are mocked and
// these check what the tools add on top: what they post, the state-setting
// wrappers, the defaults a dialog would fill in, and the household scoping
// of their reads. Prisma is mocked; no database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const m = vi.hoisted(() => ({
  recipeFindFirst: vi.fn(),
  recipeFindMany: vi.fn(),
  entryFindFirst: vi.fn(),
  entryFindMany: vi.fn(),
  entryGroupBy: vi.fn(),
  createRecipe: vi.fn(),
  updateRecipe: vi.fn(),
  toggleFavorite: vi.fn(),
  importFromUrl: vi.fn(),
  updateEntry: vi.fn(),
  fillEmptyDays: vi.fn(),
  previewCooked: vi.fn(),
  previewRecipe: vi.fn(),
  markCooked: vi.fn(),
  markRecipeCooked: vi.fn(),
  previewMissing: vi.fn(),
  addMissing: vi.fn(),
  previewPrep: vi.fn(),
  recordPrep: vi.fn(),
  batchFindMany: vi.fn<(args: unknown) => Promise<unknown[]>>(async () => []),
}));

vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    recipe: { findFirst: m.recipeFindFirst, findMany: m.recipeFindMany },
    mealPlanEntry: { findFirst: m.entryFindFirst, findMany: m.entryFindMany, groupBy: m.entryGroupBy },
    preparedBatch: { findMany: m.batchFindMany },
  },
}));
vi.mock("@/lib/session", () => ({
  requireHousehold: vi.fn(async () => ({
    userId: "user1",
    household: { id: "h1", requiredTags: [], weekdayTags: [] },
  })),
}));
vi.mock("@/lib/mcp/context", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  todayKey: vi.fn(async () => "2026-12-09"),
}));
vi.mock("@/app/dashboard/meal-planning/recipe-actions", () => ({
  createRecipeAction: m.createRecipe,
  updateRecipeAction: m.updateRecipe,
  deleteRecipeAction: vi.fn(),
  duplicateRecipeAction: vi.fn(),
  toggleRecipeFavoriteAction: m.toggleFavorite,
  toggleRecipeCookSoonAction: vi.fn(),
  importRecipeFromUrlAction: m.importFromUrl,
}));
vi.mock("@/app/dashboard/meal-planning/planner-actions", () => ({
  addMealEntryAction: vi.fn(),
  copyWeekAction: vi.fn(),
  deleteMealEntryAction: vi.fn(),
  fillEmptyDaysAction: m.fillEmptyDays,
  moveMealEntryAction: vi.fn(),
  suggestLeftoversDayAction: vi.fn(),
  updateMealEntryAction: m.updateEntry,
}));
vi.mock("@/app/dashboard/meal-planning/cooking-actions", () => ({
  addMissingIngredientsToShoppingListAction: m.addMissing,
  markMealEntryCookedAction: m.markCooked,
  markRecipeCookedTodayAction: m.markRecipeCooked,
  previewCookedIngredientsAction: m.previewCooked,
  previewCookedRecipeAction: m.previewRecipe,
  previewMissingIngredientsAction: m.previewMissing,
}));
vi.mock("@/app/dashboard/meal-planning/prep-actions", () => ({
  assignBatchPortionsAction: vi.fn(),
  discardBatchAction: vi.fn(),
  previewPrepIngredientsAction: m.previewPrep,
  recordPrepAction: m.recordPrep,
  unassignBatchPortionAction: vi.fn(),
}));
vi.mock("@/app/dashboard/meal-planning/pick-actions", () => ({}));
vi.mock("@/app/dashboard/meal-planning/template-actions", () => ({}));
vi.mock("@/app/dashboard/meal-planning/search-actions", () => ({}));
vi.mock("@/app/dashboard/meal-planning/discover-actions", () => ({}));
vi.mock("@/app/dashboard/meal-planning/cookable-recipes", () => ({}));
vi.mock("@/app/dashboard/meal-planning/prepared-batches", () => ({}));

const { registerMealTools } = await import("@/lib/mcp/tools/meals");

type Handler = (args: Record<string, unknown>) => Promise<CallToolResult>;
type Config = { annotations?: object; inputSchema?: z.ZodRawShape };
const tools = new Map<string, { config: Config; handler: Handler }>();
registerMealTools({
  registerTool: (name: string, config: Config, handler: Handler) => {
    tools.set(name, { config, handler });
  },
} as never);

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await tools.get(name)!.handler(args);
  const text = (result.content[0] as { text: string }).text;
  return { isError: result.isError ?? false, text, data: result.isError ? null : JSON.parse(text) };
}

/** Validates the arguments against the tool's input schema first, as the
 * MCP SDK does before it calls the handler. */
async function callParsed(name: string, args: Record<string, unknown>) {
  const parsed = z.object(tools.get(name)!.config.inputSchema!).parse(args);
  return call(name, parsed);
}

/** The FormData an action mock was called with (its second argument). */
function postedForm(mock: ReturnType<typeof vi.fn>): FormData {
  return mock.mock.calls[0][1] as FormData;
}

afterEach(() => vi.clearAllMocks());

describe("registration", () => {
  it("registers the meal-planning tools with unique, annotated names", () => {
    for (const name of [
      "create_recipe",
      "update_recipe",
      "delete_recipe",
      "cook_meal",
      "record_prep",
      "add_meal_picks",
      "copy_meal_plan_week",
      "fill_empty_days",
      "apply_meal_plan_template",
      "add_missing_ingredients_to_shopping_list",
    ]) {
      expect(tools.has(name), name).toBe(true);
    }
    expect(tools.get("delete_recipe")!.config.annotations).toMatchObject({ destructiveHint: true });
    expect(tools.get("list_prepared_batches")!.config.annotations).toMatchObject({ readOnlyHint: true });
  });
});

describe("list_recipes", () => {
  const recipe = (id: string, name: string, extra: object = {}) => ({
    id,
    name,
    servings: 4,
    tags: [] as string[],
    mealTypes: ["DINNER"],
    isFavorite: false,
    cookSoonAt: null,
    createdAt: new Date("2026-01-01"),
    ingredients: [] as { name: string }[],
    components: [] as { componentRecipe: { name: string } }[],
    ...extra,
  });
  const names = (data: { recipes: { name: string }[] }) => data.recipes.map((r) => r.name);

  beforeEach(() => {
    m.entryGroupBy.mockResolvedValue([
      { recipeId: "curry", _count: { _all: 3 }, _max: { consumedAt: new Date("2026-12-01T18:00:00Z") } },
      { recipeId: "dal", _count: { _all: 1 }, _max: { consumedAt: new Date("2026-06-01T18:00:00Z") } },
    ]);
    m.recipeFindMany.mockResolvedValue([
      recipe("curry", "Curry", { ingredients: [{ name: "Chicken thighs" }], createdAt: new Date("2026-02-01") }),
      recipe("dal", "Dal", { tags: ["vegan"], cookSoonAt: new Date("2026-12-02") }),
      recipe("omelette", "Omelette", { tags: ["vegetarian"] }),
      recipe("pie", "Pie", { components: [{ componentRecipe: { name: "Shortcrust pastry" } }] }),
    ]);
  });

  it("returns every recipe by name with its cooked history, only from the caller's household", async () => {
    const { data } = await callParsed("list_recipes", {});
    expect(names(data)).toEqual(["Curry", "Dal", "Omelette", "Pie"]);
    expect(data).toMatchObject({ total: 4, truncated: false });
    expect(data.recipes[1]).toEqual({
      id: "dal",
      name: "Dal",
      servings: 4,
      tags: ["vegan"],
      mealTypes: ["DINNER"],
      isFavorite: false,
      cookSoon: true,
      timesCooked: 1,
      lastCookedAt: "2026-06-01T18:00:00.000Z",
    });
    expect(data.recipes[2]).toMatchObject({ cookSoon: false, timesCooked: 0, lastCookedAt: null });
    expect(m.recipeFindMany.mock.calls[0][0].where).toEqual({ householdId: "h1" });
    expect(m.entryGroupBy.mock.calls[0][0].where).toMatchObject({ mealPlan: { householdId: "h1" } });
  });

  it("finds a recipe by an ingredient or a sub-recipe", async () => {
    expect(names((await callParsed("list_recipes", { search: "chicken" })).data)).toEqual(["Curry"]);
    const { data } = await callParsed("list_recipes", { search: "PASTRY" });
    expect(names(data)).toEqual(["Pie"]);
    expect(data).toMatchObject({ total: 1, truncated: false });
  });

  it("finds a vegan recipe under vegetarian, but not the other way round", async () => {
    expect(names((await callParsed("list_recipes", { tag: "vegetarian" })).data)).toEqual(["Dal", "Omelette"]);
    expect(names((await callParsed("list_recipes", { tag: "vegan" })).data)).toEqual(["Dal"]);
  });

  it("offers the Recipes tab's sorts, never cooked first under lastCooked", async () => {
    expect(names((await callParsed("list_recipes", { sort: "lastCooked" })).data)).toEqual(["Omelette", "Pie", "Dal", "Curry"]);
    expect(names((await callParsed("list_recipes", { sort: "mostCooked" })).data)).toEqual(["Curry", "Dal", "Omelette", "Pie"]);
    expect(names((await callParsed("list_recipes", { sort: "newest" })).data)[0]).toBe("Curry");
  });

  it("keeps the favourite and Cook soon filters in the query", async () => {
    await callParsed("list_recipes", { favoritesOnly: true, cookSoonOnly: true });
    expect(m.recipeFindMany.mock.calls[0][0].where).toEqual({
      householdId: "h1",
      isFavorite: true,
      cookSoonAt: { not: null },
    });
  });

  it("caps at 200 after sorting, and says how many matched", async () => {
    const many = Array.from({ length: 201 }, (_, i) => recipe(`r${i}`, `Soup ${String(i).padStart(3, "0")}`));
    m.recipeFindMany.mockResolvedValue([...many, recipe("other", "Toast")]);
    // Cooked once: last under lastCooked, so it's the one the cap drops.
    m.entryGroupBy.mockResolvedValue([
      { recipeId: "r0", _count: { _all: 1 }, _max: { consumedAt: new Date("2026-12-01T18:00:00Z") } },
    ]);
    const { data } = await callParsed("list_recipes", { search: "soup", sort: "lastCooked" });
    expect(data).toMatchObject({ total: 201, truncated: true });
    expect(data.recipes).toHaveLength(200);
    expect(names(data)).not.toContain("Soup 000");
    expect(names(data)).toContain("Soup 200");

    m.recipeFindMany.mockResolvedValue(many.slice(0, 200));
    expect((await callParsed("list_recipes", {})).data).toMatchObject({ total: 200, truncated: false });
  });
});

describe("create_recipe", () => {
  it("posts the recipe form, ingredient rows lined up with their decisions", async () => {
    m.createRecipe.mockResolvedValue({ createdId: "r9" });
    const { data } = await call("create_recipe", {
      name: "Dal",
      servings: 2,
      tags: ["vegan"],
      ingredients: [
        { name: "Lentils", quantity: 200, unit: "g", itemId: "item1" },
        { name: "Water", quantity: 1, unit: "l", untracked: true },
        { name: "Cumin" },
      ],
    });
    expect(data).toEqual({ ok: true, recipeId: "r9" });
    const form = postedForm(m.createRecipe);
    expect(form.get("name")).toBe("Dal");
    expect(form.get("servings")).toBe("2");
    expect(form.getAll("tags")).toEqual(["vegan"]);
    expect(form.getAll("ingredientName")).toEqual(["Lentils", "Water", "Cumin"]);
    expect(form.getAll("ingredientQuantity")).toEqual(["200", "1", "1"]);
    expect(form.getAll("ingredientDecision")).toEqual(["existing", "untracked", ""]);
    expect(form.getAll("ingredientItemId")).toEqual(["item1", "", ""]);
  });

  it("relays the action's validation error", async () => {
    m.createRecipe.mockResolvedValue({ error: "Name is required" });
    expect(await call("create_recipe", { name: "x" })).toMatchObject({ isError: true, text: "Name is required" });
  });
});

describe("update_recipe", () => {
  it("changes only what's given, keeping stored rows and their links", async () => {
    m.recipeFindFirst.mockResolvedValue({
      name: "Dal",
      servings: 4,
      instructions: "Simmer.",
      notes: null,
      sourceUrl: null,
      tags: ["vegan"],
      mealTypes: ["DINNER"],
      caloriesPerServing: 300,
      proteinGramsPerServing: null,
      carbsGramsPerServing: null,
      fatGramsPerServing: null,
      ingredients: [
        { name: "Lentils", quantity: 200, unit: "g", note: null, rawText: "200 g lentils", untracked: false, inventoryItemId: "item1" },
        { name: "Water", quantity: 1, unit: "l", note: null, rawText: null, untracked: true, inventoryItemId: null },
      ],
      components: [{ componentRecipeId: "r2", quantity: 1 }],
    });
    m.updateRecipe.mockResolvedValue({});
    const { data } = await call("update_recipe", { recipeId: "r1", name: "Red dal", caloriesPerServing: null });
    expect(data).toEqual({ ok: true, recipeId: "r1" });
    expect(m.recipeFindFirst.mock.calls[0][0].where).toEqual({ id: "r1", householdId: "h1" });
    const form = postedForm(m.updateRecipe);
    expect(form.get("recipeId")).toBe("r1");
    expect(form.get("name")).toBe("Red dal");
    expect(form.get("instructions")).toBe("Simmer.");
    expect(form.has("caloriesPerServing")).toBe(false);
    expect(form.getAll("mealTypes")).toEqual(["DINNER"]);
    expect(form.getAll("ingredientDecision")).toEqual(["existing", "untracked"]);
    expect(form.getAll("ingredientItemId")).toEqual(["item1", ""]);
    expect(form.getAll("ingredientRawText")).toEqual(["200 g lentils", ""]);
    expect(form.getAll("componentRecipeId")).toEqual(["r2"]);
  });

  it("takes ingredient rows back as get_recipe returns them, nulls and all", async () => {
    m.recipeFindFirst.mockResolvedValue({
      name: "Dal",
      servings: 4,
      instructions: null,
      notes: null,
      sourceUrl: null,
      tags: [],
      mealTypes: [],
      caloriesPerServing: null,
      proteinGramsPerServing: null,
      carbsGramsPerServing: null,
      fatGramsPerServing: null,
      ingredients: [],
      components: [],
    });
    m.updateRecipe.mockResolvedValue({});
    const { isError } = await callParsed("update_recipe", {
      recipeId: "r1",
      ingredients: [
        { name: "Lentils", quantity: 200, unit: "g", note: null, untracked: false, itemId: "item1", pantryItem: "Lentils" },
        { name: "Salt", quantity: 1, unit: "pinch", note: null, untracked: true, itemId: null, pantryItem: null },
        { name: "Cumin", quantity: 1, unit: "tsp", note: null, untracked: false, itemId: null, pantryItem: null },
      ],
    });
    expect(isError).toBe(false);
    const form = postedForm(m.updateRecipe);
    expect(form.getAll("ingredientDecision")).toEqual(["existing", "untracked", ""]);
    expect(form.getAll("ingredientItemId")).toEqual(["item1", "", ""]);
    expect(form.getAll("ingredientNote")).toEqual(["", "", ""]);
    expect(form.getAll("ingredientUnit")).toEqual(["g", "pinch", "tsp"]);
  });

  it("refuses another household's recipe without calling the action", async () => {
    m.recipeFindFirst.mockResolvedValue(null);
    expect((await call("update_recipe", { recipeId: "foreign", name: "x" })).isError).toBe(true);
    expect(m.updateRecipe).not.toHaveBeenCalled();
  });
});

describe("set_recipe_favorite", () => {
  it("toggles only when the recipe isn't already in that state", async () => {
    m.recipeFindFirst.mockResolvedValue({ isFavorite: true });
    await call("set_recipe_favorite", { recipeId: "r1", favorite: true });
    expect(m.toggleFavorite).not.toHaveBeenCalled();
    m.toggleFavorite.mockResolvedValue({});
    const { data } = await call("set_recipe_favorite", { recipeId: "r1", favorite: false });
    expect(m.toggleFavorite).toHaveBeenCalledWith("r1");
    expect(data).toEqual({ ok: true, favorite: false });
  });
});

describe("import_recipe_from_url", () => {
  const recipe = {
    name: "Pancakes",
    instructions: "Whisk.",
    ingredients: [{ name: "Milk", quantity: 3, unit: "dl" }],
    sourceUrl: "https://example.com/pancakes",
    tags: ["vegetarian"],
    source: "jsonld",
  };

  it("only reads the page unless asked to save", async () => {
    m.importFromUrl.mockResolvedValue({ recipe });
    const { data } = await call("import_recipe_from_url", { url: "https://example.com/pancakes" });
    expect(data).toEqual({ saved: false, recipe });
    expect((m.importFromUrl.mock.calls[0][1] as FormData).get("url")).toBe("https://example.com/pancakes");
    expect(m.createRecipe).not.toHaveBeenCalled();
  });

  it("saves what it read through createRecipeAction", async () => {
    m.importFromUrl.mockResolvedValue({ recipe });
    m.createRecipe.mockResolvedValue({ createdId: "r5" });
    const { data } = await call("import_recipe_from_url", { url: "https://example.com/pancakes", save: true });
    expect(data).toMatchObject({ saved: true, recipeId: "r5" });
    const form = postedForm(m.createRecipe);
    expect(form.get("sourceUrl")).toBe("https://example.com/pancakes");
    expect(form.getAll("ingredientName")).toEqual(["Milk"]);
    expect(form.getAll("tags")).toEqual(["vegetarian"]);
  });

  it("relays a fetch refusal", async () => {
    m.importFromUrl.mockResolvedValue({ error: "That address can't be imported." });
    expect(await call("import_recipe_from_url", { url: "http://localhost" })).toMatchObject({ isError: true });
  });
});

describe("update_planned_meal", () => {
  it("keeps the dish and portions it isn't asked to change", async () => {
    m.entryFindFirst.mockResolvedValue({ recipeId: "r1", freeformName: null, freeformIngredients: null, portions: 6 });
    m.updateEntry.mockResolvedValue({});
    await call("update_planned_meal", { entryId: "e1", note: "Double the garlic" });
    const form = postedForm(m.updateEntry);
    expect(Object.fromEntries(form)).toEqual({ entryId: "e1", recipeId: "r1", portions: "6", note: "Double the garlic" });
  });

  it("keeps a free-text meal's typed ingredients through a rename", async () => {
    m.entryFindFirst.mockResolvedValue({
      recipeId: null,
      freeformName: "Leftover soup",
      freeformIngredients: "2 carrots\n1 onion",
      portions: 2,
    });
    m.updateEntry.mockResolvedValue({});
    await call("update_planned_meal", { entryId: "e1", name: "Carrot soup" });
    expect(Object.fromEntries(postedForm(m.updateEntry))).toEqual({
      entryId: "e1",
      freeformName: "Carrot soup",
      freeformIngredients: "2 carrots\n1 onion",
      portions: "2",
    });
  });

  it("lets a new recipe take its own servings", async () => {
    m.entryFindFirst.mockResolvedValue({ recipeId: "r1", freeformName: null, freeformIngredients: null, portions: 6 });
    m.updateEntry.mockResolvedValue({});
    await call("update_planned_meal", { entryId: "e1", recipeId: "r2" });
    expect(Object.fromEntries(postedForm(m.updateEntry))).toEqual({ entryId: "e1", recipeId: "r2" });
  });

  it("refuses another household's meal", async () => {
    m.entryFindFirst.mockResolvedValue(null);
    expect((await call("update_planned_meal", { entryId: "foreign" })).isError).toBe(true);
    expect(m.entryFindFirst.mock.calls[0][0].where).toEqual({ id: "foreign", mealPlan: { householdId: "h1" } });
    expect(m.updateEntry).not.toHaveBeenCalled();
  });
});

describe("fill_empty_days", () => {
  // Today is Wednesday 2026-12-09, in the week of Monday 2026-12-07.
  function seedWeek() {
    m.recipeFindMany.mockResolvedValue([
      { id: "rA", name: "Apple pie", isFavorite: false, tags: [], mealTypes: [] },
      { id: "rB", name: "Burgers", isFavorite: true, tags: [], mealTypes: [] },
      { id: "rC", name: "Curry", isFavorite: false, tags: [], mealTypes: ["BREAKFAST"] },
      { id: "rD", name: "Dal", isFavorite: false, tags: [], mealTypes: [] },
    ]);
    m.entryFindMany.mockResolvedValue([
      { date: new Date("2026-12-10T00:00:00Z"), recipeId: "rD" },
      { date: new Date("2026-12-12T00:00:00Z"), recipeId: null },
    ]);
  }

  it("proposes dinners for the empty days from today on, favourites first", async () => {
    seedWeek();
    const { data } = await call("fill_empty_days", { dryRun: true });
    expect(data).toEqual({
      weekStart: "2026-12-07",
      proposal: [
        { date: "2026-12-09", recipeId: "rB" },
        { date: "2026-12-11", recipeId: "rA" },
      ],
    });
    expect(m.fillEmptyDays).not.toHaveBeenCalled();
  });

  it("refuses picks on days that are over", async () => {
    const { isError, text } = await call("fill_empty_days", {
      picks: [
        { date: "2026-12-08", recipeId: "rA" },
        { date: "2026-12-10", recipeId: "rB" },
      ],
    });
    expect(isError).toBe(true);
    expect(text).toContain("2026-12-08");
    expect(m.fillEmptyDays).not.toHaveBeenCalled();
  });

  it("plans the assistant's own picks from today on", async () => {
    m.fillEmptyDays.mockResolvedValue({ copied: 1, entryIds: ["e1"] });
    await call("fill_empty_days", { picks: [{ date: "2026-12-09", recipeId: "rA" }] });
    expect(m.fillEmptyDays).toHaveBeenCalledWith("2026-12-07", [{ date: "2026-12-09", recipeId: "rA" }]);
  });

  it("plans the proposal through fillEmptyDaysAction", async () => {
    seedWeek();
    m.fillEmptyDays.mockResolvedValue({ copied: 2, entryIds: ["e1", "e2"] });
    const { data } = await call("fill_empty_days", { date: "2026-12-13" });
    expect(m.fillEmptyDays).toHaveBeenCalledWith("2026-12-07", [
      { date: "2026-12-09", recipeId: "rB" },
      { date: "2026-12-11", recipeId: "rA" },
    ]);
    expect(data).toMatchObject({ copied: 2 });
  });
});

describe("cook_meal", () => {
  it("takes off what the preview suggests when no amounts are given", async () => {
    m.previewCooked.mockResolvedValue({
      items: [
        { inventoryItemId: "i1", suggestedQuantity: 2 },
        { inventoryItemId: "i2", suggestedQuantity: 0 },
      ],
      notCounted: [],
      pickerItems: [],
    });
    m.markCooked.mockResolvedValue({ undo: { taken: [{ itemId: "i1", quantity: 2 }] }, leftovers: { batchId: "b1" } });
    const { data } = await call("cook_meal", { entryId: "e1", leftoverServings: 2 });
    const form = postedForm(m.markCooked);
    expect(form.get("entryId")).toBe("e1");
    expect(form.get("leftoverServings")).toBe("2");
    expect(form.getAll("itemId")).toEqual(["i1"]);
    expect(form.getAll("itemQuantity")).toEqual(["2"]);
    expect(data).toMatchObject({ ok: true, deducted: [{ itemId: "i1", quantity: 2 }], leftoversBatchId: "b1" });
  });

  it("says it was cooked on its planned day unless told today (GAP-114)", async () => {
    m.markCooked.mockResolvedValue({});
    await callParsed("cook_meal", { entryId: "e1", deductions: [], leftoverServings: 2 });
    expect(postedForm(m.markCooked).get("cookDay")).toBe("planned");

    m.markCooked.mockClear();
    await callParsed("cook_meal", { entryId: "e1", deductions: [], leftoverServings: 2, cookDay: "today" });
    expect(postedForm(m.markCooked).get("cookDay")).toBe("today");

    await expect(callParsed("cook_meal", { entryId: "e1", cookDay: "2026-12-07" })).rejects.toThrow();
  });

  it("takes off nothing for an empty list", async () => {
    m.markCooked.mockResolvedValue({});
    await call("cook_meal", { entryId: "e1", deductions: [] });
    expect(m.previewCooked).not.toHaveBeenCalled();
    expect(postedForm(m.markCooked).getAll("itemId")).toEqual([]);
  });
});

describe("cook_recipe", () => {
  it("cooks at the recipe's servings, today, as dinner", async () => {
    m.recipeFindFirst.mockResolvedValue({ servings: 3 });
    m.previewRecipe.mockResolvedValue({ items: [{ inventoryItemId: "i1", suggestedQuantity: 1.5 }] });
    m.markRecipeCooked.mockResolvedValue({ entryId: "e7" });
    const { data } = await call("cook_recipe", { recipeId: "r1" });
    expect(m.previewRecipe).toHaveBeenCalledWith({ recipeId: "r1", portions: 3 });
    const form = postedForm(m.markRecipeCooked);
    expect(form.get("date")).toBe("2026-12-09");
    expect(form.get("mealType")).toBe("DINNER");
    expect(form.get("portions")).toBe("3");
    expect(form.getAll("itemQuantity")).toEqual(["1.5"]);
    expect(data).toMatchObject({ ok: true, entryId: "e7" });
  });

  it("refuses a recipe that isn't the household's", async () => {
    m.recipeFindFirst.mockResolvedValue(null);
    expect((await call("cook_recipe", { recipeId: "foreign" })).isError).toBe(true);
    expect(m.markRecipeCooked).not.toHaveBeenCalled();
  });

  // A retry after a lost response would otherwise find no uncooked meal,
  // make a second one and take the ingredients off again.
  it("returns the meal a retry would repeat instead of cooking again", async () => {
    m.recipeFindFirst.mockResolvedValue({ servings: 3 });
    m.entryFindFirst.mockResolvedValueOnce({ id: "e7" });
    const before = Date.now();
    const { data } = await call("cook_recipe", { recipeId: "r1", date: "2026-12-08" });
    expect(data).toEqual({ ok: true, duplicate: true, entryId: "e7" });
    expect(m.markRecipeCooked).not.toHaveBeenCalled();
    expect(m.previewRecipe).not.toHaveBeenCalled();
    const { where } = m.entryFindFirst.mock.calls[0][0] as {
      where: { consumedAt: { gte: Date } } & Record<string, unknown>;
    };
    expect(where).toMatchObject({
      mealPlan: { householdId: "h1" },
      recipeId: "r1",
      date: new Date("2026-12-08T00:00:00.000Z"),
      preparedBatchId: null,
    });
    // Only a cook from the last few minutes counts as the same call.
    expect(where.consumedAt.gte.getTime()).toBeGreaterThanOrEqual(before - 5 * 60 * 1000);
    expect(where.consumedAt.gte.getTime()).toBeLessThanOrEqual(Date.now() - 5 * 60 * 1000);
  });

  it("cooks again when no recent cook of the recipe that day is found", async () => {
    m.recipeFindFirst.mockResolvedValue({ servings: 3 });
    m.entryFindFirst.mockResolvedValueOnce(null);
    m.previewRecipe.mockResolvedValue({ items: [] });
    m.markRecipeCooked.mockResolvedValue({ entryId: "e8" });
    const { data } = await call("cook_recipe", { recipeId: "r1" });
    expect(m.entryFindFirst.mock.calls[0][0]).toMatchObject({ where: { date: new Date("2026-12-09T00:00:00.000Z") } });
    expect(data).toMatchObject({ ok: true, entryId: "e8" });
    expect(data.duplicate).toBeUndefined();
  });
});

describe("record_prep", () => {
  // No cooks near these batches unless a test says so (see the leftovers case).
  beforeEach(() => m.entryFindMany.mockResolvedValue([]));

  it("posts one dish row per dish and the suggested deductions", async () => {
    m.previewPrep.mockResolvedValue({ items: [{ inventoryItemId: "i1", suggestedQuantity: 4 }] });
    m.recordPrep.mockResolvedValue({ undo: { batchIds: ["b1", "b2"], rows: [] }, portions: 10 });
    const { data } = await call("record_prep", {
      dishes: [
        { recipeId: "r1", portions: 6, expiryDate: "2026-12-12" },
        { recipeId: "r2", portions: 4 },
      ],
    });
    expect(m.previewPrep).toHaveBeenCalledWith([
      { recipeId: "r1", portions: 6 },
      { recipeId: "r2", portions: 4 },
    ]);
    const form = postedForm(m.recordPrep);
    expect(form.getAll("dishRecipeId")).toEqual(["r1", "r2"]);
    expect(form.getAll("dishPortions")).toEqual(["6", "4"]);
    expect(form.getAll("dishExpiry")).toEqual(["2026-12-12", ""]);
    expect(form.getAll("itemId")).toEqual(["i1"]);
    expect(data).toMatchObject({ ok: true, batchIds: ["b1", "b2"], portions: 10 });
  });

  const cookedAt = new Date();
  const prepRow = (id: string, recipeId: string, totalPortions: number, expiry: string, at = cookedAt) => ({
    id,
    recipeId,
    totalPortions,
    cookedAt: at,
    expiryDate: new Date(`${expiry}T00:00:00.000Z`),
  });

  it("returns the batches a retry would repeat instead of recording them again", async () => {
    m.batchFindMany.mockResolvedValueOnce([
      prepRow("b1", "r1", 6, "2026-12-12"),
      prepRow("b2", "r2", 4, "2026-12-13"),
    ]);
    const before = Date.now();
    const { data } = await call("record_prep", {
      dishes: [
        { recipeId: "r2", portions: 4 },
        { recipeId: "r1", portions: 6, expiryDate: "2026-12-12" },
      ],
    });
    expect(data).toEqual({ ok: true, duplicate: true, batchIds: ["b2", "b1"], portions: 10 });
    expect(m.recordPrep).not.toHaveBeenCalled();
    expect(m.previewPrep).not.toHaveBeenCalled();
    const { where } = m.batchFindMany.mock.calls[0][0] as { where: { householdId: string; cookedAt: { gte: Date } } };
    expect(where.householdId).toBe("h1");
    expect(where.cookedAt.gte.getTime()).toBeGreaterThanOrEqual(before - 5 * 60 * 1000);
    expect(where.cookedAt.gte.getTime()).toBeLessThanOrEqual(Date.now() - 5 * 60 * 1000);
  });

  it("records a prep that only looks like a recent one", async () => {
    m.previewPrep.mockResolvedValue({ items: [] });
    m.recordPrep.mockResolvedValue({ undo: { batchIds: ["b9"], rows: [] }, portions: 6 });
    const recent = [
      // Other portions, another eat-by date, or part of a bigger prep:
      // none of these is the same prep as { r1, 6, 2026-12-12 }.
      prepRow("b1", "r1", 5, "2026-12-12", new Date(cookedAt.getTime() - 1000)),
      prepRow("b2", "r1", 6, "2026-12-14", new Date(cookedAt.getTime() - 2000)),
      prepRow("b3", "r1", 6, "2026-12-12", new Date(cookedAt.getTime() - 3000)),
      prepRow("b4", "r2", 2, "2026-12-12", new Date(cookedAt.getTime() - 3000)),
    ];
    m.batchFindMany.mockResolvedValueOnce(recent);
    const { data } = await call("record_prep", { dishes: [{ recipeId: "r1", portions: 6, expiryDate: "2026-12-12" }] });
    expect(m.recordPrep).toHaveBeenCalledTimes(1);
    expect(data).toMatchObject({ ok: true, batchIds: ["b9"] });
    expect(data.duplicate).toBeUndefined();
  });

  it("doesn't take a cook's leftovers batch for an earlier run of this prep", async () => {
    // A cook of r1 with 6 leftover servings made b1 in the same transaction
    // that stamped its entry's consumedAt; a one-dish prep of r1 x 6 isn't
    // a retry of it, so it's recorded (and deducted).
    m.batchFindMany.mockResolvedValueOnce([prepRow("b1", "r1", 6, "2026-12-12")]);
    m.entryFindMany.mockResolvedValueOnce([{ recipeId: "r1", consumedAt: new Date(cookedAt) }]);
    m.previewPrep.mockResolvedValue({ items: [] });
    m.recordPrep.mockResolvedValue({ undo: { batchIds: ["b9"], rows: [] }, portions: 6 });
    const { data } = await call("record_prep", { dishes: [{ recipeId: "r1", portions: 6 }] });
    expect(m.recordPrep).toHaveBeenCalledTimes(1);
    expect(data).toMatchObject({ ok: true, batchIds: ["b9"] });
    expect(data.duplicate).toBeUndefined();
    const { where } = m.entryFindMany.mock.calls[0][0] as { where: { mealPlan: { householdId: string } } };
    expect(where.mealPlan.householdId).toBe("h1");
  });

  it("doesn't take leftovers dated to an earlier day for an earlier run of this prep (GAP-114)", async () => {
    // Just logged with cookDay "planned": its cookedAt is the planned day,
    // so no entry's consumedAt matches it. Only the query's window keeps it
    // out, so this answers the query as the database would.
    const twoDaysAgo = new Date(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).setUTCHours(0, 0, 0, 0));
    const leftovers = prepRow("b1", "r1", 6, "2026-12-12", twoDaysAgo);
    m.batchFindMany.mockImplementationOnce(async (args) => {
      const { gte } = (args as { where: { cookedAt: { gte: Date } } }).where.cookedAt;
      return [leftovers].filter((batch) => batch.cookedAt >= gte);
    });
    m.entryFindMany.mockResolvedValueOnce([{ recipeId: "r1", consumedAt: new Date() }]);
    m.previewPrep.mockResolvedValue({ items: [] });
    m.recordPrep.mockResolvedValue({ undo: { batchIds: ["b9"], rows: [] }, portions: 6 });
    const { data } = await call("record_prep", { dishes: [{ recipeId: "r1", portions: 6 }] });
    expect(m.recordPrep).toHaveBeenCalledTimes(1);
    expect(data).toMatchObject({ ok: true, batchIds: ["b9"] });
    expect(data.duplicate).toBeUndefined();
  });

  it("still knows its own retry when a cook of the recipe came seconds before it", async () => {
    // A cook of r1 at cookedAt - 2 s, then a prep of r1 x 4 (b1): the cook's
    // stamp isn't b1's, so b1 is a prep, and this call is its retry.
    m.batchFindMany.mockResolvedValueOnce([prepRow("b1", "r1", 4, "2026-12-12")]);
    m.entryFindMany.mockResolvedValueOnce([{ recipeId: "r1", consumedAt: new Date(cookedAt.getTime() - 2000) }]);
    const { data } = await call("record_prep", { dishes: [{ recipeId: "r1", portions: 4 }] });
    expect(m.recordPrep).not.toHaveBeenCalled();
    expect(data).toMatchObject({ ok: true, duplicate: true, batchIds: ["b1"] });
  });
});

describe("add_missing_ingredients_to_shopping_list", () => {
  it("adds the preview's rows as the plan's own amounts, to a new list by default", async () => {
    m.previewMissing.mockResolvedValue({
      items: [
        { name: "Milk", missingQuantity: 2, unit: "l", note: null },
        { name: "Butter", missingQuantity: 250, unit: "g", note: "unsalted" },
      ],
    });
    m.addMissing.mockResolvedValue({ listId: "L1", addedCount: 2, toppedUpCount: 0 });
    const { data } = await call("add_missing_ingredients_to_shopping_list", { from: "2026-12-07", to: "2026-12-14" });
    expect(m.previewMissing).toHaveBeenCalledWith({ from: "2026-12-07", to: "2026-12-14" });
    const form = postedForm(m.addMissing);
    expect(form.get("targetListId")).toBe("__new_list__");
    expect(form.get("quantitiesSuggested")).toBe("1");
    expect(form.getAll("itemName")).toEqual(["Milk", "Butter"]);
    expect(form.getAll("itemNote")).toEqual(["", "unsalted"]);
    expect(data).toMatchObject({ ok: true, listId: "L1", addedCount: 2 });
  });

  it("asks for a range or a recipe", async () => {
    expect((await call("add_missing_ingredients_to_shopping_list", { from: "2026-12-07" })).isError).toBe(true);
    expect(m.previewMissing).not.toHaveBeenCalled();
  });
});
