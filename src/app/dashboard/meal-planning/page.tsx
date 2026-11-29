import { Suspense, cache } from "react";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import { getDictionary, getLocale, type Dictionary } from "@/lib/i18n/get-dictionary";
import { MealPlanningView } from "@/components/meal-planning/meal-planning-view";
import { WeekPlanner } from "@/components/meal-planning/week-planner";
import { RecipeManager } from "@/components/meal-planning/recipe-manager";
import { CookNowList } from "@/components/meal-planning/cook-now-list";
import { PrepTab } from "@/components/meal-planning/prep-tab";
import { MealVarietyRecap } from "@/components/meal-planning/meal-variety-recap";
import { MealNutritionRecap } from "@/components/meal-planning/meal-nutrition-recap";
import { getWeekStart, isDateKey, parseDateKey, toDateKey } from "@/app/dashboard/meal-planning/date-utils";
import { computeMealVarietyRecap } from "@/app/dashboard/meal-planning/meal-variety-calc";
import { computeNutritionRecap } from "@/app/dashboard/meal-planning/nutrition-recap-calc";
import { getCookableRecipes } from "@/app/dashboard/meal-planning/cookable-recipes";
import { getRecipeCookedStats } from "@/app/dashboard/meal-planning/recipe-cooked-stats";
import { getRecipePlannedDates } from "@/app/dashboard/meal-planning/recipe-planned-dates";
import { getActiveBatches } from "@/app/dashboard/meal-planning/prepared-batches";
import { MAX_PREP_DISHES } from "@/app/dashboard/meal-planning/prepared-batch-calc";
import { computeRecipeCost, type RecipeCost, type RecipeCostPurchase } from "@/app/dashboard/meal-planning/recipe-cost";
import { getExpiryStatus } from "@/lib/inventory/expiry";
import { getStockStatus } from "@/lib/stock-status";
import { parseMealTypes } from "@/app/dashboard/meal-planning/meal-types";
import { parseRecipeTags, parseWeekdayTags, type RecipeTag } from "@/lib/recipe-tags";
import { computeUseItUpSuggestions, type FlaggedInventoryItem } from "@/lib/inventory/use-it-up-calc";
import { RECIPE_CATALOG } from "@/lib/recipe-catalog/data";
import { toDiscoverContext } from "@/lib/recipe-catalog/pantry";
import { rankCatalogRecipes } from "@/lib/recipe-catalog/rank";
import type { ItemUnitConversionLike } from "@/lib/units";
import { loadMissingIngredients } from "@/app/dashboard/meal-planning/missing-for-range";
import { parseMissingIngredientsRange, weekRange } from "@/app/dashboard/meal-planning/missing-ingredients";
import { carryOverPastPicks, loadWeekPicks } from "@/app/dashboard/meal-planning/week-picks";
import { PageTitle } from "@/components/dashboard/page-title";
import { LazyDialogErrorMessage } from "@/components/ui/lazy-dialog";

// Same reasoning as inventory/page.tsx's maxDuration: Vercel caps a Server
// Action's own runtime at 15s by default, and two actions this page's
// triggers invoke run the AI provider chain with a 50s shared deadline —
// importRecipeFromPhotoAction (recipe-photo-actions.ts, the recipe form's
// "Import from a photo") and suggestRecipeIdeasAction (discover-actions.ts,
// the Discover sheet's "Ask for ideas"). A "use server" file can only export
// async functions, so the limit has to live on this route, which Next.js/
// Vercel honor as those actions' own timeout. No effect outside Vercel.
export const maxDuration = 60;

type MealPlanningDict = Dictionary["mealPlanning"];

