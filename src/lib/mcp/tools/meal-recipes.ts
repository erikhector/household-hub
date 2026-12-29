import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import { recipeFieldsInput, recipeFormData, type RecipeFields } from "@/lib/mcp/tools/meal-forms";
import { RECIPE_TAGS, parseRecipeTags, recipeMatchesTag } from "@/lib/recipe-tags";
import type { ActionState } from "@/lib/actions/auth";
import {
  createRecipeAction,
  deleteRecipeAction,
  duplicateRecipeAction,
  importRecipeFromUrlAction,
  toggleRecipeCookSoonAction,
  toggleRecipeFavoriteAction,
  updateRecipeAction,
} from "@/app/dashboard/meal-planning/recipe-actions";
import { getCatalogRecipeAction, searchRecipeCatalogAction } from "@/app/dashboard/meal-planning/discover-actions";
import { getCookableRecipes } from "@/app/dashboard/meal-planning/cookable-recipes";
import { getRecipeCookedStats } from "@/app/dashboard/meal-planning/recipe-cooked-stats";
import { recipeMatchesQuery } from "@/app/dashboard/meal-planning/recipe-search";
import { RECIPE_SORTS, sortRecipes } from "@/app/dashboard/meal-planning/recipe-sort";

// MCP-1 shipped list_recipes and get_recipe; MCP-5 adds the rest of the
// recipe book: create, edit, delete, duplicate, favourite, Cook soon, import
// from a link, the Discover catalog and "what can I cook now". Each write
// goes through the recipe page's own Server Action. Left out on purpose:
// photo and file import (they take an upload, which an assistant can read
// itself and pass to create_recipe) and the AI recipe ideas (the assistant
// is the AI; it can suggest ideas and save one with create_recipe).

const NOT_FOUND = "No such recipe. Look recipe ids up with list_recipes.";

const MAX_RECIPES = 200;

/** createRecipeAction's result as a tool result, with the new recipe's id. */
async function createRecipe(fields: RecipeFields) {
  const result: ActionState = await createRecipeAction({}, recipeFormData(fields));
  return fromActionResult(result, { ok: true, recipeId: result.createdId });
}

