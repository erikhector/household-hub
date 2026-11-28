// Shared constants/types for the meal-planning feature. Kept separate from
// actions.ts because a "use server" file may only export async functions —
// these plain values need to be importable from both Server and Client
// Components.

export const MEAL_TYPES = ["BREAKFAST", "LUNCH", "DINNER", "SNACK"] as const;
export type MealType = (typeof MEAL_TYPES)[number];

const MEAL_TYPE_SET: ReadonlySet<unknown> = new Set(MEAL_TYPES);

/**
 * Kitchen loop: the meal of the day an hour on the cook's own clock falls in,
 * for "I cooked this" on the recipe sheet, which records today's meal
 * without asking for a slot. Breakfast until 11, lunch until 16, dinner
 * after. Never SNACK: nobody reaches for a recipe's "I cooked this" for one,
 * and a wrong guess can be moved on the planner.
 */
export function mealTypeForHour(hour: number): MealType {
  if (hour < 11) return "BREAKFAST";
  if (hour < 16) return "LUNCH";
  return "DINNER";
}

/** The slot "I cooked this" saves a recipe's meal in: the recipe's own meal
 * type when it's tagged with exactly one (a breakfast porridge cooked at
 * 17:00 is still breakfast), else the one for the time of day. */
export function mealTypeForCook(hour: number, recipeMealTypes: readonly MealType[] = []): MealType {
  return recipeMealTypes.length === 1 ? recipeMealTypes[0] : mealTypeForHour(hour);
}

/**
 * GAP-72: normalizes untrusted input (FormData.getAll("mealTypes"), a stored
 * enum[]) to a deduped MealType[] in canonical order. Unknown values are
 * dropped rather than rejected, like parseRecipeTags, so a stale tab can't
 * make a recipe unsaveable and nothing outside the enum reaches Prisma.
 * Dependency-free (no zod) because client components import this file.
 */
export function parseMealTypes(values: Iterable<unknown>): MealType[] {
  const found = new Set<unknown>();
  let seen = 0;
  for (const value of values) {
    if (++seen > 100) break;
    found.add(typeof value === "string" ? value.trim() : value);
  }
  return MEAL_TYPES.filter((type) => MEAL_TYPE_SET.has(type) && found.has(type));
}

// Sentinel used in the "assign a meal" <Select> to mean "type a freeform
// meal name instead of picking a recipe" — mirrors the `"__all__"` sentinel
// pattern already used for InventoryClient's filter selects (see
// REQUIREMENTS.md's Conventions section).
export const CUSTOM_RECIPE_SENTINEL = "__custom__";

// Same sentinel pattern, used in the "add missing ingredients" dialog's
// target-list <Select> to mean "create a new shopping list" instead of
// picking an existing active one.
export const NEW_SHOPPING_LIST_SENTINEL = "__new_list__";

// UX-HOME-3: `?tab=recipes&recipe=<id>&cook=1` opens that recipe's cook mode
// (RecipeManager), so Home's "Start cooking" lands at the stove, not a list.
export const COOK_PARAM = "cook";

// GAP-59: the meal-plan search waits for this many characters, in the field
// (to know when to ask) and the loader (to refuse), since a one-letter query
// matches half the plan.
export const MEAL_SEARCH_MIN_CHARS = 2;

// GAP-81: the cap on MealPlanEntry.note, a one-line reminder on a planned
// meal. Shared by the form's maxLength and the actions' Zod schema.
export const MAX_MEAL_NOTE_LENGTH = 200;