// SCALE-J: `recipes` is the one dataset every tab needs — Planner for the
// day-slot pickers, Recipes for the recipe list/ingredient autocomplete,
// and Cook for both its own listing and (via getCookableRecipes, called
// separately below since it needs its own extra per-recipe expansion
// queries) what to check against inventory. `mealPlan` (Planner's other
// need) and `inventoryItems` (Recipes'/Cook's other need) are cheap to
// batch in alongside it, so all three Suspense-isolated tab sections below
// share one `cache()`-wrapped fetcher instead of one query each — the same
// convention as getInventoryData on the inventory page. `weekStartKey`
// (not a `Date`) is the cache key, matching every other cached fetcher in
// this app that takes more than a bare id — React's `cache()` matches
// arguments by identity, and two `Date` instances for the same day aren't
// the same reference.
const getMealPlanningCoreData = cache(async (householdId: string, weekStartKey: string) => {
  const weekStart = parseDateKey(weekStartKey);

  // Week picks' carry-over (week-picks.ts) runs before this week's plan is
  // read, so picks left in a week that has ended show up in today's week on
  // this same load. The other queries don't depend on it.
  let carriedCount = 0;
  const [recipes, mealPlan, activeShoppingLists, inventoryItems] = await Promise.all([
    prisma.recipe.findMany({
      where: { householdId },
      include: {
        ingredients: true,
        components: { include: { componentRecipe: { select: { id: true, name: true } } } },
      },
      orderBy: { name: "asc" },
    }),
    carryOverPastPicks(householdId, new Date()).then((count) => {
      carriedCount = count;
      return prisma.mealPlan.findFirst({
        where: { householdId, weekStartDate: weekStart },
        include: {
          // The tray, in the order they were picked.
          picks: {
            select: {
              id: true,
              recipeId: true,
              freeformName: true,
              portions: true,
              carriedFromWeek: true,
              createdByUserId: true,
              recipe: { select: { name: true } },
            },
            orderBy: { createdAt: "asc" },
          },
          entries: {
            // Only what the planner and nutrition recap read — not the
            // recipe's instructions and the rest of its columns, per entry.
            include: {
              recipe: {
                select: {
                  name: true,
                  caloriesPerServing: true,
                  proteinGramsPerServing: true,
                  carbsGramsPerServing: true,
                  fatGramsPerServing: true,
                },
              },
            },
            orderBy: { date: "asc" },
          },
        },
      });
    }),
    prisma.shoppingList.findMany({
      where: { householdId, status: "ACTIVE" },
      orderBy: { createdAt: "desc" },
      select: { id: true, name: true },
    }),
    // Feeds the ingredient-name autocomplete in RecipeFormDialog (name, unit)
    // and the "use it up" suggestion chips below (id, quantity,
    // lowStockThreshold, expiresAt) and each recipe's estimated cost
    // (lastKnownPrice, GAP-15) — one query covers all three rather than
    // fetching the household's inventory again for each.
    prisma.inventoryItem.findMany({
      where: { householdId },
      select: {
        id: true,
        name: true,
        unit: true,
        quantity: true,
        lowStockThreshold: true,
        expiresAt: true,
        lastKnownPrice: true,
        // Week picks' freshness signal (pickFreshness in week-picks-spread.ts).
        shelfLifeDays: true,
        category: true,
      },
    }),
  ]);

  // Display shape shared by all three tabs — computed once here rather than
  // in each Suspense-isolated section below.
  const recipeRows = recipes.map((recipe) => ({
    id: recipe.id,
    name: recipe.name,
    instructions: recipe.instructions,
    sourceUrl: recipe.sourceUrl,
    notes: recipe.notes,
    servings: recipe.servings,
    caloriesPerServing: recipe.caloriesPerServing,
    proteinGramsPerServing: recipe.proteinGramsPerServing,
    carbsGramsPerServing: recipe.carbsGramsPerServing,
    fatGramsPerServing: recipe.fatGramsPerServing,
    isFavorite: recipe.isFavorite,
    cookSoonAt: recipe.cookSoonAt ? recipe.cookSoonAt.toISOString() : null,
    createdAt: recipe.createdAt.toISOString(),
    // GAP-29: re-parsed on read too, so a key since removed from
    // RECIPE_TAGS is dropped here instead of rendering as a raw key.
    tags: parseRecipeTags(recipe.tags),
    mealTypes: parseMealTypes(recipe.mealTypes),
    ingredients: recipe.ingredients.map((ingredient) => ({
      id: ingredient.id,
      name: ingredient.name,
      quantity: ingredient.quantity,
      unit: ingredient.unit,
      inventoryItemId: ingredient.inventoryItemId,
      untracked: ingredient.untracked,
      rawText: ingredient.rawText,
      note: ingredient.note,
    })),
    components: recipe.components.map((component) => ({
      id: component.id,
      componentRecipeId: component.componentRecipeId,
      componentRecipeName: component.componentRecipe.name,
      quantity: component.quantity,
    })),
  }));

  const entries = (mealPlan?.entries ?? []).map((entry) => ({
    id: entry.id,
    date: toDateKey(entry.date),
    mealType: entry.mealType,
    recipeId: entry.recipeId,
    recipeName: entry.recipe?.name ?? null,
    freeformName: entry.freeformName,
    freeformIngredients: entry.freeformIngredients,
    note: entry.note,
    portions: entry.portions,
    consumedAt: entry.consumedAt ? entry.consumedAt.toISOString() : null,
    preparedBatchId: entry.preparedBatchId,
  }));

  // Feeds the "nutrition recap" (BACKLOG GAP-2) — scoped to just the
  // currently-displayed week's entries (mealPlan.entries above, already
  // filtered by weekStartDate), unlike the variety recap's independent
  // trailing-30-day window. Reuses the recipe fields already joined onto
  // each entry via `include: { recipe: true }` rather than a separate query.
  const nutritionRecapTotals = computeNutritionRecap(
    (mealPlan?.entries ?? []).map((entry) => ({
      recipeId: entry.recipeId,
      portions: entry.portions,
      caloriesPerServing: entry.recipe?.caloriesPerServing ?? null,
      proteinGramsPerServing: entry.recipe?.proteinGramsPerServing ?? null,
      carbsGramsPerServing: entry.recipe?.carbsGramsPerServing ?? null,
      fatGramsPerServing: entry.recipe?.fatGramsPerServing ?? null,
    })),
  );

  return {
    recipes,
    recipeRows,
    entries,
    picks: mealPlan?.picks ?? [],
    carriedCount,
    activeShoppingLists,
    inventoryItems,
    nutritionRecapTotals,
  };
});

