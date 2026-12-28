// The Recipes tab's search. A plain module so the client list and the MCP
// list_recipes tool (GAP-109) share one matcher and can't drift apart.

type SearchableRecipe = {
  name: string;
  ingredients: readonly { name: string }[];
  components: readonly { componentRecipeName: string }[];
};

/** Whether `query` appears in the recipe's name, an ingredient or the name of
 * a sub-recipe, ignoring case. A blank query matches every recipe. */
export function recipeMatchesQuery(recipe: SearchableRecipe, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (recipe.name.toLowerCase().includes(q)) return true;
  if (recipe.ingredients.some((ingredient) => ingredient.name.toLowerCase().includes(q))) return true;
  return recipe.components.some((component) =>
    component.componentRecipeName.toLowerCase().includes(q),
  );
}
