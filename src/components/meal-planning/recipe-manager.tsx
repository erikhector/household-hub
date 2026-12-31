"use client";

import { useCallback, useEffect, useMemo, useOptimistic, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { SHARE_URL_PARAM } from "@/lib/share-target";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Bookmark, CalendarPlus, ChefHat, ChevronRight, Compass, CookingPot, Copy, CopyPlus, Layers, ListChecks, ListPlus, Loader2, Pencil, Plus, Star, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button, wrappingButtonClass } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MEAL_TYPES, type MealType } from "@/app/dashboard/meal-planning/meal-types";
import { RECIPE_TAGS, isRecipeTag, recipeMatchesTag, type RecipeTag } from "@/lib/recipe-tags";
import { LinkedText } from "@/components/shared/linked-text";
import { useUndoableDelete } from "@/components/shared/use-undoable-delete";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";
import { undoToastAction } from "@/components/shared/undo-toast-action";
import {
  createDialogHandle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  type DialogHandle,
} from "@/components/ui/dialog";
import { PrimaryAction } from "@/components/dashboard/primary-action";
import { formatCookQuantity, splitSteps } from "@/lib/cook-mode-calc";
import { LazyDialog, openLazyDialog, preloadOnIntent } from "@/components/ui/lazy-dialog";
import {
  loadAddToPlanDialog,
  loadCookModeDialog,
  loadDiscoverSheet,
  loadMarkCookedDialog,
  loadMissingIngredientsDialog,
  loadRecipeFileImportDialog,
  loadRecipeFormDialog,
} from "@/components/meal-planning/lazy-dialogs";
import { useOpenWithRecipe, useRecipeText } from "@/components/meal-planning/use-recipe-detail";
import { UseItUpSuggestions } from "@/components/meal-planning/use-it-up-suggestions";
import {
  deleteRecipeAction,
  duplicateRecipeAction,
  toggleRecipeFavoriteAction,
  toggleRecipeCookSoonAction,
} from "@/app/dashboard/meal-planning/recipe-actions";
import { cn } from "@/lib/utils";
import { format, formatDecimal, plural } from "@/lib/i18n/format";
import type { ActiveShoppingListOption, RecipeData, UseItUpSuggestionData } from "@/components/meal-planning/types";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import type { Locale } from "@/lib/i18n/locales";
import type { RecipeCost } from "@/app/dashboard/meal-planning/recipe-cost";
import { createMoneyFormat } from "@/lib/currency";
import type { RecipeCookedStats } from "@/app/dashboard/meal-planning/recipe-cooked-stats";
import type { RecipePlannedDate } from "@/app/dashboard/meal-planning/recipe-planned-dates";
import type { CatalogResult } from "@/lib/recipe-catalog/rank";
import type { FileRecipe } from "@/lib/recipe-import/parse-file";
import { formatRecipeText } from "@/lib/recipe-text";
import { normalizeSourceUrl, sourceHost } from "@/lib/recipe-source";
import { useUnitLabel } from "@/components/units-provider";
import { hasFahrenheit, hasUsAmounts, toMetricAmount, withCelsius } from "@/lib/recipes/metric";
import { MetricToggle } from "@/components/meal-planning/metric-toggle";
import { itemPageHref } from "@/lib/inventory/item-page-origin";
import { MascotEmptyState } from "@/components/brand/mascot-empty-state";

import { splitCookSoon } from "@/app/dashboard/meal-planning/cook-soon";
import { recipeMatchesQuery } from "@/app/dashboard/meal-planning/recipe-search";
import { RECIPE_SORTS, isRecipeSort, sortRecipes, type RecipeSort } from "@/app/dashboard/meal-planning/recipe-sort";
import { COOK_PARAM } from "@/app/dashboard/meal-planning/meal-types";

type MealPlanningDict = Dictionary["mealPlanning"];

// Tag filter's "no filter" value — a sentinel that can't collide with a
// RecipeTag key, same as inventory-client.tsx's.
const ALL = "__all__";

const mealTypeDictKey = {
  BREAKFAST: "mealTypeBreakfast",
  LUNCH: "mealTypeLunch",
  DINNER: "mealTypeDinner",
  SNACK: "mealTypeSnack",
} as const;

const recipeSortDictKey = {
  name: "recipeSortName",
  lastCooked: "recipeSortLastCooked",
  mostCooked: "recipeSortMostCooked",
  newest: "recipeSortNewest",
} as const satisfies Record<RecipeSort, keyof MealPlanningDict>;

function isMealType(value: string): value is MealType {
  return (MEAL_TYPES as readonly string[]).includes(value);
}