// SCALE-J: a trailing-30-day window across all weeks, independent of
// whichever week is currently displayed — see
// docs/archive/JOY_GAP_BACKLOG.md item 5. Rendered by PlannerTabSection, so
// it reveals together with the planner (see there).
async function MealVarietyRecapSection({
  householdId,
  dict,
}: {
  householdId: string;
  dict: MealPlanningDict;
}) {
  const now = new Date();
  const varietyWindowStart = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const varietyEntries = await prisma.mealPlanEntry.findMany({
    where: { mealPlan: { householdId }, date: { gte: varietyWindowStart, lte: now } },
    select: { date: true, recipeId: true },
  });
  const { distinctRecipeCount } = computeMealVarietyRecap({ entries: varietyEntries, now });
  if (distinctRecipeCount === 0) return null;
  return <MealVarietyRecap count={distinctRecipeCount} dict={dict} />;
}

// GAP-2: week-scoped, so unlike MealVarietyRecapSection it reads from the
// shared core fetch rather than running its own query. Rendered by
// PlannerTabSection like the variety recap.
async function MealNutritionRecapSection({
  householdId,
  dict,
  weekStartKey,
}: {
  householdId: string;
  dict: MealPlanningDict;
  weekStartKey: string;
}) {
  const { nutritionRecapTotals } = await getMealPlanningCoreData(householdId, weekStartKey);
  if (nutritionRecapTotals.contributingEntryCount === 0) return null;
  return <MealNutritionRecap totals={nutritionRecapTotals} weekStartKey={weekStartKey} dict={dict} />;
}

