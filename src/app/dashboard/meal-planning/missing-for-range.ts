import { prisma } from "@/lib/prisma";
import {
  computeMissingIngredients,
  type IngredientNeed,
} from "@/app/dashboard/meal-planning/missing-ingredients";
import {
  loadRecipeGraph,
  type RecipeGraphNode,
  expandFromGraph,
  portionsMultiplier,
} from "@/app/dashboard/meal-planning/recipe-expansion";
import { parseFreeformIngredients } from "@/app/dashboard/meal-planning/custom-meal-ingredients";
import type { MissingIngredientData } from "@/components/meal-planning/types";
import type { MealType } from "@/app/dashboard/meal-planning/meal-types";
import { addDays } from "@/app/dashboard/meal-planning/date-utils";
import { ingredientBaseName } from "@/lib/recipes/ingredient-match";
import { createInventoryLinker } from "@/lib/shopping/inventory-link";

// What the planner's week still needs from the shop: the shared read behind
// the review dialog's preview action (cooking-actions.ts) and the planner's
// "Add N missing" button (UX-91, counted on the server in page.tsx so the
// button never pops in after the week). `range` is already validated by
// parseMissingIngredientsRange; callers scope it to their own household.
// `mealType` narrows it to one meal of the day: Home's "Missing …" line
// (UX-HOME-3) asks about tonight's dinner only, not the day's lunch too.
//
// Kitchen loop: the scope is either a date range or one recipe at a portion
// count (the recipe sheet's "Add missing to list", for a household that
// cooks without planning). A recipe scope reads as one unplanned meal of
// that recipe and goes through the same expansion, fallback and diff below,
// so the two can't disagree. Its `servings` is the recipe's own, looked up
// (household-scoped) by the caller; the recipe graph is household-scoped
// too, so a foreign recipe id expands to nothing.
export type MissingIngredientsScope =
  | { from: Date; to: Date }
  | { recipeId: string; portions: number; servings: number };

export async function loadMissingIngredients(
  householdId: string,
  scope: MissingIngredientsScope,
  mealType?: MealType,
): Promise<{ items: MissingIngredientData[] }> {
  if ("recipeId" in scope) {
    const meal = { recipeId: scope.recipeId, portions: scope.portions, recipe: { servings: scope.servings } };
    return loadMissingForMeals(householdId, [meal], []);
  }
  const range = scope;
  // Filters on each entry's own `date` rather than looking up one MealPlan
  // by weekStartDate, so a range can span several weeks' MealPlan rows (or
  // start mid-week) — the same shape the meal-variety recap's query in
  // page.tsx already uses. The household scope goes through the entry's
  // MealPlan, the same `mealPlan: { householdId }` guard loadCookableEntry
  // uses. For the default "this week" range this selects the same entries
  // as the old single-MealPlan lookup: the planner only ever dates an entry
  // on one of its own plan's seven days (the week grid's day cells, and
  // copyWeekAction's day-offset shift in planner-actions.ts).
  //
  // Week picks (meals chosen for a week but not on a day yet) count too, so
  // a household can shop for the week before deciding which day is which:
  // every pick of a MealPlan whose week overlaps the range, scaled by its
  // portions exactly like an entry, and a custom pick's typed lines like a
  // custom meal's (GAP-99). A plan's week is [weekStartDate, +7 days), so it
  // overlaps `[from, to)` when it starts after `from - 7` and before `to`. A
  // pick has no slot, so a question about one meal of the day (`mealType`,
  // Home's tonight's dinner) leaves picks out.
  const [entries, picks] = await Promise.all([
    prisma.mealPlanEntry.findMany({
      where: {
        mealPlan: { householdId: householdId },
        date: { gte: range.from, lt: range.to },
        // GAP-58: a custom meal counts when it lists ingredients; one with
        // neither a recipe nor ingredients has nothing to shop for.
        OR: [{ recipeId: { not: null } }, { freeformIngredients: { not: null } }],
        ...(mealType ? { mealType } : {}),
      },
      select: {
        recipeId: true,
        freeformIngredients: true,
        portions: true,
        recipe: { select: { servings: true } },
      },
    }),
    mealType
      ? []
      : prisma.mealPlanPick.findMany({
          where: {
            mealPlan: { householdId, weekStartDate: { gt: addDays(range.from, -7), lt: range.to } },
            OR: [{ recipeId: { not: null } }, { freeformIngredients: { not: null } }],
          },
          select: {
            recipeId: true,
            freeformIngredients: true,
            portions: true,
            recipe: { select: { servings: true } },
          },
        }),
  ]);
  return loadMissingForMeals(householdId, entries, picks);
}

// One meal to shop for: a planned entry, a week pick, or (recipe scope) the
// recipe sheet's unplanned one. A custom meal has no recipe and lists its
// own lines.
type MissingMeal = {
  recipeId: string | null;
  freeformIngredients?: string | null;
  portions: number;
  recipe: { servings: number } | null;
};