export function registerRecipeTools(server: McpServer) {
  server.registerTool(
    "list_recipes",
    {
      title: "List recipes",
      description:
        "The household's recipes: id, name, servings, tags, meal types, favourite, whether it's on the Cook soon shelf, timesCooked and lastCookedAt (null when never cooked). Search to find what to make with an ingredient, or sort by lastCooked to find what hasn't been cooked in a while. Returns the first 200 in the chosen order; total counts every match, and truncated is true when some were left out.",
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe("Only recipes with this text in the name, an ingredient or a sub-recipe's name, ignoring case, and accents when the text has none (kottfars finds Köttfärs)."),
        tag: z
          .enum(RECIPE_TAGS)
          .optional()
          .describe("Only recipes that fit this tag. A vegan recipe also counts as vegetarian and dairyFree."),
        favoritesOnly: z.boolean().optional(),
        cookSoonOnly: z.boolean().optional().describe("Only recipes on the Cook soon shelf."),
        sort: z
          .enum(RECIPE_SORTS)
          .optional()
          .describe(
            "name (A to Z, the default), lastCooked (longest since cooked first, never cooked before all others), mostCooked or newest (most recently added first).",
          ),
      },
      annotations: { readOnlyHint: true },
    },
    ({ search, tag, favoritesOnly, cookSoonOnly, sort }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        // GAP-109: search, tag and sort run in code, on every recipe, with the
        // Recipes tab's own helpers: the answer is the tab's, and the cap cuts
        // the sorted matches rather than the first 200 names.
        const [recipes, cooked] = await Promise.all([
          prisma.recipe.findMany({
            where: {
              householdId: household.id,
              ...(favoritesOnly ? { isFavorite: true } : {}),
              ...(cookSoonOnly ? { cookSoonAt: { not: null } } : {}),
            },
            orderBy: { name: "asc" },
            select: {
              id: true,
              name: true,
              servings: true,
              tags: true,
              mealTypes: true,
              isFavorite: true,
              cookSoonAt: true,
              createdAt: true,
              ingredients: { select: { name: true } },
              components: { select: { componentRecipe: { select: { name: true } } } },
            },
          }),
          getRecipeCookedStats(household.id),
        ]);
        const matches = recipes
          .map(({ createdAt, components, ...recipe }) => ({
            ...recipe,
            createdAt: createdAt.toISOString(),
            components: components.map((row) => ({ componentRecipeName: row.componentRecipe.name })),
          }))
          .filter(
            (recipe) =>
              recipeMatchesQuery(recipe, search ?? "") &&
              (!tag || recipeMatchesTag(parseRecipeTags(recipe.tags), tag)),
          );
        return toolOk({
          recipes: sortRecipes(matches, sort ?? "name", cooked)
            .slice(0, MAX_RECIPES)
            .map(({ id, name, servings, tags, mealTypes, isFavorite, cookSoonAt }) => ({
              id,
              name,
              servings,
              tags,
              mealTypes,
              isFavorite,
              cookSoon: cookSoonAt !== null,
              timesCooked: cooked[id]?.count ?? 0,
              lastCookedAt: cooked[id]?.lastCookedAt ?? null,
            })),
          total: matches.length,
          truncated: matches.length > MAX_RECIPES,
        });
      }),
  );

  server.registerTool(
    "get_recipe",
    {
      title: "Get a recipe",
      description:
        "A recipe in full: ingredients (with the pantry item each uses up, or untracked), sub-recipes, instructions, servings, notes, tags, meal types and nutrition per serving.",
      inputSchema: { recipeId: z.string().describe("An id from list_recipes.") },
      annotations: { readOnlyHint: true },
    },
    ({ recipeId }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const recipe = await prisma.recipe.findFirst({
          where: { id: recipeId, householdId: household.id },
          select: {
            id: true,
            name: true,
            servings: true,
            instructions: true,
            notes: true,
            sourceUrl: true,
            tags: true,
            mealTypes: true,
            isFavorite: true,
            cookSoonAt: true,
            caloriesPerServing: true,
            proteinGramsPerServing: true,
            carbsGramsPerServing: true,
            fatGramsPerServing: true,
            ingredients: {
              select: {
                name: true,
                quantity: true,
                unit: true,
                note: true,
                untracked: true,
                inventoryItemId: true,
                inventoryItem: { select: { name: true } },
              },
            },
            components: {
              select: { componentRecipeId: true, quantity: true, componentRecipe: { select: { name: true } } },
            },
          },
        });
        if (!recipe) return toolError(NOT_FOUND);
        const { cookSoonAt, ingredients, components, ...rest } = recipe;
        return toolOk({
          ...rest,
          cookSoon: cookSoonAt !== null,
          ingredients: ingredients.map(({ inventoryItemId, inventoryItem, ...row }) => ({
            ...row,
            itemId: inventoryItemId,
            pantryItem: inventoryItem?.name ?? null,
          })),
          components: components.map((c) => ({
            recipeId: c.componentRecipeId,
            name: c.componentRecipe.name,
            quantity: c.quantity,
          })),
        });
      }),
  );

  server.registerTool(
    "create_recipe",
    {
      title: "Create a recipe",
      description:
        "Adds a recipe to the household's recipe book. Ingredients link to the pantry item named exactly like them unless an itemId (from list_inventory) or untracked is given; no pantry item is ever created. Returns the new recipeId.",
      inputSchema: recipeFieldsInput,
    },
    (input) => runTool(() => createRecipe(input)),
  );

  server.registerTool(
    "update_recipe",
    {
      title: "Edit a recipe",
      description:
        "Changes a recipe (an id from list_recipes). Only the fields given change; `ingredients` and `components`, when given, replace the whole list (read it with get_recipe first to keep rows). An empty string clears a text field, null a nutrition value.",
      inputSchema: {
        recipeId: z.string(),
        ...recipeFieldsInput,
        name: recipeFieldsInput.name.optional(),
      },
    },
    ({ recipeId, ...input }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const current = await prisma.recipe.findFirst({
          where: { id: recipeId, householdId: household.id },
          select: {
            name: true,
            servings: true,
            instructions: true,
            notes: true,
            sourceUrl: true,
            tags: true,
            mealTypes: true,
            caloriesPerServing: true,
            proteinGramsPerServing: true,
            carbsGramsPerServing: true,
            fatGramsPerServing: true,
            ingredients: {
              select: {
                name: true,
                quantity: true,
                unit: true,
                note: true,
                rawText: true,
                untracked: true,
                inventoryItemId: true,
              },
            },
            components: { select: { componentRecipeId: true, quantity: true } },
          },
        });
        if (!current) return toolError(NOT_FOUND);
        // What the edit dialog would post with only these fields touched:
        // every other field as stored, and a kept ingredient row with its
        // link carried through as an explicit decision, so an edit never
        // re-links a row by name (MATCH-1).
        const keep = <T>(value: T | undefined, stored: T) => (value === undefined ? stored : value);
        const fields: RecipeFields = {
          name: input.name ?? current.name,
          servings: input.servings ?? current.servings,
          instructions: keep(input.instructions, current.instructions),
          notes: keep(input.notes, current.notes),
          sourceUrl: keep(input.sourceUrl, current.sourceUrl),
          tags: input.tags ?? current.tags,
          mealTypes: input.mealTypes ?? current.mealTypes,
          caloriesPerServing: keep(input.caloriesPerServing, current.caloriesPerServing),
          proteinGramsPerServing: keep(input.proteinGramsPerServing, current.proteinGramsPerServing),
          carbsGramsPerServing: keep(input.carbsGramsPerServing, current.carbsGramsPerServing),
          fatGramsPerServing: keep(input.fatGramsPerServing, current.fatGramsPerServing),
          ingredients:
            input.ingredients ??
            current.ingredients.map((row) => ({
              name: row.name,
              quantity: row.quantity,
              unit: row.unit,
              note: row.note ?? undefined,
              rawText: row.rawText,
              itemId: row.inventoryItemId ?? undefined,
              untracked: row.untracked,
            })),
          components:
            input.components ??
            current.components.map((c) => ({ recipeId: c.componentRecipeId, quantity: c.quantity })),
        };
        return fromActionResult(await updateRecipeAction({}, recipeFormData(fields, recipeId)), { ok: true, recipeId });
      }),
  );

  server.registerTool(
    "delete_recipe",
    {
      title: "Delete a recipe",
      description:
        "Deletes a recipe (an id from list_recipes) and its prepared batches. Refused while another recipe uses it as a sub-recipe.",
      inputSchema: { recipeId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ recipeId }) => runTool(async () => fromActionResult(await deleteRecipeAction(recipeId))),
  );

  server.registerTool(
    "duplicate_recipe",
    {
      title: "Duplicate a recipe",
      description:
        'Copies a recipe (an id from list_recipes) as "<name> (copy)", ingredients and sub-recipes included, to make a variant. Returns the copy\'s recipeId.',
      inputSchema: { recipeId: z.string() },
    },
    ({ recipeId }) => runTool(async () => fromActionResult(await duplicateRecipeAction(recipeId))),
  );

  server.registerTool(
    "set_recipe_favorite",
    {
      title: "Star or unstar a recipe",
      description:
        "Marks a recipe (an id from list_recipes) as a household favourite or not. Favourites lead suggestions such as fill_empty_days.",
      inputSchema: { recipeId: z.string(), favorite: z.boolean() },
      annotations: { idempotentHint: true },
    },
    ({ recipeId, favorite }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const recipe = await prisma.recipe.findFirst({
          where: { id: recipeId, householdId: household.id },
          select: { isFavorite: true },
        });
        if (!recipe) return toolError(NOT_FOUND);
        if (recipe.isFavorite === favorite) return toolOk({ ok: true, favorite });
        return fromActionResult(await toggleRecipeFavoriteAction(recipeId), { ok: true, favorite });
      }),
  );

  server.registerTool(
    "set_recipe_cook_soon",
    {
      title: "Put a recipe on Cook soon",
      description:
        "Puts a recipe (an id from list_recipes) on the Cook soon shelf, or takes it off. It leaves the shelf on its own once it's planned on a day or cooked.",
      inputSchema: { recipeId: z.string(), cookSoon: z.boolean() },
      annotations: { idempotentHint: true },
    },
    ({ recipeId, cookSoon }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const recipe = await prisma.recipe.findFirst({
          where: { id: recipeId, householdId: household.id },
          select: { cookSoonAt: true },
        });
        if (!recipe) return toolError(NOT_FOUND);
        if ((recipe.cookSoonAt !== null) === cookSoon) return toolOk({ ok: true, cookSoon });
        return fromActionResult(await toggleRecipeCookSoonAction(recipeId), { ok: true, cookSoon });
      }),
  );

  server.registerTool(
    "import_recipe_from_url",
    {
      title: "Import a recipe from a web page",
      description:
        "Reads the recipe on a web page (name, ingredients, instructions, diet tags). With save: true it is added to the recipe book (as create_recipe would) and its recipeId returned; otherwise it is only returned, to review or adjust before create_recipe.",
      inputSchema: {
        url: z.string().describe("An http or https link to a recipe page."),
        save: z.boolean().optional(),
        servings: z.number().int().min(1).max(1000).optional().describe("Portions it makes, when saving; defaults to 4."),
      },
      annotations: { openWorldHint: true },
    },
    ({ url, save, servings }) =>
      runTool(async () => {
        const imported = await importRecipeFromUrlAction({}, toFormData({ url }));
        if (imported.error || !imported.recipe) return toolError(imported.error ?? "No recipe found on that page.");
        const { recipe } = imported;
        if (!save) return toolOk({ saved: false, recipe });
        const fields: RecipeFields = {
          name: recipe.name,
          servings,
          instructions: recipe.instructions,
          sourceUrl: recipe.sourceUrl,
          tags: recipe.tags,
          ingredients: recipe.ingredients,
        };
        const created: ActionState = await createRecipeAction({}, recipeFormData(fields));
        return fromActionResult(created, { saved: true, recipeId: created.createdId, recipe });
      }),
  );

  server.registerTool(
    "search_recipe_catalog",
    {
      title: "Discover recipes",
      description:
        "Searches Squirrel's built-in recipe catalog (Discover), ranked by how much of each the pantry already has and what's about to expire. Returns catalogIds for get_catalog_recipe and add_catalog_recipe.",
      inputSchema: {
        query: z.string().optional(),
        tags: z.array(z.enum(RECIPE_TAGS)).optional().describe("Only recipes with all of these tags."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ query, tags }) =>
      runTool(async () => {
        const result = await searchRecipeCatalogAction({ query: query ?? "", tags: tags ?? [] });
        if (result.error) return toolError(result.error);
        return toolOk({
          results: (result.results ?? []).slice(0, 30).map(({ id, ...rest }) => ({ catalogId: id, ...rest })),
        });
      }),
  );

  server.registerTool(
    "get_catalog_recipe",
    {
      title: "Get a catalog recipe",
      description:
        "A Discover catalog recipe (a catalogId from search_recipe_catalog) in full, each ingredient with whether the pantry has it.",
      inputSchema: { catalogId: z.string() },
      annotations: { readOnlyHint: true },
    },
    ({ catalogId }) =>
      runTool(async () => {
        const result = await getCatalogRecipeAction(catalogId);
        if (result.error || !result.recipe) return toolError(result.error ?? "No such catalog recipe.");
        const haves = result.haves ?? [];
        return toolOk({
          ...result.recipe,
          ingredients: result.recipe.ingredients.map((row, i) => ({ ...row, inPantry: haves[i] ?? false })),
        });
      }),
  );

  server.registerTool(
    "add_catalog_recipe",
    {
      title: "Save a catalog recipe",
      description:
        "Adds a Discover catalog recipe (a catalogId from search_recipe_catalog) to the household's recipe book. Returns the new recipeId.",
      inputSchema: { catalogId: z.string() },
    },
    ({ catalogId }) =>
      runTool(async () => {
        const result = await getCatalogRecipeAction(catalogId);
        if (result.error || !result.recipe) return toolError(result.error ?? "No such catalog recipe.");
        return createRecipe(result.recipe);
      }),
  );

  server.registerTool(
    "list_cookable_recipes",
    {
      title: "What can I cook now?",
      description:
        "The household's recipes that the pantry covers, or nearly (at most two ingredients missing), best first, each with the names of what's missing.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const recipes = await prisma.recipe.findMany({
          where: { householdId: household.id },
          select: { id: true, name: true, isFavorite: true },
        });
        const cookable = await getCookableRecipes(household.id, recipes);
        return toolOk(cookable.map(({ recipeId, recipeName, missingIngredientNames, isFavorite }) => ({
          recipeId,
          name: recipeName,
          missing: missingIngredientNames,
          isFavorite,
        })));
      }),
  );
}
