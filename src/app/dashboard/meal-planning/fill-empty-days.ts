// Pure helpers for GAP-45's "Fill empty days" preview. Split out from the
// dialog and the Server Action so the pick/swap rules are unit-testable
// without mocking anything, like leftovers.ts. Nothing here writes: the
// proposal lives in the dialog's state until the household accepts it.

import { missingRequiredTags, recipeMatchesTag, type RecipeTag } from "@/lib/recipe-tags";
import type { MealType } from "@/app/dashboard/meal-planning/meal-types";

export type RecipeCandidate = {
  id: string;
  name: string;
  isFavorite: boolean;
  // GAP-94: the recipe's diet tags (GAP-29) and course (GAP-72). Optional so
  // a recipe with neither reads as untagged and course-less.
  tags?: readonly RecipeTag[];
  mealTypes?: readonly MealType[];
};
export type DinnerProposal = { dateKey: string; recipeId: string };
// GAP-95: Household.weekdayTags as parseWeekdayTags returns it: seven
// entries, Monday first, a tag or null for "no theme".
export type WeekdayThemes = readonly (RecipeTag | null)[];

// GAP-95: the theme for a planner day ("YYYY-MM-DD"), or null. The planner's
// date keys are calendar dates, so the weekday is read in UTC, the way
// week-planner-helpers builds them; Monday is index 0.
export function themeForDay(dateKey: string, weekdayTags: WeekdayThemes): RecipeTag | null {
  const day = new Date(`${dateKey}T00:00:00Z`).getUTCDay();
  if (Number.isNaN(day)) return null;
  return weekdayTags[(day + 6) % 7] ?? null;
}

// GAP-95: whether a recipe follows a day's theme. recipeMatchesTag, so a
// vegan recipe counts for a vegetarian Monday, as it does in the tag filter.
export function followsTheme(recipe: Pick<RecipeCandidate, "tags"> | undefined, theme: RecipeTag | null): boolean {
  return theme !== null && recipe !== undefined && recipeMatchesTag(recipe.tags ?? [], theme);
}

// GAP-94: Fill only ever proposes dinners, so a recipe whose course is set
// and doesn't include dinner (a breakfast porridge) never comes up, the way
// Mealie's random-meal rules only draw a recipe that fits the slot. A recipe
// with no course set stays eligible: most households never set one.
function servesDinner(recipe: RecipeCandidate): boolean {
  return !recipe.mealTypes?.length || recipe.mealTypes.includes("DINNER");
}

// Every eligible recipe in a stable order: favorites first, then the rest
// (UX-97); within each group the recipes that meet every one of the
// household's required diet tags (GAP-71) come ahead of those that don't
// (GAP-94); then by name and then id, so a proposal doesn't reshuffle between
// renders and a "swap" walks a predictable list. The id tiebreak keeps two
// same-named recipes from swapping places run to run. A recipe that misses
// the diet is only ranked later, never dropped: the required diet is a
// warning, not a block (the planner still badges it). With no required tags
// every recipe meets the diet, so the order is the old one. GAP-95: on a
// themed day ("Meatless Monday") the recipes carrying the theme's tag come
// ahead of all of that, each part in the same order; the others stay behind
// them so a day whose theme has run out still gets a dinner.
function sortedCandidates(
  recipes: readonly RecipeCandidate[],
  requiredTags: readonly RecipeTag[],
  theme: RecipeTag | null = null,
): RecipeCandidate[] {
  const meetsDiet = (r: RecipeCandidate) => missingRequiredTags(r.tags ?? [], requiredTags).length === 0;
  return recipes
    .filter(servesDinner)
    .map((recipe) => ({ recipe, diet: meetsDiet(recipe), themed: followsTheme(recipe, theme) }))
    .sort(
      (a, b) =>
        Number(b.themed) - Number(a.themed) ||
        Number(b.recipe.isFavorite) - Number(a.recipe.isFavorite) ||
        Number(b.diet) - Number(a.diet) ||
        a.recipe.name.localeCompare(b.recipe.name) ||
        a.recipe.id.localeCompare(b.recipe.id),
    )
    .map((c) => c.recipe);
}

