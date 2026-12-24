import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { dayKey, todayKey } from "@/lib/mcp/context";
import { fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import { dateKey } from "@/lib/mcp/tools/meal-forms";
import { registerRecipeTools } from "@/lib/mcp/tools/meal-recipes";
import { registerCookingTools } from "@/lib/mcp/tools/meal-cooking";
import { parseRecipeTags, parseWeekdayTags } from "@/lib/recipe-tags";
import { addDays, getWeekStart, parseDateKey, toDateKey } from "@/app/dashboard/meal-planning/date-utils";
import { MEAL_TYPES } from "@/app/dashboard/meal-planning/meal-types";
import { proposeDinners } from "@/app/dashboard/meal-planning/fill-empty-days";
import {
  addMealEntryAction,
  copyWeekAction,
  deleteMealEntryAction,
  fillEmptyDaysAction,
  moveMealEntryAction,
  suggestLeftoversDayAction,
  updateMealEntryAction,
} from "@/app/dashboard/meal-planning/planner-actions";
import {
  addPicksAction,
  placePickAction,
  removePickAction,
  unplaceEntriesAction,
} from "@/app/dashboard/meal-planning/pick-actions";
import {
  applyMealPlanTemplateAction,
  deleteMealPlanTemplateAction,
  saveWeekAsTemplateAction,
} from "@/app/dashboard/meal-planning/template-actions";
import { searchMealPlanAction } from "@/app/dashboard/meal-planning/search-actions";

// MCP-1: meal planning and recipe tools. Weeks start on Monday, as in the
// planner; dates are `YYYY-MM-DD`. MCP-5 brought the planner to parity with
// the page (edit, move, copy a week, fill empty days, search, week picks,
// templates); the recipe book is in meal-recipes.ts, and cooking, meal prep
// and "Add missing" are in meal-cooking.ts. Left out: the planner's bulk
// edit, which is these same tools applied to several meals, and "Spread over
// the week", which is place_meal_pick once per pick.

const ENTRY_NOT_FOUND = "No such planned meal. Look entry ids up with get_meal_plan.";

export function registerMealTools(server: McpServer) {
  server.registerTool(
    "get_meal_plan",
    {
      title: "Get the meal plan",
      description:
        "The planned meals for the week containing `date` (today when left out): each entry's id, date, meal type, the recipe or free-text dish, portions, note, whether it's cooked and the prepared batch it eats from.",
      inputSchema: { date: dateKey.optional() },
      annotations: { readOnlyHint: true },
    },
    ({ date }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const weekStart = getWeekStart(parseDateKey(date ?? (await todayKey())));
        const plan = await prisma.mealPlan.findFirst({
          where: { householdId: household.id, weekStartDate: weekStart },
          select: {
            entries: {
              orderBy: [{ date: "asc" }, { mealType: "asc" }],
              select: {
                id: true,
                date: true,
                mealType: true,
                recipeId: true,
                recipe: { select: { name: true } },
                freeformName: true,
                portions: true,
                note: true,
                consumedAt: true,
                preparedBatchId: true,
              },
            },
          },
        });
        return toolOk({
          weekStart: toDateKey(weekStart),
          weekEnd: toDateKey(addDays(weekStart, 6)),
          entries: (plan?.entries ?? []).map((e) => ({
            id: e.id,
            date: dayKey(e.date),
            mealType: e.mealType,
            recipeId: e.recipeId,
            dish: e.recipe?.name ?? e.freeformName,
            portions: e.portions,
            note: e.note,
            cooked: e.consumedAt !== null,
            preparedBatchId: e.preparedBatchId,
          })),
        });
      }),
  );

  server.registerTool(
    "add_meal_to_plan",
    {
      title: "Plan a meal",
      description:
        "Puts a meal on the plan for a date and meal type: either one of the household's recipes (recipeId, see list_recipes) or a free-text dish (name).",
      inputSchema: {
        date: dateKey,
        mealType: z.enum(MEAL_TYPES),
        recipeId: z.string().optional(),
        name: z.string().max(120).optional(),
        portions: z.number().int().min(1).max(1000).optional(),
        note: z.string().optional(),
      },
    },
    (input) =>
      runTool(async () => {
        if (!input.recipeId && !input.name) return toolError("Give either a recipeId or a name for the meal.");
        const result = await addMealEntryAction(
          {},
          toFormData({
            weekStartDate: weekOf(input.date),
            date: input.date,
            mealType: input.mealType,
            recipeId: input.recipeId,
            freeformName: input.recipeId ? undefined : input.name,
            portions: input.portions,
            note: input.note,
          }),
        );
        return fromActionResult(result);
      }),
  );

  server.registerTool(
    "delete_meal_from_plan",
    {
      title: "Remove a planned meal",
      description: "Takes an entry (an id from get_meal_plan) off the meal plan.",
      inputSchema: { entryId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ entryId }) => runTool(async () => fromActionResult(await deleteMealEntryAction(entryId))),
  );

  server.registerTool(
    "update_planned_meal",
    {
      title: "Change a planned meal",
      description:
        "Changes a planned meal (entryId from get_meal_plan): swap in a recipe (recipeId from list_recipes) or a free-text dish (name), or change its portions or note. Only what's given changes. To give it another day or meal, use move_planned_meal.",
      inputSchema: {
        entryId: z.string(),
        recipeId: z.string().optional(),
        name: z.string().max(120).optional().describe("A free-text dish instead of a recipe."),
        portions: z.number().int().min(1).max(1000).optional(),
        note: z.string().optional().describe("An empty string clears it."),
      },
    },
    ({ entryId, recipeId, name, portions, note }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const entry = await prisma.mealPlanEntry.findFirst({
          where: { id: entryId, mealPlan: { householdId: household.id } },
          select: { recipeId: true, freeformName: true, freeformIngredients: true, portions: true },
        });
        if (!entry) return toolError(ENTRY_NOT_FOUND);
        // The edit dialog posts the whole meal, so what isn't changing is
        // sent as stored. Swapped to another recipe without portions, the
        // meal takes that recipe's servings (the action's default).
        // A free-text meal keeps its typed ingredient lines through a
        // rename: the action saves whatever `freeformIngredients` is posted,
        // so leaving it out would wipe them.
        const dish = recipeId
          ? { recipeId }
          : entry.recipeId && !name
            ? { recipeId: entry.recipeId }
            : {
                freeformName: name ?? entry.freeformName,
                freeformIngredients: entry.recipeId ? undefined : entry.freeformIngredients,
              };
        const newRecipe = "recipeId" in dish && dish.recipeId !== entry.recipeId;
        const result = await updateMealEntryAction(
          {},
          toFormData({ entryId, ...dish, portions: portions ?? (newRecipe ? undefined : entry.portions), note }),
        );
        return fromActionResult(result);
      }),
  );

  server.registerTool(
    "move_planned_meal",
    {
      title: "Move a planned meal",
      description:
        "Moves a planned meal (entryId from get_meal_plan) to another date and/or meal type, in any week. A cooked meal can't be moved.",
      inputSchema: { entryId: z.string(), date: dateKey, mealType: z.enum(MEAL_TYPES) },
    },
    (input) => runTool(async () => fromActionResult(await moveMealEntryAction({}, toFormData(input)))),
  );

  server.registerTool(
    "copy_meal_plan_week",
    {
      title: "Copy a week's meals",
      description:
        "Copies every meal of the week containing fromDate onto the same weekdays of the week containing toDate. Meal slots already planned there are kept, never overwritten. Returns how many were copied and their entry ids.",
      inputSchema: { fromDate: dateKey, toDate: dateKey },
    },
    ({ fromDate, toDate }) =>
      runTool(async () => fromActionResult(await copyWeekAction(weekOf(fromDate), weekOf(toDate)))),
  );

  server.registerTool(
    "fill_empty_days",
    {
      title: "Fill empty days with dinners",
      description:
        "Plans a dinner on each day of the week containing `date` (today when left out) that has nothing planned and isn't over. Without `picks` it uses the planner's own proposal (favourites first, the household's diet and weekday themes respected, no recipe twice in the week); with dryRun it only returns that proposal. Give `picks` to choose the recipes yourself; a pick on a day that is already over is refused.",
      inputSchema: {
        date: dateKey.optional(),
        dryRun: z.boolean().optional(),
        picks: z
          .array(z.object({ date: dateKey, recipeId: z.string().describe("An id from list_recipes.") }))
          .max(7)
          .optional(),
      },
    },
    ({ date, dryRun, picks }) =>
      runTool(async () => {
        const today = await todayKey();
        const weekStart = weekOf(date ?? today);
        // The dialog only ever offers days that aren't over (GAP-45), and
        // the action only checks a pick is in the week, so a past day is
        // refused here rather than planned.
        const past = (picks ?? []).filter((pick) => pick.date < today).map((pick) => pick.date);
        if (past.length > 0) {
          return toolError(`Only days from today (${today}) on can be filled; these are over: ${past.join(", ")}.`);
        }
        const chosen = picks ?? (await proposeEmptyDayDinners(weekStart));
        if (dryRun) return toolOk({ weekStart, proposal: chosen });
        if (chosen.length === 0) return toolOk({ copied: 0, entryIds: [] });
        return fromActionResult(await fillEmptyDaysAction(weekStart, chosen));
      }),
  );

  server.registerTool(
    "search_meal_plan",
    {
      title: "Search the meal plan",
      description:
        'Finds planned meals within a year either side of today whose dish, or an ingredient of its recipe, contains `query`; newest first, at most 20. Answers "when did we last have salmon?".',
      inputSchema: { query: z.string().min(2).max(100) },
      annotations: { readOnlyHint: true },
    },
    ({ query }) =>
      runTool(async () => {
        const results = await searchMealPlanAction(query);
        return toolOk(
          results.map(({ id, dateKey: day, mealType, name, matchedIngredient }) => ({
            entryId: id,
            date: day,
            mealType,
            dish: name,
            matchedIngredient,
          })),
        );
      }),
  );

  server.registerTool(
    "suggest_leftovers_day",
    {
      title: "When to eat the leftovers",
      description:
        "The first day after `afterDate` with no dinner planned: where leftovers (a prepared batch) could go, with assign_batch_portions.",
      inputSchema: { afterDate: dateKey },
      annotations: { readOnlyHint: true },
    },
    ({ afterDate }) =>
      runTool(async () => {
        const result = await suggestLeftoversDayAction(afterDate);
        if ("error" in result) return toolError(result.error);
        return toolOk(result);
      }),
  );

  // --- Week picks: meals chosen for a week, not yet given a day -------------

  server.registerTool(
    "list_meal_picks",
    {
      title: "List the week's picks",
      description:
        "The meals picked for the week containing `date` (today when left out) that haven't been given a day yet. pickIds are for place_meal_pick and remove_meal_pick.",
      inputSchema: { date: dateKey.optional() },
      annotations: { readOnlyHint: true },
    },
    ({ date }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const weekStart = weekOf(date ?? (await todayKey()));
        const picks = await prisma.mealPlanPick.findMany({
          where: { mealPlan: { householdId: household.id, weekStartDate: parseDateKey(weekStart) } },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            recipeId: true,
            recipe: { select: { name: true } },
            freeformName: true,
            portions: true,
            note: true,
            carriedFromWeek: true,
          },
        });
        return toolOk({
          weekStart,
          picks: picks.map((p) => ({
            pickId: p.id,
            recipeId: p.recipeId,
            dish: p.recipe?.name ?? p.freeformName,
            portions: p.portions,
            note: p.note,
            carriedFromWeek: dayKey(p.carriedFromWeek),
          })),
        });
      }),
  );

  server.registerTool(
    "add_meal_picks",
    {
      title: "Pick meals for a week",
      description:
        "Adds meals to the picks of a week (this one or a later one), to be given a day later with place_meal_pick. Each is a recipe (recipeId from list_recipes) or a free-text dish (name). Returns the pickIds.",
      inputSchema: {
        date: dateKey.optional().describe("Any day in the week; today when left out."),
        picks: z
          .array(
            z.object({
              recipeId: z.string().optional(),
              name: z.string().max(120).optional(),
              portions: z.number().int().min(1).max(1000).optional().describe("Defaults to 4."),
            }),
          )
          .min(1)
          .max(30),
      },
    },
    ({ date, picks }) =>
      runTool(async () => {
        const weekStart = weekOf(date ?? (await todayKey()));
        const result = await addPicksAction(
          weekStart,
          picks.map((p) => ({ recipeId: p.recipeId ?? null, freeformName: p.name ?? null, portions: p.portions ?? 4 })),
        );
        return fromActionResult(result);
      }),
  );

  server.registerTool(
    "place_meal_pick",
    {
      title: "Give a pick a day",
      description:
        "Puts a pick (pickId from list_meal_picks) on the plan on a date and meal type. Returns the new entryId.",
      inputSchema: {
        pickId: z.string(),
        date: dateKey,
        mealType: z.enum(MEAL_TYPES).optional().describe("Defaults to DINNER."),
      },
    },
    ({ pickId, date, mealType }) =>
      runTool(async () => fromActionResult(await placePickAction(pickId, date, mealType ?? "DINNER"))),
  );

  server.registerTool(
    "remove_meal_pick",
    {
      title: "Remove a pick",
      description: "Takes a meal (pickId from list_meal_picks) off the week's picks.",
      inputSchema: { pickId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ pickId }) => runTool(async () => fromActionResult(await removePickAction(pickId))),
  );

  server.registerTool(
    "return_meals_to_picks",
    {
      title: "Back to picks",
      description:
        "Takes planned meals (entryIds from get_meal_plan) off their days and back to their week's picks. Cooked meals, meals eaten from a prepared batch and meals in a week that's over stay where they are.",
      inputSchema: { entryIds: z.array(z.string()).min(1).max(30) },
    },
    ({ entryIds }) => runTool(async () => fromActionResult(await unplaceEntriesAction(entryIds))),
  );

  // --- Meal-plan templates ----------------------------------------------------

  server.registerTool(
    "list_meal_plan_templates",
    {
      title: "List meal-plan templates",
      description:
        "The household's saved week templates, each with its meals by weekday (0 = Monday). templateIds are for apply_meal_plan_template and delete_meal_plan_template.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const templates = await prisma.mealPlanTemplate.findMany({
          where: { householdId: household.id },
          orderBy: { name: "asc" },
          select: {
            id: true,
            name: true,
            entries: {
              orderBy: [{ dayOffset: "asc" }, { mealType: "asc" }],
              select: {
                dayOffset: true,
                mealType: true,
                recipeId: true,
                recipe: { select: { name: true } },
                freeformName: true,
                portions: true,
                note: true,
              },
            },
          },
        });
        return toolOk(
          templates.map((t) => ({
            templateId: t.id,
            name: t.name,
            meals: t.entries.map((e) => ({
              weekday: e.dayOffset,
              mealType: e.mealType,
              recipeId: e.recipeId,
              dish: e.recipe?.name ?? e.freeformName,
              portions: e.portions,
              note: e.note,
            })),
          })),
        );
      }),
  );

  server.registerTool(
    "save_week_as_meal_plan_template",
    {
      title: "Save a week as a template",
      description:
        "Saves the meals of the week containing `date` as a named template, to apply to another week later. The name must be new.",
      inputSchema: { date: dateKey, name: z.string().min(1).max(120) },
    },
    ({ date, name }) =>
      runTool(async () =>
        fromActionResult(await saveWeekAsTemplateAction({}, toFormData({ weekStartDate: weekOf(date), name }))),
      ),
  );

  server.registerTool(
    "apply_meal_plan_template",
    {
      title: "Apply a template to a week",
      description:
        "Plans a template's meals (templateId from list_meal_plan_templates) on the week containing `date`. Meal slots already planned are kept. Returns how many meals were added.",
      inputSchema: { templateId: z.string(), date: dateKey },
    },
    ({ templateId, date }) =>
      runTool(async () => fromActionResult(await applyMealPlanTemplateAction(templateId, weekOf(date)))),
  );

  server.registerTool(
    "delete_meal_plan_template",
    {
      title: "Delete a template",
      description:
        "Deletes a meal-plan template (templateId from list_meal_plan_templates). Meals already planned from it stay.",
      inputSchema: { templateId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ templateId }) =>
      runTool(async () => fromActionResult(await deleteMealPlanTemplateAction(templateId), { ok: true })),
  );

  registerRecipeTools(server);
  registerCookingTools(server);
}