async function loadMissingForMeals(
  householdId: string,
  entries: MissingMeal[],
  picks: MissingMeal[],
): Promise<{ items: MissingIngredientData[] }> {
  const meals = [
    ...entries.map((entry) => ({ ...entry, fromPick: false })),
    ...picks.map((pick) => ({ ...pick, fromPick: true })),
  ];
  // A recipe meal's ingredients are its recipe's, whatever else is stored;
  // only a recipe-less one reads its own typed lines.
  const recipeMeals = meals.filter((meal) => meal.recipeId !== null);
  const customLines = meals
    .filter((meal) => meal.recipeId === null)
    .flatMap((meal) =>
      parseFreeformIngredients(meal.freeformIngredients).map((line) => ({ ...line, fromPick: meal.fromPick })),
    );

  if (recipeMeals.length === 0 && customLines.length === 0) {
    return { items: [] };
  }

  // Each entry's recipeId is expanded recursively — its own ingredients plus
  // every ingredient contributed by its sub-recipes (see RecipeComponent in
  // schema.prisma) — into one flat list. See recipe-expansion.ts.
  //
  // The multiplier scales the recipe's as-written ingredient quantities down
  // (or up) to how many portions this specific entry is cooking — see
  // MealPlanEntry.portions' doc comment in schema.prisma. Two entries of the
  // same 4-portion recipe each cooking 2 portions (e.g. lasagna for Thursday
  // dinner and Friday lunch) therefore total 1 full batch, not 2. The ratio
  // itself (and its no-scaling fallback) is portionsMultiplier in
  // recipe-expansion.ts.
  //
  // PERF-1: this used to call expandRecipeIngredients (one loadRecipeGraph
  // query each) once per entry, so a week with several planned meals issued
  // one query per entry on every preview. Loading the graph once for the
  // whole range and walking it per entry with expandFromGraph keeps the
  // same expansion (cycle handling, scaling, component recipes) at one
  // query total.
  // Custom meals only (GAP-58) need no recipe graph, so skip its query.
  const recipesById =
    recipeMeals.length > 0 ? await loadRecipeGraph(householdId) : new Map<string, RecipeGraphNode>();
  const expanded = recipeMeals.flatMap((meal) =>
    expandFromGraph(
      recipesById,
      meal.recipeId!,
      portionsMultiplier(meal.portions, meal.recipe?.servings),
      new Set(),
      0,
    ).map((ingredient) => ({ ...ingredient, fromPick: meal.fromPick })),
  );

  // An ingredient can be unlinked (Don't-track rows are already left out by
  // expandFromGraph): imported from a file without a confident match, or
  // left behind when its inventory item was deleted (the relation is
  // `onDelete: SetNull`). Custom meals' typed
  // lines never have a link. Those go through the resolver every entry
  // point shares (src/lib/item-resolve.ts) against the household's current
  // inventory and learned aliases, linking only confident hits (an exact
  // name or an alias); with no UI here to show a guess, a fold ("eggs" →
  // Egg, but also "cream" → Creamer) or a fuzzy-only hit stays a name.
  // Items and aliases are read once for the whole range, and only when
  // something is unlinked.
  const hasLoose = customLines.length > 0 || expanded.some((ingredient) => !ingredient.inventoryItemId);
  const [looseItems, aliases] = hasLoose
    ? await Promise.all([
        prisma.inventoryItem.findMany({
          where: { householdId: householdId },
          include: { unitConversions: { select: { fromUnit: true, factor: true } } },
        }),
        prisma.itemAlias.findMany({
          where: { householdId: householdId },
          select: { normalizedName: true, inventoryItemId: true },
        }),
      ])
    : [[], []];
  const linkLoose = createInventoryLinker(looseItems, aliases);
  const looseByName = (name: string) => linkLoose(ingredientBaseName(name));

  const needs: IngredientNeed[] = expanded.map((ingredient) => {
    if (ingredient.inventoryItemId) {
      return {
        key: ingredient.inventoryItemId,
        name: ingredient.inventoryItemName ?? ingredient.name,
        unit: ingredient.unit,
        quantity: ingredient.quantity,
        onHandQuantity: ingredient.onHandQuantity ?? 0,
        onHandUnit: ingredient.onHandUnit,
        conversions: ingredient.conversions,
        note: ingredient.note,
        fromPick: ingredient.fromPick,
      };
    }
    const loose = looseByName(ingredient.name);
    return {
      key: loose ? loose.id : `name:${ingredient.name.toLowerCase()}`,
      name: loose?.name ?? ingredient.name,
      unit: ingredient.unit,
      quantity: ingredient.quantity,
      onHandQuantity: loose?.quantity ?? 0,
      onHandUnit: loose?.unit ?? null,
      conversions: loose?.unitConversions ?? [],
      note: ingredient.note,
      fromPick: ingredient.fromPick,
    };
  });

  // GAP-58: a custom meal's typed lines have no recipe link, so they take
  // the name match above, unscaled (a custom meal has no portions).
  for (const line of customLines) {
    const loose = looseByName(line.name);
    needs.push({
      key: loose ? loose.id : `name:${line.name.toLowerCase()}`,
      name: loose?.name ?? line.name,
      unit: line.unit,
      quantity: line.quantity,
      onHandQuantity: loose?.quantity ?? 0,
      onHandUnit: loose?.unit ?? null,
      conversions: loose?.unitConversions ?? [],
      note: null,
      fromPick: line.fromPick,
      fromCustom: true,
    });
  }

  // Only ingredients the household doesn't already have enough of are
  // proposed — never an item that's already sufficiently stocked. This
  // aggregate/diff/filter/sort step is pure — see missing-ingredients.ts.
  return { items: computeMissingIngredients(needs) };
}
