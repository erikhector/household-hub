import { z } from "zod";
import { RECIPE_TAGS } from "@/lib/recipe-tags";
import { MEAL_TYPES } from "@/app/dashboard/meal-planning/meal-types";

// MCP-5: the meal-planning tools' inputs, and the FormData the recipe and
// cook forms post, built from them. The actions read parallel
// FormData.getAll() arrays (one value per ingredient row, per checklist row,
// per prep dish) that must line up by index, so these are written out here
// rather than through toFormData, which would drop an empty field and
// misalign the rows after it.

export const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "A date as YYYY-MM-DD");

// Nullish throughout, with null read as "left out", so a row from
// get_recipe (which says `itemId: null`, `note: null`) can be sent back as is.
const recipeIngredientInput = z.object({
  name: z.string().min(1).describe('The ingredient as the recipe names it, e.g. "yellow onion (chopped)".'),
  quantity: z.number().positive().nullish().describe("Defaults to 1."),
  unit: z.string().nullish().describe('E.g. "g", "dl", "pcs" (the default).'),
  note: z.string().nullish().describe('A prep note, e.g. "finely chopped".'),
  itemId: z
    .string()
    .nullish()
    .describe(
      "The pantry item this ingredient uses up (an id from list_inventory). Left out, it links to the item with exactly the same name, if there is one.",
    ),
  untracked: z
    .boolean()
    .nullish()
    .describe('True for something not kept in the pantry (water, "salt to taste"): never counted or deducted.'),
});
type RecipeIngredientInput = z.infer<typeof recipeIngredientInput> & { rawText?: string | null };

const recipeComponentInput = z.object({
  recipeId: z.string().describe("Another recipe used inside this one (an id from list_recipes), e.g. a sauce."),
  quantity: z.number().positive().optional().describe("How many batches of it; defaults to 1."),
});

/** The recipe form's fields, in the shape the tools take them. */
export const recipeFieldsInput = {
  name: z.string().min(1).max(120),
  servings: z.number().int().min(1).max(1000).optional().describe("Portions the recipe makes; defaults to 4."),
  instructions: z.string().max(4000).optional(),
  notes: z.string().optional().describe("The household's own notes on the recipe."),
  sourceUrl: z.string().optional().describe("Where the recipe came from (http or https)."),
  tags: z.array(z.enum(RECIPE_TAGS)).optional().describe("Diet and speed tags."),
  mealTypes: z
    .array(z.enum(MEAL_TYPES))
    .optional()
    .describe("Which meals it suits; none means any meal."),
  caloriesPerServing: z.number().min(0).nullable().optional(),
  proteinGramsPerServing: z.number().min(0).nullable().optional(),
  carbsGramsPerServing: z.number().min(0).nullable().optional(),
  fatGramsPerServing: z.number().min(0).nullable().optional(),
  ingredients: z.array(recipeIngredientInput).max(100).optional(),
  components: z.array(recipeComponentInput).max(50).optional().describe("Sub-recipes."),
};

export type RecipeFields = {
  name: string;
  servings?: number;
  instructions?: string | null;
  notes?: string | null;
  sourceUrl?: string | null;
  tags?: readonly string[];
  mealTypes?: readonly string[];
  caloriesPerServing?: number | null;
  proteinGramsPerServing?: number | null;
  carbsGramsPerServing?: number | null;
  fatGramsPerServing?: number | null;
  ingredients?: readonly RecipeIngredientInput[];
  components?: readonly { recipeId: string; quantity?: number }[];
};

const NUTRITION = ["caloriesPerServing", "proteinGramsPerServing", "carbsGramsPerServing", "fatGramsPerServing"] as const;

/**
 * What RecipeFormDialog posts to createRecipeAction/updateRecipeAction. A row
 * with an item gets the "existing" decision and a don't-track row the
 * "untracked" one; any other row is sent undecided, which links only on an
 * exact name match and never creates a pantry item (MATCH-1).
 */
export function recipeFormData(fields: RecipeFields, recipeId?: string): FormData {
  const form = new FormData();
  if (recipeId) form.set("recipeId", recipeId);
  form.set("name", fields.name);
  form.set("servings", String(fields.servings ?? 4));
  if (fields.instructions) form.set("instructions", fields.instructions);
  if (fields.notes) form.set("notes", fields.notes);
  if (fields.sourceUrl) form.set("sourceUrl", fields.sourceUrl);
  for (const key of NUTRITION) {
    const value = fields[key];
    if (value !== null && value !== undefined) form.set(key, String(value));
  }
  for (const tag of fields.tags ?? []) form.append("tags", tag);
  for (const mealType of fields.mealTypes ?? []) form.append("mealTypes", mealType);
  for (const row of fields.ingredients ?? []) {
    form.append("ingredientName", row.name);
    form.append("ingredientQuantity", String(row.quantity ?? 1));
    form.append("ingredientUnit", row.unit ?? "");
    form.append("ingredientNote", row.note ?? "");
    form.append("ingredientRawText", row.rawText ?? "");
    form.append("ingredientDecision", row.itemId ? "existing" : row.untracked ? "untracked" : "");
    form.append("ingredientItemId", row.itemId ?? "");
  }
  for (const component of fields.components ?? []) {
    form.append("componentRecipeId", component.recipeId);
    form.append("componentQuantity", String(component.quantity ?? 1));
  }
  return form;
}

/** A row of the cook/prep checklist: how much to take off a pantry item. */
export const deductionInput = z.object({
  itemId: z.string().describe("A pantry item id (from the preview's items, or list_inventory)."),
  quantity: z.number().min(0).describe("How much to take off, in the item's own unit."),
});
export type Deduction = z.infer<typeof deductionInput>;

/** Appends the checklist's itemId/itemQuantity pairs (parseCookedRows). */
export function appendDeductions(form: FormData, rows: readonly Deduction[]): FormData {
  for (const row of rows) {
    form.append("itemId", row.itemId);
    form.append("itemQuantity", String(row.quantity));
  }
  return form;
}

/**
 * The checklist as the cook dialog opens it: every item the preview lists,
 * at its suggested amount (toReviewItems). A row whose units don't convert
 * suggests 0, which takes nothing off, so it's left out.
 */
export function suggestedDeductions(items: readonly { inventoryItemId: string; suggestedQuantity: number }[]): Deduction[] {
  return items
    .filter((item) => item.suggestedQuantity > 0)
    .map((item) => ({ itemId: item.inventoryItemId, quantity: item.suggestedQuantity }));
}
