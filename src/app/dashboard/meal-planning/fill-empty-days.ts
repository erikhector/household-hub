// Pure helpers for GAP-45's "Fill empty days" preview. Split out from the
// dialog and the Server Action so the pick/swap rules are unit-testable
// without mocking anything, like leftovers.ts. Nothing here writes: the
// proposal lives in the dialog's state until the household accepts it.

import { missingRequiredTags, type RecipeTag } from "@/lib/recipe-tags";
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
// every recipe meets the diet, so the order is the old one.
function sortedCandidates(
  recipes: readonly RecipeCandidate[],
  requiredTags: readonly RecipeTag[],
): RecipeCandidate[] {
  const meetsDiet = (r: RecipeCandidate) => missingRequiredTags(r.tags ?? [], requiredTags).length === 0;
  return recipes
    .filter(servesDinner)
    .map((recipe) => ({ recipe, diet: meetsDiet(recipe) }))
    .sort(
      (a, b) =>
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
export function proposeDinners({
  emptyDays,
  recipes,
  plannedRecipeIds,
  requiredTags = [],
}: {
  emptyDays: readonly string[];
  recipes: readonly RecipeCandidate[];
  plannedRecipeIds: ReadonlySet<string>;
  requiredTags?: readonly RecipeTag[];
}): DinnerProposal[] {
  const pool = sortedCandidates(recipes, requiredTags).filter((f) => !plannedRecipeIds.has(f.id));
  return emptyDays.slice(0, pool.length).map((dateKey, i) => ({ dateKey, recipeId: pool[i].id }));
}

// The next recipe after `currentId` (wrapping, in proposeDinners' order, so
// never one whose course rules out dinner) that neither the rest of the
// proposal nor the already-planned week uses. Null when every other recipe
// is taken, so the dialog can disable that row's swap instead of looping on
// the same recipe.
export function nextSwap({
  currentId,
  recipes,
  usedRecipeIds,
  requiredTags = [],
}: {
  currentId: string;
  recipes: readonly RecipeCandidate[];
  usedRecipeIds: ReadonlySet<string>;
  requiredTags?: readonly RecipeTag[];
}): string | null {
  const sorted = sortedCandidates(recipes, requiredTags);
  const start = sorted.findIndex((f) => f.id === currentId);
  for (let step = 1; step <= sorted.length; step++) {
    const candidate = sorted[(start + step + sorted.length) % sorted.length];
    if (candidate.id !== currentId && !usedRecipeIds.has(candidate.id)) return candidate.id;
  }
  return null;
}