async function PlannerTabSection({
  householdId,
  userId,
  requiredTags,
  weekdayTags,
  dict,
  weekStartKey,
}: {
  householdId: string;
  userId: string;
  // GAP-71: Household.requiredTags, already parsed.
  requiredTags: RecipeTag[];
  // GAP-95: Household.weekdayTags, already parsed (seven, Monday first).
  weekdayTags: (RecipeTag | null)[];
  dict: MealPlanningDict;
  weekStartKey: string;
}) {
  const [
    { recipes, recipeRows, entries, picks: pickRows, carriedCount, activeShoppingLists, inventoryItems },
    batches,
    locale,
    recipeCooked,
    planTemplates,
    anyPlannedMeal,
  ] = await Promise.all([
      getMealPlanningCoreData(householdId, weekStartKey),
      getActiveBatches(householdId),
      getLocale(),
      // UX-96: the add-meal sheet lists recently cooked recipes first.
      getRecipeCookedStats(householdId),
      // GAP-52: saved week templates for the ⋯ menu's "Plan from template".
      prisma.mealPlanTemplate.findMany({
        where: { householdId },
        select: { id: true, name: true, _count: { select: { entries: true } } },
        orderBy: { name: "asc" },
      }),
      // UX-171: the search field has something to search only once the
      // household has planned a meal in any week, not just this one.
      prisma.mealPlanEntry.findFirst({ where: { mealPlan: { householdId } }, select: { id: true } }),
    ]);
  // UX-91: the count behind the planner's "Add N missing" button. Skipped
  // (no query) for a week with no recipe and no custom-meal ingredients
  // (GAP-58) planned, where nothing can be missing.
  // Week picks count too: a picked recipe is shopped for before it has a day.
  const weekDates = parseMissingIngredientsRange(weekRange(weekStartKey));
  const [missingCount, picks] = await Promise.all([
    weekDates && (entries.some((entry) => entry.recipeId || entry.freeformIngredients) || pickRows.some((pick) => pick.recipeId))
      ? loadMissingIngredients(householdId, weekDates).then((result) => result.items.length)
      : 0,
    loadWeekPicks({ householdId, userId, picks: pickRows, recipes, inventoryItems, now: new Date() }),
  ]);
  // The two recaps sit below the week (on a phone the week bar and today
  // come first, DESIGN.md M6), inside the planner's Suspense boundary
  // rather than each in their own. With their own boundaries they streamed
  // in above the tab bar after the first paint: a fixed-height skeleton
  // (UX-21) kept a recap that arrived from pushing the planner down, but
  // an empty or dismissed one (the usual case) still collapsed its slot
  // and pulled the tabs and the planner up, which pushed /meal-planning
  // over UX-42's CLS budget on a slow CPU (e2e/cls.spec.ts). Here the
  // planner skeleton is swapped for recaps + planner in one go, so nothing
  // already on screen moves. The async recaps are siblings, so their
  // queries still run in parallel with this one's.
  return (
    <div className="flex flex-col gap-6">
      <WeekPlanner
        dict={dict}
        locale={locale}
        weekStartKey={weekStartKey}
        recipes={recipeRows}
        recipeCooked={recipeCooked}
        entries={entries}
        picks={picks}
        carriedCount={carriedCount}
        hasPlannedMeals={anyPlannedMeal !== null}
        activeShoppingLists={activeShoppingLists}
        batches={batches}
        missingCount={missingCount}
        requiredTags={requiredTags}
        weekdayTags={weekdayTags}
        planTemplates={planTemplates.map((t) => ({ id: t.id, name: t.name, entryCount: t._count.entries }))}
      />
      <MealVarietyRecapSection householdId={householdId} dict={dict} />
      <MealNutritionRecapSection householdId={householdId} dict={dict} weekStartKey={weekStartKey} />
    </div>
  );
}

function PlannerTabSkeleton({ label }: { label: string }) {
  return (
    <div className="list-bleed grid animate-pulse gap-3 sm:grid-cols-[repeat(auto-fit,minmax(16rem,1fr))]" role="status" aria-label={label}>
      {Array.from({ length: 7 }).map((_, i) => (
        <div key={i} className="h-48 rounded-lg border bg-muted/40" />
      ))}
    </div>
  );
}