export function RecipeManager({
  dict,
  locale,
  currencyCode,
  recipes,
  recipeCosts,
  recipeCooked,
  recipePlanned,
  useItUpSuggestions,
  ingredientNames,
  ingredientUnits,
  plannerWeekStartKey,
  requiredTags,
  photoImportConfigured,
  discoverInitial,
  activeShoppingLists,
}: {
  dict: MealPlanningDict;
  locale: Locale;
  // GAP-13: the household's display currency; null keeps plain numbers.
  currencyCode?: string | null;
  recipes: RecipeData[];
  // GAP-15: keyed by recipe id. A recipe with no entry had no ingredient
  // that could be priced and shows no cost line — see page.tsx.
  recipeCosts: Record<string, RecipeCost>;
  // GAP-46: keyed by recipe id; a never-cooked recipe has no entry and
  // shows no line.
  recipeCooked: Record<string, RecipeCookedStats>;
  // GAP-55: keyed by recipe id; an unplanned recipe has no entry.
  recipePlanned: Record<string, RecipePlannedDate[]>;
  useItUpSuggestions: UseItUpSuggestionData[];
  ingredientNames: string[];
  ingredientUnits: Record<string, string>;
  // The week shown in the Planner tab, so AddToPlanDialog can say when it
  // saves into another week (UX-92).
  plannerWeekStartKey: string;
  // GAP-71: Household.requiredTags, for the Add to plan dialog's warning.
  requiredTags: RecipeTag[];
  // GAP-54: a vision provider key is set, so the recipe form offers
  // "Import from a photo".
  photoImportConfigured: boolean;
  // Recipe discovery: the catalog ranked by this household's pantry with no
  // search or filter, so the Discover sheet opens with its list in place.
  discoverInitial: CatalogResult[];
  // Kitchen loop: the target-list picker of a recipe's "Add missing to list".
  activeShoppingLists: ActiveShoppingListOption[];
}) {
  // MATCH-6: the item page links a recipe as `?tab=recipes&recipe=<id>`,
  // which opens the list searched down to that recipe.
  const searchParams = useSearchParams();
  const linkedRecipeId = searchParams.get("recipe");
  const router = useRouter();
  const pathname = usePathname();
  const [query, setQuery] = useState(() => recipes.find((recipe) => recipe.id === linkedRecipeId)?.name ?? "");
  // GAP-29: ALL or one RecipeTag key. Combines with the name search (both
  // must match); vegan implies vegetarian/dairy-free via recipeMatchesTag.
  const [tagFilter, setTagFilter] = useState<string>(ALL);
  // GAP-72: "all / one course", next to the tag filter.
  const [mealTypeFilter, setMealTypeFilter] = useState<string>(ALL);
  // GAP-80: per-visit only (nothing stored), and not a filter, so it never
  // changes the "no matches" copy.
  const [sort, setSort] = useState<RecipeSort>("name");
  // GAP-48: the id of a just-duplicated recipe. Its row opens the edit
  // dialog once it exists in the refreshed list, then clears this.
  const [editNewId, setEditNewId] = useState<string | null>(null);
  // UX-HOME-3: Home's "Start cooking" links here as
  // `?tab=recipes&recipe=<id>&cook=1`, which opens that recipe's cook mode
  // straight away. Read once at mount; the param is stripped once it has
  // opened, so a reload or Back doesn't reopen it.
  const [cookLinkedId, setCookLinkedId] = useState(() =>
    searchParams.get(COOK_PARAM) === "1" ? linkedRecipeId : null,
  );
  const onCookOpened = useCallback(() => {
    setCookLinkedId(null);
    const rest = new URLSearchParams(window.location.search);
    rest.delete(COOK_PARAM);
    const query = rest.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [pathname, router]);
  // Same formatter as the shopping list's and budget page's amounts:
  // locale-aware two decimals, with the household's currency symbol once
  // one is set (GAP-13). Built once here rather than per row.
  const numberFormat = useMemo(() => createMoneyFormat(locale, currencyCode), [locale, currencyCode]);
  const filteredRecipes = useMemo(
    () =>
      sortRecipes(
        recipes.filter(
          (recipe) =>
            recipeMatchesQuery(recipe, query) && (!isRecipeTag(tagFilter) || recipeMatchesTag(recipe.tags, tagFilter)) &&
            (!isMealType(mealTypeFilter) || recipe.mealTypes.includes(mealTypeFilter)),
        ),
        sort,
        recipeCooked,
      ),
    [recipes, query, tagFilter, mealTypeFilter, sort, recipeCooked],
  );
  // GAP-51: queued recipes pin to a "Cook soon" shelf above the list. The
  // shelf keeps its own oldest-queued-first order whatever the sort; only
  // the list below it follows the sort.
  const { shelf, rest } = useMemo(() => splitCookSoon(filteredRecipes), [filteredRecipes]);
  const renderRow = (recipe: RecipeData) => (
    <RecipeRow
      key={recipe.id}
      dict={dict}
      locale={locale}
      recipe={recipe}
      cost={recipeCosts[recipe.id] ?? null}
      cooked={recipeCooked[recipe.id] ?? null}
      planned={recipePlanned[recipe.id] ?? []}
      numberFormat={numberFormat}
      allRecipes={recipes}
      ingredientNames={ingredientNames}
      ingredientUnits={ingredientUnits}
      plannerWeekStartKey={plannerWeekStartKey}
      requiredTags={requiredTags}
      photoImportConfigured={photoImportConfigured}
      activeShoppingLists={activeShoppingLists}
      openEditOnMount={editNewId === recipe.id}
      onEditOpened={() => setEditNewId(null)}
      openCookOnMount={cookLinkedId === recipe.id}
      onCookOpened={onCookOpened}
      onDuplicated={setEditNewId}
    />
  );

  // UX-50: "New recipe" is the tab's one primary; with no recipes yet the
  // empty state holds it instead of the header.
  // PERF-26: the button stays in this chunk; the form (the page's biggest
  // dialog) loads on first use.
  const [newRecipeHandle] = useState(() => createDialogHandle());
  // GAP-67: a recipe link shared to Squirrel from another app lands here as
  // `?importUrl=…` (src/app/dashboard/share). Open "New recipe" with the
  // import field filled in, then strip the param so a reload doesn't reopen
  // it. Nothing is fetched until the user taps Import.
  const sharedUrl = searchParams.get(SHARE_URL_PARAM);
  // Seeded from the URL at mount, so the dialog's first render already has it.
  const [prefillUrl] = useState(sharedUrl ?? "");
  useEffect(() => {
    if (!sharedUrl) return;
    openLazyDialog(newRecipeHandle);
    const rest = new URLSearchParams(window.location.search);
    rest.delete(SHARE_URL_PARAM);
    router.replace(`${pathname}?${rest.toString()}`, { scroll: false });
  }, [sharedUrl, newRecipeHandle, pathname, router]);
  // GAP-67: the secondary way to fill the tab, from another app's export.
  const [fileImportHandle] = useState(() => createDialogHandle());
  const importFileButton = (
    <Button
      type="button"
      variant="outline"
      aria-haspopup="dialog"
      className={wrappingButtonClass}
      onClick={() => openLazyDialog(fileImportHandle)}
      {...preloadOnIntent(loadRecipeFileImportDialog)}
    >
      <Upload className="size-4" />
      {dict.importFileButton}
    </Button>
  );
  // Recipe discovery. The sheet hands a picked catalog recipe to a recipe
  // form of its own (create mode, pre-filled through `initialRecipe`), so
  // "New recipe" keeps its blank form and its shared-link prefill.
  const [discoverHandle] = useState(() => createDialogHandle());
  const [discoverFormHandle] = useState(() => createDialogHandle());
  // The pick the Discover form opens with, and whether a save goes on to
  // Add to plan. The form reads `initialRecipe` while it opens, from its
  // latest render, so the pick is committed first and the form opened by
  // the effect below: opening it from the same handler that sets the pick
  // would seed an already-mounted form with the previous pick.
  const [discoverPick, setDiscoverPick] = useState<{ recipe: FileRecipe; plan: boolean } | null>(null);
  useEffect(() => {
    if (discoverPick) openLazyDialog(discoverFormHandle);
  }, [discoverPick, discoverFormHandle]);
  // The id a Discover save created, held until the form has closed.
  const discoverCreatedId = useRef<string | null>(null);
  // Add to plan's picker for a recipe Discover just saved. It opens only
  // once the form has finished closing (onClosed), so the form's focus
  // return and history back() are done before the picker takes over.
  const [planTarget, setPlanTarget] = useState<{ id: string; name: string; servings: number } | null>(null);
  const [planOpen, setPlanOpen] = useState(false);
  const onDiscoverFormClosed = () => {
    const createdId = discoverCreatedId.current;
    discoverCreatedId.current = null;
    // Cancelled or saved, the pick is spent: clearing it means the form
    // can't open pre-filled with it again.
    if (createdId && discoverPick?.plan) {
      setPlanTarget({ id: createdId, name: discoverPick.recipe.name, servings: discoverPick.recipe.servings });
      setPlanOpen(true);
    }
    setDiscoverPick(null);
  };
  // The saved recipe as the refreshed list has it (the user may have
  // renamed it in the form), falling back to the pick until it arrives.
  const plannedRecipe = planTarget ? recipes.find((recipe) => recipe.id === planTarget.id) : undefined;
  const discoverButton = (label: string) => (
    <Button
      type="button"
      variant="outline"
      aria-haspopup="dialog"
      onClick={() => openLazyDialog(discoverHandle)}
      {...preloadOnIntent(loadDiscoverSheet)}
    >
      <Compass className="size-4" />
      {label}
    </Button>
  );
  const newRecipeButton = (
    <Button
      type="button"
      aria-haspopup="dialog"
      onClick={() => openLazyDialog(newRecipeHandle)}
      {...preloadOnIntent(loadRecipeFormDialog)}
    >
      <Plus className="size-4" />
      {dict.newRecipe}
    </Button>
  );

  return (
    <div className="flex flex-col gap-4">
      {/* Wraps: with Discover beside Import, the two buttons left the
          subtitle a word wide on a phone (worse in Swedish), so they drop
          below it there instead. */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="font-heading text-lg font-semibold">{dict.recipesTitle}</h2>
          <p className="text-sm text-muted-foreground">{dict.recipesSubtitle}</p>
        </div>
        {/* M2: on a phone the tab's one primary action floats in thumb
            reach above the bottom bar, like every other page's (UX-40);
            from `sm` it stays here in the header. The buttons wrap, so at
            200% text they don't push the page sideways (M9). */}
        {recipes.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {discoverButton(dict.discover.open)}
            {importFileButton}
            <PrimaryAction>{newRecipeButton}</PrimaryAction>
          </div>
        )}
      </div>
      <LazyDialog loader={loadRecipeFileImportDialog} handle={fileImportHandle}>
        {(FileImport) => <FileImport dict={dict} handle={fileImportHandle} />}
      </LazyDialog>
      <LazyDialog loader={loadDiscoverSheet} handle={discoverHandle}>
        {(Discover) => (
          <Discover
            dict={dict}
            locale={locale}
            handle={discoverHandle}
            initialResults={discoverInitial}
            // The same key check as the photo import: ideas need a model.
            aiAvailable={photoImportConfigured}
            onSave={(recipe) => setDiscoverPick({ recipe, plan: false })}
            onAddToPlan={(recipe) => setDiscoverPick({ recipe, plan: true })}
          />
        )}
      </LazyDialog>
      <LazyDialog loader={loadRecipeFormDialog} handle={discoverFormHandle}>
        {(RecipeForm) => (
          <RecipeForm
            dict={dict}
            locale={locale}
            mode="create"
            allRecipes={recipes}
            ingredientNames={ingredientNames}
            ingredientUnits={ingredientUnits}
            handle={discoverFormHandle}
            initialRecipe={discoverPick?.recipe}
            onCreated={(recipeId) => {
              discoverCreatedId.current = recipeId;
            }}
            onClosed={onDiscoverFormClosed}
          />
        )}
      </LazyDialog>
      <LazyDialog loader={loadAddToPlanDialog} open={planOpen} onLoadError={() => setPlanOpen(false)}>
        {(AddToPlan) =>
          planTarget && (
            <AddToPlan
              key={planTarget.id}
              dict={dict}
              recipeId={planTarget.id}
              recipeName={plannedRecipe?.name ?? planTarget.name}
              defaultPortions={plannedRecipe?.servings ?? planTarget.servings}
              recipeTags={plannedRecipe?.tags}
              requiredTags={requiredTags}
              defaultMealType={plannedRecipe?.mealTypes[0]}
              plannerWeekStartKey={plannerWeekStartKey}
              controlled={{ open: planOpen, onOpenChange: setPlanOpen }}
            />
          )
        }
      </LazyDialog>
      <LazyDialog loader={loadRecipeFormDialog} handle={newRecipeHandle}>
        {(RecipeForm) => (
          <RecipeForm
            dict={dict}
            locale={locale}
            mode="create"
            allRecipes={recipes}
            ingredientNames={ingredientNames}
            ingredientUnits={ingredientUnits}
            handle={newRecipeHandle}
            photoImportConfigured={photoImportConfigured}
            initialImportUrl={prefillUrl}
          />
        )}
      </LazyDialog>

      {recipes.length === 0 ? (
        <MascotEmptyState alt={dict.mascotAlt} action={newRecipeButton}>
          <p className="text-sm text-muted-foreground">{dict.emptyRecipes}</p>
          {/* The two other ways to a first recipe: pick one from the
              catalog, or bring them from another app. */}
          <div className="mt-3 flex flex-wrap justify-center gap-2">
            {discoverButton(dict.discover.emptyRecipesAction)}
            {importFileButton}
          </div>
        </MascotEmptyState>
      ) : (
        <>
          {/* Search, the tag and course filters and the sort (GAP-80) in one
              wrapping row, the filters being the same "all / one value"
              Select the inventory page uses for category and location. Few
              enough controls that unlike inventory there's no folded mobile
              "Filters" dialog: on a phone the search takes the first row and
              the three Selects share the second. */}
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput
              value={query}
              onValueChange={setQuery}
              placeholder={dict.searchRecipesPlaceholder}
              aria-label={dict.searchRecipesPlaceholder}
              clearLabel={dict.clearSearch}
              containerClassName="min-w-0 basis-full sm:basis-0 sm:flex-1"
            />
            <Select value={tagFilter} onValueChange={(v) => setTagFilter(v ?? ALL)}>
              <SelectTrigger className="min-w-0 flex-1 sm:w-44 sm:flex-none" aria-label={dict.tagFilterLabel}>
                <SelectValue>
                  {(v: string) => (isRecipeTag(v) ? dict.recipeTags[v] : dict.allTags)}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>{dict.allTags}</SelectItem>
                {RECIPE_TAGS.map((tag) => (
                  <SelectItem key={tag} value={tag}>
                    {dict.recipeTags[tag]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={mealTypeFilter} onValueChange={(v) => setMealTypeFilter(v ?? ALL)}>
              <SelectTrigger className="min-w-0 flex-1 sm:w-44 sm:flex-none" aria-label={dict.mealTypeFilterLabel}>
                <SelectValue>
                  {(v: string) => (isMealType(v) ? dict[mealTypeDictKey[v]] : dict.allMealTypes)}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>{dict.allMealTypes}</SelectItem>
                {MEAL_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {dict[mealTypeDictKey[type]]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={sort} onValueChange={(v) => setSort(v !== null && isRecipeSort(v) ? v : "name")}>
              <SelectTrigger className="min-w-0 flex-1 sm:w-40 sm:flex-none" aria-label={dict.recipeSortLabel}>
                <SelectValue>{(v: string) => dict[recipeSortDictKey[isRecipeSort(v) ? v : "name"]]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {RECIPE_SORTS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {dict[recipeSortDictKey[option]]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {useItUpSuggestions.length > 0 && <UseItUpSuggestions suggestions={useItUpSuggestions} dict={dict} />}

          {filteredRecipes.length === 0 ? (
            <p className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
              {dict.noRecipeSearchResults}
            </p>
          ) : (
            <>
              {shelf.length > 0 && (
                <section className="flex flex-col gap-2" aria-labelledby="cook-soon-title">
                  <h3 id="cook-soon-title" className="font-heading text-base font-semibold">
                    {dict.cookSoonTitle}
                  </h3>
                  <div className="list-bleed flex flex-col divide-y rounded-md border">
                    {shelf.map(renderRow)}
                  </div>
                </section>
              )}
              {rest.length > 0 && <div className="list-bleed flex flex-col divide-y rounded-md border">{rest.map(renderRow)}</div>}
            </>
          )}
        </>
      )}
    </div>
  );
}

function RecipeRow({
  dict,
  locale,
  recipe,
  cost,
  cooked,
  planned,
  numberFormat,
  allRecipes,
  ingredientNames,
  ingredientUnits,
  plannerWeekStartKey,
  requiredTags,
  photoImportConfigured,
  activeShoppingLists,
  openEditOnMount,
  onEditOpened,
  openCookOnMount,
  onCookOpened,
  onDuplicated,
}: {
  dict: MealPlanningDict;
  locale: Locale;
  recipe: RecipeData;
  cost: RecipeCost | null;
  cooked: RecipeCookedStats | null;
  planned: RecipePlannedDate[];
  numberFormat: Intl.NumberFormat;
  allRecipes: RecipeData[];
  ingredientNames: string[];
  ingredientUnits: Record<string, string>;
  plannerWeekStartKey: string;
  requiredTags: RecipeTag[];
  photoImportConfigured: boolean;
  openEditOnMount: boolean;
  onEditOpened: () => void;
  openCookOnMount: boolean;
  onCookOpened: () => void;
  onDuplicated: (recipeId: string) => void;
  activeShoppingLists: ActiveShoppingListOption[];
}) {
  const [isPending, startTransition] = useTransition();
  // PERF-42: the sheet's instructions and notes, read when it opens, and the
  // dialogs that need the whole recipe (Cook, Edit, Review matches), which
  // open once it has been read.
  const { text, load: loadText, reset: resetText, cancel: cancelText } = useRecipeText(recipe.id);
  const {
    opened,
    pending: openPending,
    openWithRecipe,
    openWhenRead,
    openLoaded,
    cancel: cancelOpen,
  } = useOpenWithRecipe(recipe.id);
  const hasText = recipe.hasInstructions || recipe.hasNotes;
  const componentSummary = recipe.components.map((component) => component.componentRecipeName).join(", ");
  // Only shown when at least one nutrition field was filled in — see
  // Recipe's doc comment in schema.prisma. Empty recipes (the vast
  // majority, since these fields are optional/manual) render no line here.
  const nutritionParts = [
    recipe.caloriesPerServing != null
      ? format(dict.nutritionCaloriesValue, { value: recipe.caloriesPerServing })
      : null,
    recipe.proteinGramsPerServing != null
      ? format(dict.nutritionProteinValue, { value: formatDecimal(recipe.proteinGramsPerServing, locale, 10) })
      : null,
    recipe.carbsGramsPerServing != null
      ? format(dict.nutritionCarbsValue, { value: formatDecimal(recipe.carbsGramsPerServing, locale, 10) })
      : null,
    recipe.fatGramsPerServing != null
      ? format(dict.nutritionFatValue, { value: formatDecimal(recipe.fatGramsPerServing, locale, 10) })
      : null,
  ].filter((part): part is string => part !== null);
  const nutritionSummary = nutritionParts.join(" · ");
  // GAP-15: hidden (null cost) when no ingredient could be priced, same as
  // the nutrition line above. When some ingredients were skipped the line
  // says how many, so the "~" total reads as the partial estimate it is
  // rather than what the whole recipe costs.
  const costSummary = cost
    ? [
        format(dict.recipeCostValue, {
          total: numberFormat.format(cost.total),
          perServing: numberFormat.format(cost.perServing),
        }),
        cost.skippedCount > 0
          ? format(plural(cost.skippedCount, dict.recipeCostSkipped), { count: cost.skippedCount })
          : null,
      ]
        .filter((part): part is string => part !== null)
        .join(" · ")
    : "";

  // GAP-46: "Cooked 3 times, last 12 Sep". consumedAt is an instant, shown
  // as its UTC day like the planner's days, so the server render and every
  // browser name the same date.
  const cookedSummary = cooked
    ? format(plural(cooked.count, dict.recipeCookedValue), {
        count: cooked.count,
        date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: "UTC" }).format(
          new Date(cooked.lastCookedAt),
        ),
      })
    : "";

  // GAP-55: "Tue 21 Oct". Entry dates are UTC days, formatted in UTC for
  // the same reason as the cooked date above.
  const plannedDayFormat = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });

  // GAP-43: plain text on the clipboard, nothing stored or shared. The
  // success toast waits for the write (clipboard.writeText rejects when the
  // page is unfocused or permission is denied), same as CopyLinkButton.
  const unitLabel = useUnitLabel();
  const handleCopyText = async () => {
    // PERF-42: the button waits for the sheet's text, so this only reads
    // again after a failed load (which has toasted when it fails again). A
    // recipe with no text needs no read: Safari can refuse the clipboard
    // when a request comes between the tap and the write.
    const detail =
      text.status === "ready"
        ? text.recipe
        : hasText
          ? await loadText()
          : { ...recipe, instructions: null, notes: null };
    if (!detail) return;
    const copy = formatRecipeText(
      detail,
      {
        servings: format(plural(detail.servings, dict.servingsCount), { count: detail.servings }),
        ingredients: dict.ingredientsLabel,
        instructions: dict.instructionsLabel,
        notes: dict.recipeNotesLabel,
        source: dict.recipeSourceLabel,
      },
      locale,
      unitLabel,
    );
    try {
      await navigator.clipboard.writeText(copy);
      toast.success(dict.copyRecipeTextToast);
    } catch {
      toast.error(dict.copyRecipeTextFailedToast);
    }
  };

  // GAP-48: copies the recipe, then opens the copy for editing (its row
  // does that on arrival, see openEditOnMount). The toast's Undo deletes the
  // copy again through the ordinary delete action, which refuses (with its
  // own error) if the copy has meanwhile become someone's sub-recipe.
  const handleDuplicate = () => {
    handleSheetOpenChange(false);
    startTransition(async () => {
      // UX-237: every call makes another copy, so a lost request asks to
      // check the recipes before trying again.
      const result = await settleOptimisticAction(() => duplicateRecipeAction(recipe.id), dict.recipesUnconfirmed);
      if (!result) return;
      if (!result.recipeId) {
        toast.error(dict.duplicateRecipeFailedToast);
        return;
      }
      const copyId = result.recipeId;
      onDuplicated(copyId);
      toast.success(dict.duplicateRecipeToast, {
        duration: 8000,
        action: undoToastAction({
          label: dict.duplicateRecipeUndo,
          undo: () => deleteRecipeAction(copyId),
          undoneMessage: dict.duplicateRecipeUndoneToast,
          failedMessage: dict.prepConnectionError,
        }),
      });
    });
  };

  // UX-49: Delete hides the recipe at once with an Undo toast and sends the
  // delete when the toast closes, instead of a "can't be undone" confirm.
  const { hidden, remove: handleDelete } = useUndoableDelete({
    run: async () =>
      (await settleOptimisticAction(() => deleteRecipeAction(recipe.id), dict.prepConnectionError)) !== null,
    message: format(dict.recipeDeletedToast, { name: recipe.name }),
    undoLabel: dict.undoDelete,
  });

  // Star toggle (GAP-18). Its own transition, separate from delete's, so a
  // pending star doesn't grey out the delete button and vice versa. The
  // star flips immediately via useOptimistic and snaps back on its own if
  // the save fails — same pattern as AutoAddSetting — since the optimistic
  // value only lives for the length of the transition and the
  // server-rendered `recipe.isFavorite` is the truth afterwards.
  const [isFavoritePending, startFavoriteTransition] = useTransition();
  const [optimisticFavorite, setOptimisticFavorite] = useOptimistic(recipe.isFavorite);
  const handleToggleFavorite = () => {
    startFavoriteTransition(async () => {
      setOptimisticFavorite(!optimisticFavorite);
      await settleOptimisticAction(() => toggleRecipeFavoriteAction(recipe.id), dict.prepConnectionError);
    });
  };

  // Cook soon (GAP-51), same optimistic pattern as the star. The button sits
  // in the sheet, so the row stays two lines (M6); toggling moves the row
  // between the shelf and the list, and the toast says which way.
  const [isCookSoonPending, startCookSoonTransition] = useTransition();
  const [optimisticCookSoon, setOptimisticCookSoon] = useOptimistic(recipe.cookSoonAt !== null);
  const handleToggleCookSoon = () => {
    const adding = !optimisticCookSoon;
    startCookSoonTransition(async () => {
      setOptimisticCookSoon(adding);
      if (await settleOptimisticAction(() => toggleRecipeCookSoonAction(recipe.id), dict.prepConnectionError))
        toast.success(format(adding ? dict.cookSoonAddedToast : dict.cookSoonRemovedToast, { name: recipe.name }));
    });
  };

  const instructionSteps = text.status === "ready" ? splitSteps(text.recipe.instructions) : [];
  const notes = text.status === "ready" ? text.recipe.notes?.trim() : undefined;
  // Re-checked on the way out: only an http(s) address ever reaches an href.
  const sourceHref = recipe.sourceUrl ? normalizeSourceUrl(recipe.sourceUrl) : null;
  const sourceHostName = recipe.sourceUrl ? sourceHost(recipe.sourceUrl) : null;
  const servingsSummary = format(plural(recipe.servings, dict.servingsCount), { count: recipe.servings });
  // The row's one meta line: tags, servings, last cooked. Everything else
  // (ingredients, nutrition, cost) is in the recipe's sheet, so a row is
  // two lines on a phone instead of half a screen (DESIGN.md M6).
  const metaLine = [
    recipe.tags.map((tag) => dict.recipeTags[tag]).join(", "),
    servingsSummary,
    cookedSummary,
  ]
    .filter(Boolean)
    .join(" · ");

  // GAP-115: the sheet's "Show in metric". Off on every open (nothing is
  // stored), but it outlives the close, so Cook carries on in the units the
  // cook was just reading.
  const [showMetric, setShowMetric] = useState(false);
  const usAmounts = hasUsAmounts(recipe.ingredients);
  const metricToggle = (
    <MetricToggle label={dict.showInMetric} checked={showMetric} onChange={setShowMetric} className="mb-1 text-sm" />
  );

  const [sheetOpen, setSheetOpen] = useState(false);
  function handleSheetOpenChange(next: boolean) {
    setSheetOpen(next);
    if (next) setShowMetric(false);
    // Closed, by whatever means: a dialog still waiting for the recipe must
    // not open over what the user went on to.
    cancelOpen();
    if (!next) cancelText();
    else if (hasText) void loadText();
    else resetText();
  }
  // UX-92: AddToPlanDialog is controlled, like the planner's toast-opened
  // one: the sheet closes as the picker opens, so closing it lands back on
  // the list.
  const [planOpen, setPlanOpen] = useState(false);
  // Opened with a mouse or keyboard, the sheet focuses its title rather
  // than its first button, which would scroll a long recipe's body past
  // the ingredients (a finger's tap focuses the sheet itself, sheet-focus.ts).
  const sheetTitleRef = useRef<HTMLHeadingElement>(null);
  const [dialogs] = useState(() => ({
    cook: createDialogHandle(),
    edit: createDialogHandle(),
    review: createDialogHandle(),
    cooked: createDialogHandle(),
  }));
  // Kitchen loop: "Add missing to list" mounts its review dialog only while
  // open, the same way the planner does (it loads its preview on mount).
  const [missingOpen, setMissingOpen] = useState(false);
  // Shopping for a recipe needs ingredients, its own or a sub-recipe's.
  const canShop = recipe.ingredients.length > 0 || recipe.components.length > 0;
  // Same hand-off as the planner's meal sheet: the sheet closes as the
  // chosen action's dialog opens, so closing that lands back on the list.
  useEffect(() => {
    if (!openEditOnMount) return;
    void openWithRecipe(dialogs.edit);
    onEditOpened();
  }, [openEditOnMount, dialogs, onEditOpened, openWithRecipe]);
  // Only a recipe with steps has a cook mode (the sheet's Cook button below).
  const canCook = recipe.hasInstructions;
  useEffect(() => {
    if (!openCookOnMount) return;
    if (canCook) void openWithRecipe(dialogs.cook);
    onCookOpened();
  }, [openCookOnMount, canCook, dialogs, onCookOpened, openWithRecipe]);
  function openFromSheet(handle: DialogHandle) {
    handleSheetOpenChange(false);
    openLazyDialog(handle);
  }
  // The sheet stays up, the button pending, until the recipe is there.
  function openRecipeFromSheet(handle: DialogHandle) {
    void openWithRecipe(handle, () => handleSheetOpenChange(false));
  }
  // Cook shows what the sheet already read, so it opens at once (and with no
  // connection in the kitchen), or waits for that same read.
  function cookFromSheet() {
    if (text.status === "loading") {
      void openWhenRead(dialogs.cook, text.reading, () => handleSheetOpenChange(false));
      return;
    }
    if (text.status !== "ready") return openRecipeFromSheet(dialogs.cook);
    handleSheetOpenChange(false);
    openLoaded(dialogs.cook, text.recipe);
  }

  if (hidden) return null;

  // Work with no sheet on screen to show it: a duplicate being made, or the
  // copy's edit form or Home's "Start cooking" waiting for the recipe (M5).
  const openingFromRow = openPending !== null && !sheetOpen;
  const rowBusy = isPending || openingFromRow;

  return (
    // 8 px on touch, so a slip on the star doesn't open the sheet (M3).
    <div className="flex items-center gap-1 px-1 py-1 max-sm:gap-2 pointer-coarse:gap-2">
      {openingFromRow && (
        <span role="status" className="sr-only">
          {dict.recipeTextLoading}
        </span>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={cn(
          "shrink-0",
          optimisticFavorite ? "text-attention hover:text-attention" : "text-muted-foreground",
        )}
        disabled={isFavoritePending}
        aria-pressed={optimisticFavorite}
        aria-label={format(dict.favoriteAriaLabel, { name: recipe.name })}
        title={format(dict.favoriteAriaLabel, { name: recipe.name })}
        onClick={handleToggleFavorite}
      >
        <Star className={cn("size-3.5", optimisticFavorite && "fill-current")} />
      </Button>
      <Dialog open={sheetOpen} onOpenChange={handleSheetOpenChange}>
        <DialogTrigger
          render={
            <button
              type="button"
              aria-busy={rowBusy || undefined}
              className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left transition-[background-color,scale] outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.98]"
            />
          }
        >
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="line-clamp-2 break-words font-medium">{recipe.name}</span>{" "}
            <span className="truncate text-sm text-muted-foreground">{metaLine}</span>
          </span>
          {rowBusy ? (
            <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
        </DialogTrigger>
        <DialogContent initialFocus={sheetTitleRef}>
          <DialogHeader>
            <DialogTitle ref={sheetTitleRef} tabIndex={-1} className="break-words outline-none">
              {recipe.name}
            </DialogTitle>
            <DialogDescription>
              {servingsSummary}
              {" · "}
              {format(plural(recipe.ingredients.length, dict.ingredientCount), {
                count: recipe.ingredients.length,
              })}
            </DialogDescription>
          </DialogHeader>
          {/* GAP-29: only the tags actually set — recipe.tags is already in
              canonical order (see page.tsx). */}
          {recipe.tags.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {recipe.tags.map((tag) => (
                <Badge key={tag} variant="secondary">
                  {dict.recipeTags[tag]}
                </Badge>
              ))}
            </div>
          )}
          {recipe.ingredients.length > 0 && (
            <section className="flex flex-col gap-1">
              <h3 className="font-medium">{dict.ingredientsLabel}</h3>
              {usAmounts && metricToggle}
              {/* UX-203: 8 px between rows on touch, so two linked
                  ingredients' 44 px rows don't sit edge to edge (M3). */}
              <ul className="flex flex-col gap-1 max-sm:gap-2 pointer-coarse:gap-2">
                {recipe.ingredients.map((ingredient) => {
                  const shown = (showMetric && toMetricAmount(ingredient.quantity, ingredient.unit)) || ingredient;
                  const quantity = (
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {formatCookQuantity(shown.quantity, 1, locale)}
                      {shown.unit ? ` ${unitLabel(shown.unit, shown.quantity)}` : ""}
                    </span>
                  );
                  /* MATCH-6: a linked ingredient opens its pantry item's
                     page, whose back arrow comes back to this tab. An
                     imported row's prep note (MATCH-2) reads after its
                     name, the way the recipe had it. */
                  if (!ingredient.inventoryItemId) {
                    return (
                      <li key={ingredient.id} className="break-words">
                        {quantity} {ingredient.name}
                        {ingredient.note && <span className="text-muted-foreground"> ({ingredient.note})</span>}
                      </li>
                    );
                  }
                  /* UX-203: a one-per-line list of links isn't running text,
                     so each linked row is a 44 px target on touch (M3). The
                     link stretches to the row's height, and its ::after
                     spreads over the whole row (the <li> is `relative`), so
                     a tap on the quantity, the note or the space beside a
                     short name opens it too. The quantity and the note stay
                     outside the link, so its accessible name is just the
                     ingredient's. A flex row drops the spaces between its
                     children, so `gap-1` stands in for them. */
                  return (
                    <li
                      key={ingredient.id}
                      className="relative flex items-center gap-1 break-words max-sm:min-h-11 pointer-coarse:min-h-11"
                    >
                      {quantity}
                      <Link
                        href={itemPageHref(ingredient.inventoryItemId, { kind: "recipes" })}
                        className="flex min-w-0 items-center self-stretch underline underline-offset-4 after:absolute after:inset-0 after:content-['']"
                      >
                        {ingredient.name}
                      </Link>
                      {ingredient.note && <span className="min-w-0 text-muted-foreground">({ingredient.note})</span>}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {/* Sub-recipes, nutrition (only when filled in — see Recipe's
              doc comment in schema.prisma), the GAP-15 cost estimate and
              GAP-46's cooked count: each line only when it has something. */}
          {(componentSummary || nutritionSummary || costSummary || cookedSummary || planned.length > 0) && (
            <div className="flex flex-col gap-1 text-sm text-muted-foreground">
              {componentSummary && (
                <p className="flex items-start gap-1 break-words">
                  <Layers className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {dict.includesLabel} {componentSummary} — {dict.componentsHint}
                  </span>
                </p>
              )}
              {nutritionSummary && <p>{nutritionSummary}</p>}
              {costSummary && (
                <p>
                  {costSummary} — {dict.recipeCostHint}
                </p>
              )}
              {cookedSummary && <p>{cookedSummary}</p>}
              {/* GAP-55: each date opens the planner on its week. Links in
                  a sentence are exempt from the 44px rule (M3). */}
              {planned.length > 0 && (
                <p>
                  {dict.recipePlannedLabel}{" "}
                  {planned.map((d, i) => (
                    <span key={d.dateKey}>
                      {i > 0 && ", "}
                      <Link
                        href={`/dashboard/meal-planning?week=${d.weekStartKey}`}
                        data-running-text
                        className="underline underline-offset-4"
                      >
                        {plannedDayFormat.format(new Date(`${d.dateKey}T00:00:00.000Z`))}
                      </Link>
                    </span>
                  ))}
                </p>
              )}
            </div>
          )}
          {text.status === "loading" && hasText && (
            // PERF-42: a few lines where the text will be (M8).
            <div role="status" className="flex animate-pulse flex-col gap-2 motion-reduce:animate-none">
              <span className="sr-only">{dict.recipeTextLoading}</span>
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} aria-hidden="true" className="h-5 rounded bg-muted" />
              ))}
            </div>
          )}
          {text.status === "failed" && hasText && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm text-muted-foreground">{dict.recipeTextFailed}</p>
              <Button type="button" variant="outline" onClick={() => void loadText()}>
                {dict.prepRetry}
              </Button>
            </div>
          )}
          {/* UX-92: the steps are plain text, one per line (splitSteps), the
              same split Cook mode reads; shown here so "what's for dinner?"
              doesn't need Cook or Edit just to see the method. */}
          {instructionSteps.length > 0 && (
            <section className="flex flex-col gap-1">
              <h3 className="font-medium">{dict.instructionsLabel}</h3>
              {/* GAP-115: with no US amounts above, the switch sits by the
                  temperatures it changes, and arrives with them instead of
                  pushing the ingredients down (M8). */}
              {!usAmounts && hasFahrenheit(instructionSteps) && metricToggle}
              <ol className="flex list-decimal flex-col gap-1 pl-5 marker:text-muted-foreground">
                {instructionSteps.map((step, index) => (
                  <li key={index} className="break-words">
                    {showMetric ? withCelsius(step) : step}
                  </li>
                ))}
              </ol>
            </section>
          )}
          {/* GAP-70: the household's own notes sit under the method, with
              any web address in them a link (GAP-113); the source link is a
              plain external one, shown as its host name. */}
          {notes && (
            <section className="flex flex-col gap-1">
              <h3 className="font-medium">{dict.recipeNotesLabel}</h3>
              <p className="break-words whitespace-pre-line">
                <LinkedText text={notes} linkLabel={dict.recipeNotesLinkAriaLabel} />
              </p>
            </section>
          )}
          {sourceHref && sourceHostName && (
            <p className="flex min-h-11 flex-wrap items-center gap-x-1 break-words text-sm">
              <span className="text-muted-foreground">{dict.recipeSourceLabel}:</span>
              <a
                href={sourceHref}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={format(dict.sourceLinkAriaLabel, { host: sourceHostName })}
                className="inline-flex min-h-11 items-center underline underline-offset-4"
              >
                {sourceHostName}
              </a>
            </p>
          )}
          <div className="flex flex-col gap-2">
            <Button
              type="button"
              variant="outline"
              className="justify-start"
              onClick={() => {
                handleSheetOpenChange(false);
                setPlanOpen(true);
              }}
            >
              <CalendarPlus className="size-4" />
              {dict.addToPlanButton}
            </Button>
            {/* Kitchen loop: shop for it and record cooking it without
                planning it first. Outline like the rest of this list (Cook
                stays the sheet's one primary), and right under Add to plan
                because they're the same journey in the order it happens:
                plan, shop, cook. */}
            {canShop && (
              <Button
                type="button"
                variant="outline"
                className="justify-start"
                aria-haspopup="dialog"
                onClick={() => {
                  handleSheetOpenChange(false);
                  setMissingOpen(true);
                }}
                {...preloadOnIntent(loadMissingIngredientsDialog)}
              >
                <ListPlus className="size-4" />
                {dict.addMissingFromRecipe}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              className="justify-start"
              aria-haspopup="dialog"
              onClick={() => openFromSheet(dialogs.cooked)}
              {...preloadOnIntent(loadMarkCookedDialog)}
            >
              <ChefHat className="size-4" />
              {dict.cookedThisButton}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="justify-start"
              disabled={isCookSoonPending}
              onClick={handleToggleCookSoon}
            >
              <Bookmark className={cn("size-4", optimisticCookSoon && "fill-current")} />
              {optimisticCookSoon ? dict.cookSoonRemove : dict.cookSoonAdd}
            </Button>
            {recipe.ingredients.length > 0 && (
              <Button
                type="button"
                variant="outline"
                className="justify-start"
                disabled={openPending !== null}
                onClick={() => openRecipeFromSheet(dialogs.review)}
              >
                {openPending === dialogs.review ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <ListChecks className="size-4" />
                )}
                {dict.reviewMatchesAriaLabel}
              </Button>
            )}
            {/* GAP-43: stays in the sheet; the toast says it worked. */}
            <Button
              type="button"
              variant="outline"
              className="justify-start"
              disabled={text.status === "loading"}
              onClick={handleCopyText}
            >
              <Copy className="size-4" />
              {dict.copyRecipeText}
            </Button>
            {/* GAP-48: the copy opens for editing, with an Undo toast. */}
            <Button
              type="button"
              variant="outline"
              className="justify-start"
              disabled={isPending}
              onClick={handleDuplicate}
            >
              <CopyPlus className="size-4" />
              {dict.duplicateRecipe}
            </Button>
          </div>
          {/* M2: Cook (GAP-42; only a recipe with steps has anything to cook
              from) is what the sheet is mostly opened for, so it's the one
              primary action, with Edit beside it, in the footer that sticks
              to the sheet's bottom on phones: a long ingredient list scrolls
              under it instead of pushing it out of view. UX-165: Delete is
              not on this sheet at all; it's in the Edit form. */}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={openPending !== null}
              onClick={() => openRecipeFromSheet(dialogs.edit)}
            >
              {openPending === dialogs.edit ? <Loader2 className="size-4 animate-spin" /> : <Pencil className="size-4" />}
              {dict.editAriaLabel}
            </Button>
            {canCook && (
              <Button
                type="button"
                disabled={openPending !== null}
                onClick={cookFromSheet}
              >
                {openPending === dialogs.cook ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <CookingPot className="size-4" />
                )}
                {dict.cookModeButton}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <LazyDialog loader={loadAddToPlanDialog} open={planOpen} onLoadError={() => setPlanOpen(false)}>
        {(AddToPlan) => (
          <AddToPlan
            dict={dict}
            recipeId={recipe.id}
            recipeName={recipe.name}
            defaultPortions={recipe.servings}
            recipeTags={recipe.tags}
            requiredTags={requiredTags}
            defaultMealType={recipe.mealTypes[0]}
            plannerWeekStartKey={plannerWeekStartKey}
            controlled={{ open: planOpen, onOpenChange: setPlanOpen }}
          />
        )}
      </LazyDialog>
      {canCook && (
        <LazyDialog loader={loadCookModeDialog} handle={dialogs.cook}>
          {(CookMode) =>
            opened && (
              <CookMode
                dict={dict}
                locale={locale}
                recipe={opened.recipe}
                startInMetric={showMetric}
                handle={dialogs.cook}
                // Kitchen loop: finishing the steps ends in "I cooked this".
                onDone={() => openLazyDialog(dialogs.cooked)}
              />
            )
          }
        </LazyDialog>
      )}
      <LazyDialog loader={loadMarkCookedDialog} handle={dialogs.cooked}>
        {(MarkCooked) => (
          <MarkCooked
            dict={dict}
            locale={locale}
            recipe={{ id: recipe.id, name: recipe.name, servings: recipe.servings, mealTypes: recipe.mealTypes }}
            handle={dialogs.cooked}
          />
        )}
      </LazyDialog>
      <LazyDialog loader={loadMissingIngredientsDialog} open={missingOpen} onLoadError={() => setMissingOpen(false)}>
        {(MissingIngredients) =>
          missingOpen && (
            <MissingIngredients
              dict={dict}
              locale={locale}
              recipe={{ id: recipe.id, name: recipe.name, servings: recipe.servings }}
              activeShoppingLists={activeShoppingLists}
              onClose={() => setMissingOpen(false)}
            />
          )
        }
      </LazyDialog>
      <LazyDialog loader={loadRecipeFormDialog} handle={dialogs.edit}>
        {(RecipeForm) =>
          opened && (
            <RecipeForm
              dict={dict}
              locale={locale}
              mode="edit"
              recipe={opened.recipe}
              allRecipes={allRecipes}
              ingredientNames={ingredientNames}
              ingredientUnits={ingredientUnits}
              handle={dialogs.edit}
              photoImportConfigured={photoImportConfigured}
              onDelete={handleDelete}
            />
          )
        }
      </LazyDialog>
      {recipe.ingredients.length > 0 && (
        <LazyDialog loader={loadRecipeFormDialog} handle={dialogs.review}>
          {(RecipeForm) =>
            opened && (
              <RecipeForm
                dict={dict}
                locale={locale}
                mode="edit"
                recipe={opened.recipe}
                allRecipes={allRecipes}
                ingredientNames={ingredientNames}
                ingredientUnits={ingredientUnits}
                startAtReview
                handle={dialogs.review}
              />
            )
          }
        </LazyDialog>
      )}
    </div>
  );
}
