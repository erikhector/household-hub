// The Recipes tab's search. A plain module so the client list and the MCP
// list_recipes tool (GAP-109) share one matcher and can't drift apart.

import { nameMatchesSearch } from "@/lib/name-search";

type SearchableRecipe = {
  name: string;
  ingredients: readonly { name: string }[];
  components: readonly { componentRecipeName: string }[];
};

/** Whether `query` appears in the recipe's name, an ingredient or the name of
 * a sub-recipe, by `nameMatchesSearch`: ignoring case, and accents when
 * `query` has none. A blank query matches every recipe. */
export function recipeMatchesQuery(recipe: SearchableRecipe, query: string): boolean {
  return (
    nameMatchesSearch(recipe.name, query) ||
    recipe.ingredients.some((ingredient) => nameMatchesSearch(ingredient.name, query)) ||
    recipe.components.some((component) => nameMatchesSearch(component.componentRecipeName, query))
  );
}