async function RecipesTabSection({
  householdId,
  currencyCode,
  requiredTags,
  dict,
  weekStartKey,
}: {
  householdId: string;
  // GAP-13: labels the recipe cost lines; null keeps plain numbers.
  currencyCode: string | null;
  // GAP-71: Household.requiredTags, already parsed.
  requiredTags: RecipeTag[];
  dict: MealPlanningDict;
  weekStartKey: string;
}) {
  // GAP-46: its own groupBy, only run on this tab, like the cost inputs below.
  // GAP-55: and one query for the upcoming plan dates, for the same reason.
  const [{ recipes, recipeRows, inventoryItems, activeShoppingLists }, locale, recipeCooked, recipePlanned] = await Promise.all([
    getMealPlanningCoreData(householdId, weekStartKey),
    getLocale(),
    getRecipeCookedStats(householdId),
    getRecipePlannedDates(householdId),
  ]);
  // Recipe discovery: the context the Discover sheet's first list is ranked
  // from, mapped from the core data's inventory and recipes rather than
  // queried again, so the sheet opens with its list in place.
  const discoverContext = toDiscoverContext(
    inventoryItems,
    recipes.map((recipe) => recipe.name),
    new Date().getTime(),
  );

  const ingredientNames = [...new Set(inventoryItems.map((item) => item.name))].sort();
  // Lets the ingredient row preselect a unit once the name matches a known
  // inventory item — keyed case-insensitively since the combo field also
  // accepts free-typed names that may not match an option's exact casing.
  const ingredientUnits: Record<string, string> = {};
  for (const item of inventoryItems) {
    const key = item.name.toLowerCase();
    if (!(key in ingredientUnits)) ingredientUnits[key] = item.unit;
  }

  // "Use it up" suggestions (BACKLOG GAP-1) — a read-only nudge distinct from
  // the Cook tab's cookable-recipe list: this ranks by overlap with what's
  // expiring/low rather than by "almost everything on hand," so a recipe can
  // appear here while still missing plenty of other ingredients. Reuses the
  // same `inventoryItems` fetch already loaded above (via getMealPlanningCoreData's
  // cache()) instead of a separate query. `quantity` is passed through (not
  // folded into the pre-filter below) so computeUseItUpSuggestions' reasonFor
  // can gate out zero-quantity items — see its comment for why that gate
  // matters (an ingredient auto-created at quantity 0 is always "out," which
  // is backwards for a "use it up" suggestion). The pre-filter drops them
  // too: item names aren't unique, so a zero-quantity "Milk" left in the
  // list could win the by-name match for an unlinked ingredient and hide an
  // on-hand, expiring "Milk" with the same name.
  const now = new Date();
  const flaggedInventoryItems: FlaggedInventoryItem[] = inventoryItems
    .map((item) => ({
      id: item.id,
      name: item.name,
      quantity: item.quantity,
      expiryStatus: getExpiryStatus(item.expiresAt, now.getTime()),
      stockStatus: getStockStatus(item.quantity, item.lowStockThreshold),
    }))
    .filter(
      (item) =>
        item.quantity > 0 &&
        (item.expiryStatus !== null || item.stockStatus !== "in"),
    );
  // The Discover sheet's opening list: no search and no tags, so "good with
  // what you have" (or the featured set when nothing overlaps). Searches
  // after that go through searchRecipeCatalogAction. The catalog itself
  // stays on the server; only these results reach the client.
  const discoverInitial = rankCatalogRecipes(RECIPE_CATALOG, discoverContext.pantry, {
    query: "",
    tags: [],
    locale,
    savedNames: discoverContext.savedNames,
  });
  const useItUpSuggestions = computeUseItUpSuggestions(
    recipes.map((recipe) => ({
      recipeId: recipe.id,
      recipeName: recipe.name,
      isFavorite: recipe.isFavorite,
      // A "Don't track" row (MATCH-2) is never something to use up.
      ingredients: recipe.ingredients
        .filter((ingredient) => !ingredient.untracked)
        .map((ingredient) => ({
          name: ingredient.name,
          inventoryItemId: ingredient.inventoryItemId,
        })),
    })),
    flaggedInventoryItems,
  );

  // GAP-15: an estimated cost per recipe from each linked ingredient's
  // lastKnownPrice, joined in memory against the same cached inventory fetch
  // rather than a nested include on the recipe query (which the Planner and
  // Cook tabs would pay for too). lastKnownPrice is the price of one of
  // the item's unit (BUG-3), but older rows hold other meanings, so
  // computeRecipeCost also needs the purchased lines themselves to tell
  // which one it is — see its doc comment. That's the one extra query here, only
  // run on this tab, and narrowed to the inventory items some recipe
  // actually links to (and that have a price at all) so it doesn't pull
  // the household's whole purchase history. Newest-first so
  // unitPriceFromLastPurchase picks the most recent matching line.
  // Keyed by recipe id and only holding recipes where at least one
  // ingredient could be priced, so RecipeManager simply shows nothing for
  // the rest. Only a recipe's own ingredients count, not its sub-recipes',
  // same as the nutrition line it sits under.
  const inventoryById = new Map(inventoryItems.map((item) => [item.id, item]));
  const pricedLinkedItemIds = [
    ...new Set(
      recipes.flatMap((recipe) =>
        recipe.ingredients
          .map((ingredient) => ingredient.inventoryItemId)
          .filter((id): id is string => id !== null && inventoryById.get(id)?.lastKnownPrice != null),
      ),
    ),
  ];
  // MATCH-3: the same priced items' saved unit conversions, fetched once
  // alongside, so "300 g" of flour counted in pcs can still be priced.
  const [purchasedLines, unitConversions] =
    pricedLinkedItemIds.length > 0
      ? await Promise.all([
          prisma.shoppingListItem.findMany({
            where: {
              shoppingList: { householdId },
              inventoryItemId: { in: pricedLinkedItemIds },
              purchased: true,
              estimatedPrice: { not: null },
            },
            select: { inventoryItemId: true, quantity: true, unit: true, estimatedPrice: true },
            orderBy: { createdAt: "desc" },
          }),
          prisma.itemUnitConversion.findMany({
            where: { inventoryItemId: { in: pricedLinkedItemIds }, inventoryItem: { householdId } },
            select: { inventoryItemId: true, fromUnit: true, factor: true },
          }),
        ])
      : [[], []];
  const conversionsByItemId = new Map<string, ItemUnitConversionLike[]>();
  for (const conversion of unitConversions) {
    const list = conversionsByItemId.get(conversion.inventoryItemId) ?? [];
    list.push(conversion);
    conversionsByItemId.set(conversion.inventoryItemId, list);
  }
  const purchasesByItemId = new Map<string, RecipeCostPurchase[]>();
  for (const line of purchasedLines) {
    if (line.inventoryItemId === null || line.estimatedPrice === null) continue;
    const list = purchasesByItemId.get(line.inventoryItemId) ?? [];
    list.push({ quantity: line.quantity, unit: line.unit, price: line.estimatedPrice });
    purchasesByItemId.set(line.inventoryItemId, list);
  }

  const recipeCosts: Record<string, RecipeCost> = {};
  for (const recipe of recipes) {
    const cost = computeRecipeCost(
      recipe.ingredients.map((ingredient) => {
        const item = ingredient.inventoryItemId ? inventoryById.get(ingredient.inventoryItemId) : undefined;
        return {
          untracked: ingredient.untracked,
          quantity: ingredient.quantity,
          unit: ingredient.unit,
          inventoryItem: item
            ? {
                unit: item.unit,
                lastKnownPrice: item.lastKnownPrice,
                purchases: purchasesByItemId.get(item.id) ?? [],
                conversions: conversionsByItemId.get(item.id) ?? [],
              }
            : null,
        };
      }),
      recipe.servings,
    );
    if (cost) recipeCosts[recipe.id] = cost;
  }

  return (
    <RecipeManager
      dict={dict}
      locale={locale}
      currencyCode={currencyCode}
      recipes={recipeRows}
      recipeCosts={recipeCosts}
      recipeCooked={recipeCooked}
      recipePlanned={recipePlanned}
      useItUpSuggestions={useItUpSuggestions}
      ingredientNames={ingredientNames}
      ingredientUnits={ingredientUnits}
      plannerWeekStartKey={weekStartKey}
      requiredTags={requiredTags}
      // GAP-54: same two keys as recipe-photo-actions.ts's provider chain;
      // there is no OCR fallback, so no key means no button.
      photoImportConfigured={Boolean(process.env.GEMINI_API_KEY || process.env.ANTHROPIC_API_KEY)}
      discoverInitial={discoverInitial}
      activeShoppingLists={activeShoppingLists}
    />
  );
}