// One dinner per empty day, from recipes not already planned this week and
// never the same recipe twice. Favorites come first and the household's other
// recipes fill the remaining days once favorites run out (UX-97); recipes
// whose course rules out dinner are skipped, and the ones that fit the
// household's diet lead each group (GAP-94). With fewer unused recipes than
// empty days the later days are left out rather than repeating one: a short
// preview is honest, a repeated dinner is the thing the household asked us
// not to do.
//
// GAP-95: a day with a weekday theme takes the first unused recipe carrying
// that tag, and falls back to the normal order once none is left. The pick
// runs in two passes: first every themed day takes a recipe carrying its tag
// if one is left, and only then do the themed days without a match and the
// plain days fill from the normal order. So no day, plain or themed-but-run-
// out, can take the only recipe another themed day needs: a plain Sunday
// can't take the only vegetarian recipe a "Meatless Monday" was waiting for,
// and a Vegetarian Monday with no vegetarian recipe left can't take a Quick
// Tuesday's only quick one. The result is still in the days' own order.
// Without themes this is exactly the old rule: the first days, in order, get
// the first unused recipes.
export function proposeDinners({
  emptyDays,
  recipes,
  plannedRecipeIds,
  requiredTags = [],
  weekdayTags = [],
}: {
  emptyDays: readonly string[];
  recipes: readonly RecipeCandidate[];
  plannedRecipeIds: ReadonlySet<string>;
  requiredTags?: readonly RecipeTag[];
  weekdayTags?: WeekdayThemes;
}): DinnerProposal[] {
  const used = new Set(plannedRecipeIds);
  const picks = new Map<string, string>();
  const take = (dateKey: string, recipeId: string) => {
    used.add(recipeId);
    picks.set(dateKey, recipeId);
  };
  const themed = emptyDays.filter((d) => themeForDay(d, weekdayTags) !== null);
  const plain = emptyDays.filter((d) => themeForDay(d, weekdayTags) === null);
  // First pass: themed days take only a recipe carrying their tag. The tagged
  // recipes sort first, so the first unused one either follows the theme or
  // none is left for this day.
  for (const dateKey of themed) {
    const theme = themeForDay(dateKey, weekdayTags);
    const pick = sortedCandidates(recipes, requiredTags, theme).find((r) => !used.has(r.id));
    if (pick && followsTheme(pick, theme)) take(dateKey, pick.id);
  }
  // Second pass: the themed days left without a match, then the plain days,
  // take the first unused recipe in the normal order.
  for (const dateKey of [...themed, ...plain]) {
    if (picks.has(dateKey)) continue;
    const pick = sortedCandidates(recipes, requiredTags).find((r) => !used.has(r.id));
    // Nothing unused at all: every later day would find nothing either.
    if (!pick) break;
    take(dateKey, pick.id);
  }
  return emptyDays.flatMap((dateKey) => {
    const recipeId = picks.get(dateKey);
    return recipeId ? [{ dateKey, recipeId }] : [];
  });
}

// The next recipe after `currentId` (wrapping, in proposeDinners' order, so
// never one whose course rules out dinner) that neither the rest of the
// proposal nor the already-planned week uses. Null when every other recipe
// is taken, so the dialog can disable that row's swap instead of looping on
// the same recipe. GAP-95: `theme` is that row's day theme, so a themed day
// swaps through the recipes carrying it before the rest.
export function nextSwap({
  currentId,
  recipes,
  usedRecipeIds,
  requiredTags = [],
  theme = null,
}: {
  currentId: string;
  recipes: readonly RecipeCandidate[];
  usedRecipeIds: ReadonlySet<string>;
  requiredTags?: readonly RecipeTag[];
  theme?: RecipeTag | null;
}): string | null {
  const sorted = sortedCandidates(recipes, requiredTags, theme);
  const start = sorted.findIndex((f) => f.id === currentId);
  for (let step = 1; step <= sorted.length; step++) {
    const candidate = sorted[(start + step + sorted.length) % sorted.length];
    if (candidate.id !== currentId && !usedRecipeIds.has(candidate.id)) return candidate.id;
  }
  return null;
}
