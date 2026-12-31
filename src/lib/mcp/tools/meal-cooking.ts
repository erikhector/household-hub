import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { dayKey, todayKey } from "@/lib/mcp/context";
import { fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import {
  appendDeductions,
  dateKey,
  deductionInput,
  suggestedDeductions,
  type Deduction,
} from "@/lib/mcp/tools/meal-forms";
import { MEAL_TYPES, NEW_SHOPPING_LIST_SENTINEL } from "@/app/dashboard/meal-planning/meal-types";
import { parseDateKey } from "@/app/dashboard/meal-planning/date-utils";
import {
  addMissingIngredientsToShoppingListAction,
  markMealEntryCookedAction,
  markRecipeCookedTodayAction,
  previewCookedIngredientsAction,
  previewCookedRecipeAction,
  previewMissingIngredientsAction,
  type MissingIngredientsInput,
} from "@/app/dashboard/meal-planning/cooking-actions";
import {
  assignBatchPortionsAction,
  discardBatchAction,
  previewPrepIngredientsAction,
  recordPrepAction,
  unassignBatchPortionAction,
} from "@/app/dashboard/meal-planning/prep-actions";
import { getActiveBatches } from "@/app/dashboard/meal-planning/prepared-batches";
import { MAX_PREP_DISHES } from "@/app/dashboard/meal-planning/prepared-batch-calc";
import type { CookedIngredientData } from "@/components/meal-planning/types";

// MCP-5: the kitchen side of meal planning. "Mark as cooked" and "Record
// prep" are a preview (what would come out of the pantry) and a commit with
// the reviewed amounts; the tools take the same two steps, and when the
// assistant sends no amounts they commit the checklist exactly as the dialog
// opens it. The toast Undos aren't tools: an assistant fixes a mistake with
// adjust_inventory_quantity and the planner tools, as a person would after
// the toast has gone. The cook dialog's "Not counted" fixes ("Same as…",
// "Don't track") aren't either: link the ingredient with update_recipe.

const deductionsField = z
  .array(deductionInput)
  .max(300)
  .optional()
  .describe(
    "What to take out of the pantry. Left out, every item the preview lists comes off at its suggested amount; [] takes nothing off.",
  );

/** A cook/prep preview's rows, as the assistant reads them. */
function previewItems(items: readonly CookedIngredientData[]) {
  return items.map((item) => ({
    itemId: item.inventoryItemId,
    name: item.name,
    onHand: item.onHandQuantity,
    unit: item.unit,
    suggestedQuantity: item.suggestedQuantity,
    needed: `${item.requiredQuantity} ${item.requiredUnit}`,
    unitMismatch: item.unitMismatch,
  }));
}

const missingScopeInput = {
  from: dateKey.optional().describe("First day of the range (with `to`)."),
  to: dateKey.optional().describe("The day after the range ends; at most 31 days after `from`."),
  recipeId: z.string().optional().describe("Instead of a range: one recipe (an id from list_recipes)."),
  portions: z.number().int().min(1).max(1000).optional().describe("With recipeId; defaults to its servings."),
};

export function registerCookingTools(server: McpServer) {
  server.registerTool(
    "preview_missing_ingredients",
    {
      title: "What's missing for the plan",
      description:
        "The ingredients the planned meals in a date range (or one recipe, by recipeId) need beyond what's in the pantry. Read-only; add_missing_ingredients_to_shopping_list puts them on a list.",
      inputSchema: missingScopeInput,
      annotations: { readOnlyHint: true },
    },
    (input) =>
      runTool(async () => {
        const scope = await resolveMissingScope(input);
        if ("error" in scope) return toolError(scope.error);
        const result = await previewMissingIngredientsAction(scope);
        if ("error" in result) return toolError(result.error);
        return toolOk({
          items: result.items.map((item) => ({
            name: item.name,
            missingQuantity: item.missingQuantity,
            unit: item.unit,
            note: item.note,
            unitMismatch: item.unitMismatch,
          })),
        });
      }),
  );

  server.registerTool(
    "add_missing_ingredients_to_shopping_list",
    {
      title: "Add what's missing to a shopping list",
      description:
        "Puts everything preview_missing_ingredients finds for the range (or recipe) on a shopping list. A row already pending on the list is raised to the amount needed, never doubled.",
      inputSchema: {
        ...missingScopeInput,
        listId: z
          .string()
          .optional()
          .describe("An active list (from list_shopping_lists). Left out, a new list is made."),
        newListName: z.string().max(120).optional().describe("The new list's name; defaults to a dated one."),
      },
    },
    ({ listId, newListName, ...input }) =>
      runTool(async () => {
        const scope = await resolveMissingScope(input);
        if ("error" in scope) return toolError(scope.error);
        const preview = await previewMissingIngredientsAction(scope);
        if ("error" in preview) return toolError(preview.error);
        if (preview.items.length === 0) return toolOk({ ok: true, addedCount: 0, nothingMissing: true });
        // The plan's own amounts, unedited: posted the way Home's one-tap
        // "Add missing" does (quantitiesSuggested), so an amount past the
        // cap is capped rather than failing a row nobody typed.
        const form = toFormData({
          targetListId: listId ?? NEW_SHOPPING_LIST_SENTINEL,
          newListName,
          quantitiesSuggested: "1",
        });
        for (const item of preview.items) {
          form.append("itemName", item.name);
          form.append("itemQuantity", String(item.missingQuantity));
          form.append("itemUnit", item.unit);
          form.append("itemNote", item.note ?? "");
        }
        const result = await addMissingIngredientsToShoppingListAction({}, form);
        return fromActionResult(result, {
          ok: true,
          listId: result.listId,
          addedCount: result.addedCount,
          toppedUpCount: result.toppedUpCount,
        });
      }),
  );

  server.registerTool(
    "preview_cook",
    {
      title: "Preview cooking a meal",
      description:
        "What cooking a planned meal (entryId from get_meal_plan) or a recipe (recipeId and portions) would take out of the pantry: each item's suggested amount, plus ingredients that can't be counted. Read-only.",
      inputSchema: {
        entryId: z.string().optional(),
        recipeId: z.string().optional(),
        portions: z.number().int().min(1).max(1000).optional().describe("With recipeId; defaults to its servings."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ entryId, recipeId, portions }) =>
      runTool(async () => {
        if (!entryId && !recipeId) return toolError("Give an entryId or a recipeId.");
        let preview;
        if (entryId) {
          preview = await previewCookedIngredientsAction(entryId);
        } else {
          const servings = portions ?? (await servingsOf(recipeId!));
          if (servings === null) return toolError(RECIPE_NOT_FOUND);
          preview = await previewCookedRecipeAction({ recipeId: recipeId!, portions: servings });
        }
        if ("error" in preview) return toolError(preview.error);
        return toolOk({
          items: previewItems(preview.items),
          notCounted: preview.notCounted.map(({ name, quantity, unit }) => ({ name, quantity, unit })),
        });
      }),
  );

  server.registerTool(
    "cook_meal",
    {
      title: "Mark a planned meal as cooked",
      description:
        "Marks a planned meal (entryId from get_meal_plan) as cooked and takes its ingredients out of the pantry. Optionally records leftover servings as a prepared batch to plan later. Cooking it twice changes nothing. A meal eaten from a prepared batch only records that it was eaten.",
      inputSchema: {
        entryId: z.string(),
        deductions: deductionsField,
        leftoverServings: z.number().int().min(0).max(100).optional(),
        cookDay: z
          .enum(["planned", "today"])
          .optional()
          .describe(
            "The day it was cooked, which dates the leftovers. Defaults to planned, the day it's on the plan. Pass today for a meal planned for an earlier day but cooked today.",
          ),
      },
    },
    ({ entryId, deductions, leftoverServings, cookDay = "planned" }) =>
      runTool(async () => {
        let rows: Deduction[] | undefined = deductions;
        if (!rows) {
          const preview = await previewCookedIngredientsAction(entryId);
          // A free-text meal has no recipe and so nothing to deduct, but
          // can still be marked cooked.
          rows = "error" in preview ? [] : suggestedDeductions(preview.items);
        }
        const form = appendDeductions(toFormData({ entryId, leftoverServings, cookDay }), rows);
        const result = await markMealEntryCookedAction({}, form);
        return fromActionResult(result, cookResult(result));
      }),
  );

  server.registerTool(
    "cook_recipe",
    {
      title: "I cooked this",
      description:
        "Records cooking a recipe (an id from list_recipes) that may not be on the plan: puts it on the plan for the day (today by default) as cooked, or marks the same recipe already planned that day, and takes its ingredients out of the pantry. Safe to retry: if this recipe was already cooked for that day in the last few minutes, that meal is returned with duplicate: true and nothing more comes out of the pantry.",
      inputSchema: {
        recipeId: z.string(),
        portions: z.number().int().min(1).max(1000).optional().describe("Defaults to the recipe's servings."),
        date: dateKey.optional().describe("The day it was cooked, which also dates any leftovers. Defaults to today."),
        mealType: z.enum(MEAL_TYPES).optional().describe("Defaults to DINNER."),
        deductions: deductionsField,
        leftoverServings: z.number().int().min(0).max(100).optional(),
      },
    },
    ({ recipeId, portions, date, mealType, deductions, leftoverServings }) =>
      runTool(async () => {
        const servings = portions ?? (await servingsOf(recipeId));
        if (servings === null) return toolError(RECIPE_NOT_FOUND);
        const day = date ?? (await todayKey());
        const recent = await recentCook(recipeId, day);
        if (recent) return toolOk({ ok: true, duplicate: true, entryId: recent.id });
        let rows: Deduction[] | undefined = deductions;
        if (!rows) {
          const preview = await previewCookedRecipeAction({ recipeId, portions: servings });
          if ("error" in preview) return toolError(preview.error);
          rows = suggestedDeductions(preview.items);
        }
        const form = appendDeductions(
          toFormData({
            recipeId,
            portions: servings,
            date: day,
            mealType: mealType ?? "DINNER",
            leftoverServings,
          }),
          rows,
        );
        const result = await markRecipeCookedTodayAction({}, form);
        return fromActionResult(result, { ...cookResult(result), entryId: result.entryId });
      }),
  );

  server.registerTool(
    "list_prepared_batches",
    {
      title: "List meal-prep batches",
      description:
        "The household's prepared batches still to eat (meal prep and recorded leftovers): recipe, portions left, eat-by date and how many planned meals use them. batchIds are for assign_batch_portions and discard_prepared_batch.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const batches = await getActiveBatches(household.id);
        return toolOk(
          batches.map((b) => ({
            batchId: b.id,
            recipeId: b.recipeId,
            recipe: b.recipeName,
            totalPortions: b.totalPortions,
            remainingPortions: b.remainingPortions,
            cookedAt: b.cookedAt,
            expiryDate: b.expiryDate?.slice(0, 10) ?? null,
            cookedBy: b.cookedByName,
            plannedMeals: b.plannedCount,
          })),
        );
      }),
  );

  const dishesField = z
    .array(
      z.object({
        recipeId: z.string().describe("An id from list_recipes."),
        portions: z.number().int().min(1).max(100),
      }),
    )
    .min(1)
    .max(MAX_PREP_DISHES);

  server.registerTool(
    "preview_prep",
    {
      title: "Preview a meal-prep session",
      description:
        "What batch-cooking these dishes would take out of the pantry, per item, with suggested amounts. Read-only; record_prep records it.",
      inputSchema: { dishes: dishesField },
      annotations: { readOnlyHint: true },
    },
    ({ dishes }) =>
      runTool(async () => {
        const preview = await previewPrepIngredientsAction(dishes);
        if ("error" in preview) return toolError(preview.error);
        return toolOk({ items: previewItems(preview.items) });
      }),
  );

  server.registerTool(
    "record_prep",
    {
      title: "Record a meal-prep session",
      description:
        "Records batch-cooking: one prepared batch per dish (portions to eat over the coming days, with an eat-by date) and the ingredients taken out of the pantry. Plan the portions with assign_batch_portions. Safe to retry: the same dishes (recipes, portions and eat-by dates) recorded in the last few minutes return those batches with duplicate: true and nothing more comes out of the pantry.",
      inputSchema: {
        dishes: z
          .array(
            z.object({
              recipeId: z.string().describe("An id from list_recipes."),
              portions: z.number().int().min(1).max(100),
              expiryDate: dateKey.optional().describe("Eat by; defaults to a few days after today."),
            }),
          )
          .min(1)
          .max(MAX_PREP_DISHES),
        deductions: deductionsField,
      },
    },
    ({ dishes, deductions }) =>
      runTool(async () => {
        const recent = await recentPrep(dishes);
        if (recent) {
          return toolOk({
            ok: true,
            duplicate: true,
            batchIds: recent,
            portions: dishes.reduce((sum, dish) => sum + dish.portions, 0),
          });
        }
        let rows: Deduction[] | undefined = deductions;
        if (!rows) {
          const preview = await previewPrepIngredientsAction(dishes.map(({ recipeId, portions }) => ({ recipeId, portions })));
          if ("error" in preview) return toolError(preview.error);
          rows = suggestedDeductions(preview.items);
        }
        const form = new FormData();
        for (const dish of dishes) {
          form.append("dishRecipeId", dish.recipeId);
          form.append("dishPortions", String(dish.portions));
          form.append("dishExpiry", dish.expiryDate ?? "");
        }
        const result = await recordPrepAction({}, appendDeductions(form, rows));
        return fromActionResult(result, {
          ok: true,
          batchIds: result.undo?.batchIds,
          portions: result.portions,
          deducted: result.undo?.rows,
        });
      }),
  );

  server.registerTool(
    "assign_batch_portions",
    {
      title: "Plan meals from a prepared batch",
      description:
        "Puts portions of a prepared batch (a batchId from list_prepared_batches) on the plan, one meal per slot. Fails if the batch hasn't that many portions left.",
      inputSchema: {
        batchId: z.string(),
        slots: z
          .array(z.object({ date: dateKey, mealType: z.enum(MEAL_TYPES), portions: z.number().int().min(1) }))
          .min(1)
          .max(31),
      },
    },
    (input) => runTool(async () => fromActionResult(await assignBatchPortionsAction(input))),
  );

  server.registerTool(
    "unassign_batch_portion",
    {
      title: "Stop eating a meal from its batch",
      description:
        "Unlinks a planned meal (entryId from get_meal_plan, one with a preparedBatchId) from its prepared batch and gives the portions back to the batch. The meal stays planned, to be cooked fresh.",
      inputSchema: { entryId: z.string() },
    },
    ({ entryId }) => runTool(async () => fromActionResult(await unassignBatchPortionAction(entryId))),
  );

  server.registerTool(
    "discard_prepared_batch",
    {
      title: "Discard a prepared batch",
      description:
        "Throws away a prepared batch (a batchId from list_prepared_batches): it's deleted and the planned meals that ate from it stay planned without it.",
      inputSchema: { batchId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ batchId }) =>
      runTool(async () => {
        const result = await discardBatchAction(batchId);
        return fromActionResult(result, { ok: true });
      }),
  );
}

/** What a cook did, for the assistant to report: the amounts that came off,
 * the leftovers batch, and what ran low onto "Next shop". */
function cookResult(result: Awaited<ReturnType<typeof markMealEntryCookedAction>>) {
  return {
    ok: true,
    deducted: result.undo?.taken ?? [],
    leftoversBatchId: result.leftovers?.batchId,
    addedToShoppingList: result.autoAdded?.map((item) => item.itemName),
  };
}

const RECIPE_NOT_FOUND = "No such recipe. Look recipe ids up with list_recipes.";

// How far back cook_recipe and record_prep look for the call they'd repeat.
// An assistant that loses a response retries within seconds; a household
// cooking the same recipe again on purpose does so hours later, not within
// minutes. cook_meal needs no window: its entry is claimed once, for good,
// inside markMealEntryCookedAction.
const RETRY_WINDOW_MS = 5 * 60 * 1000;

/** The meal a cook_recipe retry would repeat: this recipe, cooked for that
 * day within the retry window. Not matched on the meal slot: the action
 * cooks a meal of the recipe already planned that day whatever its slot, so
 * the first call's meal can sit in a different one from the one asked. A
 * meal eaten from a prep batch isn't a cook of the recipe. */
async function recentCook(recipeId: string, day: string) {
  const { household } = await requireHousehold();
  return prisma.mealPlanEntry.findFirst({
    where: {
      mealPlan: { householdId: household.id },
      recipeId,
      date: parseDateKey(day),
      preparedBatchId: null,
      consumedAt: { gte: new Date(Date.now() - RETRY_WINDOW_MS) },
    },
    orderBy: { consumedAt: "desc" },
    select: { id: true },
  });
}

/** The batches of a record_prep this call would repeat, in dish order: a
 * prep within the retry window (its batches share one cookedAt) with
 * exactly these dishes, by recipe, portions and the eat-by date when one is
 * given. Null when there's none. */
async function recentPrep(
  dishes: readonly { recipeId: string; portions: number; expiryDate?: string }[],
): Promise<string[] | null> {
  const { household } = await requireHousehold();
  const batches = await prisma.preparedBatch.findMany({
    where: { householdId: household.id, cookedAt: { gte: new Date(Date.now() - RETRY_WINDOW_MS) } },
    orderBy: { cookedAt: "desc" },
    select: { id: true, recipeId: true, totalPortions: true, cookedAt: true, expiryDate: true },
  });
  // A cook with leftovers (markMealEntryCookedAction, GAP-8) also makes a
  // batch, which would otherwise look exactly like a one-dish prep and turn
  // a real prep into a "duplicate" that deducts nothing. The cook stamps the
  // entry's consumedAt and the batch's cookedAt with the very same Date
  // (cooking-actions.ts), so only an exact match is leftovers. A window
  // would also catch a real prep made seconds after a cook of its recipe,
  // and turn its retry into a second prep. Leftovers dated to an earlier
  // day (GAP-114) match no consumedAt, but the query above never returns
  // them: they're cooked at that day's UTC midnight, hours before the window.
  const cooks = batches.length
    ? await prisma.mealPlanEntry.findMany({
        where: {
          mealPlan: { householdId: household.id },
          recipeId: { in: [...new Set(batches.map((batch) => batch.recipeId))] },
          preparedBatchId: null,
          consumedAt: { in: [...new Set(batches.map((batch) => batch.cookedAt.getTime()))].map((ms) => new Date(ms)) },
        },
        select: { recipeId: true, consumedAt: true },
      })
    : [];
  const isLeftovers = (batch: (typeof batches)[number]) =>
    cooks.some(
      (cook) =>
        cook.recipeId === batch.recipeId &&
        cook.consumedAt?.getTime() === batch.cookedAt.getTime(),
    );
  const preps = new Map<number, typeof batches>();
  for (const batch of batches) {
    if (isLeftovers(batch)) continue;
    const key = batch.cookedAt.getTime();
    preps.set(key, [...(preps.get(key) ?? []), batch]);
  }
  for (const prep of preps.values()) {
    if (prep.length !== dishes.length) continue;
    const unused = [...prep];
    const ids: string[] = [];
    for (const dish of dishes) {
      const i = unused.findIndex(
        (batch) =>
          batch.recipeId === dish.recipeId &&
          batch.totalPortions === dish.portions &&
          (!dish.expiryDate || dayKey(batch.expiryDate) === dish.expiryDate),
      );
      if (i === -1) break;
      ids.push(unused[i].id);
      unused.splice(i, 1);
    }
    if (ids.length === dishes.length) return ids;
  }
  return null;
}

/** A recipe's own servings, the portions a cook defaults to; null when it
 * isn't one of this household's recipes. */
async function servingsOf(recipeId: string): Promise<number | null> {
  const { household } = await requireHousehold();
  const recipe = await prisma.recipe.findFirst({
    where: { id: recipeId, householdId: household.id },
    select: { servings: true },
  });
  return recipe?.servings ?? null;
}

/** The missing-ingredients scope: a date range, or one recipe at a portion
 * count (its servings unless given). */
async function resolveMissingScope(input: {
  from?: string;
  to?: string;
  recipeId?: string;
  portions?: number;
}): Promise<MissingIngredientsInput | { error: string }> {
  if (input.recipeId) {
    const portions = input.portions ?? (await servingsOf(input.recipeId));
    return portions === null ? { error: RECIPE_NOT_FOUND } : { recipeId: input.recipeId, portions };
  }
  if (input.from && input.to) return { from: input.from, to: input.to };
  return { error: "Give a date range (from and to) or a recipeId." };
}