function RecipesTabSkeleton({ label }: { label: string }) {
  return (
    <div className="list-bleed flex animate-pulse flex-col gap-2" role="status" aria-label={label}>
      {Array.from({ length: 5 }).map((_, i) => (
        <div key={i} className="h-14 rounded-md border bg-muted/40" />
      ))}
    </div>
  );
}

// SCALE-J: getCookableRecipes depends on `recipes` (from the shared core
// fetch above) and then runs its own extra per-recipe expansion against
// inventory (one query per recipe, plus a loose-name fallback lookup — see
// its doc comment in cookable-recipes.ts), which can't join the core
// Promise.all above since it needs `recipes` already resolved. Isolating it
// in its own Suspense boundary keeps that extra round trip from delaying
// the Planner/Recipes tabs, which have no such dependency.
async function CookTabSection({
  householdId,
  dict,
  weekStartKey,
}: {
  householdId: string;
  dict: MealPlanningDict;
  weekStartKey: string;
}) {
  const { recipes, recipeRows } = await getMealPlanningCoreData(householdId, weekStartKey);
  const cookableRecipes = await getCookableRecipes(
    householdId,
    recipes.map((recipe) => ({ id: recipe.id, name: recipe.name, isFavorite: recipe.isFavorite })),
  );
  return (
    <CookNowList
      dict={dict}
      cookableRecipes={cookableRecipes}
      recipes={recipeRows}
      plannerWeekStartKey={weekStartKey}
    />
  );
}

