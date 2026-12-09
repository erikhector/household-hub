import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { dayKey, todayKey } from "@/lib/mcp/context";
import { fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import { addDays, getWeekStart, parseDateKey, toDateKey } from "@/app/dashboard/meal-planning/date-utils";
import { MEAL_TYPES } from "@/app/dashboard/meal-planning/meal-types";
import { addMealEntryAction, deleteMealEntryAction } from "@/app/dashboard/meal-planning/planner-actions";

// MCP-1: meal planning and recipe tools. Weeks start on Monday, as in the
// planner; dates are `YYYY-MM-DD`.

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export function registerMealTools(server: McpServer) {
  server.registerTool(
    "get_meal_plan",
    {
      title: "Get the meal plan",
      description:
        "The planned meals for the week containing `date` (today when left out): each entry's date, meal type, the recipe or free-text dish, portions and note.",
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
        const weekStart = toDateKey(getWeekStart(parseDateKey(input.date)));
        const result = await addMealEntryAction(
          {},
          toFormData({
            weekStartDate: weekStart,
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
    "list_recipes",
    {
      title: "List recipes",
      description: "The household's recipes, optionally filtered by a name search: id, name, servings, tags, favourite.",
      inputSchema: { search: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ search }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const recipes = await prisma.recipe.findMany({
          where: {
            householdId: household.id,
            ...(search ? { name: { contains: search, mode: "insensitive" } } : {}),
          },
          orderBy: { name: "asc" },
          take: 200,
          select: { id: true, name: true, servings: true, tags: true, mealTypes: true, isFavorite: true },
        });
        return toolOk(recipes);
      }),
  );

  server.registerTool(
    "get_recipe",
    {
      title: "Get a recipe",
      description: "A recipe's ingredients, instructions, servings and notes.",
      inputSchema: { recipeId: z.string() },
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
            ingredients: { select: { name: true, quantity: true, unit: true, note: true } },
          },
        });
        if (!recipe) return toolError("No such recipe.");
        return toolOk(recipe);
      }),
  );
}
