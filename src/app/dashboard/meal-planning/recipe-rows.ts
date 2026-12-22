import { parseMealTypes } from "@/app/dashboard/meal-planning/meal-types";
import { parseRecipeTags } from "@/lib/recipe-tags";
import type { RecipeData, RecipeDetail } from "@/components/meal-planning/types";

// PERF-42: the two shapes a recipe reaches the client in. The meal-planning
// page sends a `RecipeData` row for every recipe to all four tabs, so it
// must stay free of the long text (instructions, notes, each ingredient's
// imported line); `RecipeDetail` is one recipe with that text, read by
// getRecipeDetailAction when a view that shows it opens.

type IngredientSource = RecipeData["ingredients"][number];

type RecipeSource = Omit<
  RecipeData,
  "hasInstructions" | "hasNotes" | "cookSoonAt" | "createdAt" | "tags" | "mealTypes" | "ingredients" | "components"
> & {
  instructions: string | null;
  notes: string | null;
  cookSoonAt: Date | null;
  createdAt: Date;
  tags: string[];
  mealTypes: string[];
  ingredients: IngredientSource[];
  components: {
    id: string;
    componentRecipeId: string;
    quantity: number;
    componentRecipe: { name: string };
  }[];
};

// Field by field, never a spread: a spread would carry the text (or the next
// column someone adds) into the page's props unnoticed.
const toIngredientRow = (ingredient: IngredientSource): IngredientSource => ({
  id: ingredient.id,
  name: ingredient.name,
  quantity: ingredient.quantity,
  unit: ingredient.unit,
  inventoryItemId: ingredient.inventoryItemId,
  untracked: ingredient.untracked,
  note: ingredient.note,
});

export function toRecipeRow(recipe: RecipeSource): RecipeData {
  return {
    id: recipe.id,
    name: recipe.name,
    hasInstructions: !!recipe.instructions?.trim(),
    hasNotes: !!recipe.notes?.trim(),
    sourceUrl: recipe.sourceUrl,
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
    ingredients: recipe.ingredients.map(toIngredientRow),
    components: recipe.components.map((component) => ({
      id: component.id,
      componentRecipeId: component.componentRecipeId,
      componentRecipeName: component.componentRecipe.name,
      quantity: component.quantity,
    })),
  };
}

// The whole recipe, not only the three text fields: a save deletes and
// recreates the ingredient rows, so text matched by ingredient id onto rows
// the page loaded earlier would miss after another member's edit, and the
// edit form would then save those lines blank. One read keeps them together.
export function toRecipeDetail(
  recipe: Omit<RecipeSource, "ingredients"> & { ingredients: (IngredientSource & { rawText: string | null })[] },
): RecipeDetail {
  return {
    ...toRecipeRow(recipe),
    instructions: recipe.instructions,
    notes: recipe.notes,
    ingredients: recipe.ingredients.map((ingredient) => ({
      ...toIngredientRow(ingredient),
      rawText: ingredient.rawText,
    })),
  };
}