function CookTabSkeleton({ label }: { label: string }) {
  return (
    <div className="list-bleed flex animate-pulse flex-col divide-y rounded-md border" role="status" aria-label={label}>
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="h-16 bg-muted/40" />
      ))}
    </div>
  );
}

// GAP-49: the active meal-prep batches are their own query (not part of the
// shared core fetch the other tabs wait on), so the Prep tab gets its own
// Suspense boundary like Cook now. The recipes come from the core fetch for
// the Record prep dialog's recipe picker.
async function PrepTabSection({
  householdId,
  dict,
  inventoryDict,
  weekStartKey,
}: {
  householdId: string;
  dict: MealPlanningDict;
  inventoryDict: Dictionary["inventory"];
  weekStartKey: string;
}) {
  const [{ recipeRows }, batches, locale] = await Promise.all([
    getMealPlanningCoreData(householdId, weekStartKey),
    getActiveBatches(householdId),
    getLocale(),
  ]);
  return (
    <PrepTab
      dict={dict}
      inventoryDict={inventoryDict}
      locale={locale}
      batches={batches}
      recipes={recipeRows}
      maxDishes={MAX_PREP_DISHES}
    />
  );
}

// The heading, the full-width Record prep button and a few batch cards.
function PrepTabSkeleton({ label }: { label: string }) {
  return (
    <div className="flex animate-pulse flex-col gap-3" role="status" aria-label={label}>
      <div className="h-14 rounded-md bg-muted/40" />
      <div className="h-11 rounded-lg border bg-muted/40" />
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} className="list-bleed h-36 rounded-xl border bg-muted/40" />
      ))}
    </div>
  );
}

export default async function MealPlanningPage(props: PageProps<"/dashboard/meal-planning">) {
  const [{ household, userId }, dict, searchParams] = await Promise.all([
    requireHousehold(),
    getDictionary(),
    props.searchParams,
  ]);

  const weekParam = searchParams.week;
  const weekParamValue = Array.isArray(weekParam) ? weekParam[0] : weekParam;
  const weekStart = isDateKey(weekParamValue) ? parseDateKey(weekParamValue) : getWeekStart(new Date());
  const weekStartKey = toDateKey(weekStart);

  return (
    // PERF-26: what a lazily loaded dialog says when its chunk can't be fetched.
    <LazyDialogErrorMessage message={dict.errors.generic}>
    <div className="flex flex-col gap-6">
      <div>
        <PageTitle>{dict.mealPlanning.title}</PageTitle>
        <p className="text-sm text-muted-foreground">{dict.mealPlanning.subtitle}</p>
      </div>

      <MealPlanningView
        dict={dict.mealPlanning}
        plannerTab={
          <Suspense key="planner-tab" fallback={<PlannerTabSkeleton label={dict.common.loading} />}>
            <PlannerTabSection
              householdId={household.id}
              userId={userId}
              requiredTags={parseRecipeTags(household.requiredTags)}
              weekdayTags={parseWeekdayTags(household.weekdayTags)}
              dict={dict.mealPlanning}
              weekStartKey={weekStartKey}
            />
          </Suspense>
        }
        recipesTab={
          <Suspense key="recipes-tab" fallback={<RecipesTabSkeleton label={dict.common.loading} />}>
            <RecipesTabSection
              householdId={household.id}
              currencyCode={household.currencyCode}
              requiredTags={parseRecipeTags(household.requiredTags)}
              dict={dict.mealPlanning}
              weekStartKey={weekStartKey}
            />
          </Suspense>
        }
        cookTab={
          <Suspense key="cook-tab" fallback={<CookTabSkeleton label={dict.common.loading} />}>
            <CookTabSection householdId={household.id} dict={dict.mealPlanning} weekStartKey={weekStartKey} />
          </Suspense>
        }
        prepTab={
          <Suspense key="prep-tab" fallback={<PrepTabSkeleton label={dict.common.loading} />}>
            <PrepTabSection
              householdId={household.id}
              dict={dict.mealPlanning}
              inventoryDict={dict.inventory}
              weekStartKey={weekStartKey}
            />
          </Suspense>
        }
      />
    </div>
    </LazyDialogErrorMessage>
  );
}