/** The Monday (`YYYY-MM-DD`) of the week a date falls in. */
function weekOf(date: string): string {
  return toDateKey(getWeekStart(parseDateKey(date)));
}

/**
 * The dinners "Fill empty days" proposes for a week, made the way the
 * planner's dialog makes them (buildWeek's empty days, then proposeDinners):
 * one for each day from today on with nothing planned, from the recipes not
 * already on that week, in the household's diet and weekday themes.
 */
async function proposeEmptyDayDinners(weekStart: string): Promise<{ date: string; recipeId: string }[]> {
  const { household } = await requireHousehold();
  const today = await todayKey();
  const [recipes, entries] = await Promise.all([
    prisma.recipe.findMany({
      where: { householdId: household.id },
      select: { id: true, name: true, isFavorite: true, tags: true, mealTypes: true },
    }),
    prisma.mealPlanEntry.findMany({
      where: { mealPlan: { householdId: household.id, weekStartDate: parseDateKey(weekStart) } },
      select: { date: true, recipeId: true },
    }),
  ]);
  const busy = new Set(entries.map((e) => toDateKey(e.date)));
  const emptyDays = Array.from({ length: 7 }, (_, i) => toDateKey(addDays(parseDateKey(weekStart), i))).filter(
    (day) => !busy.has(day) && day >= today,
  );
  return proposeDinners({
    emptyDays,
    recipes: recipes.map((r) => ({ ...r, tags: parseRecipeTags(r.tags) })),
    plannedRecipeIds: new Set(entries.flatMap((e) => (e.recipeId ? [e.recipeId] : []))),
    requiredTags: parseRecipeTags(household.requiredTags),
    weekdayTags: parseWeekdayTags(household.weekdayTags),
  }).map(({ dateKey: day, recipeId }) => ({ date: day, recipeId }));
}
