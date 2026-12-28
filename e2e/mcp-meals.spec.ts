import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { farDay } from "./far-weeks";
import { E2E_HOUSEHOLD, E2E_USER, STORAGE_STATE } from "./seed";
import { dismissCookieNotice } from "./ui";

// MCP-5: the meal-planning tools over HTTP, the way an MCP client calls them
// (JSON-RPC POSTs with a bearer token): a recipe made, edited and starred,
// a meal planned and cooked (its ingredient taken out of the pantry), a week
// copied and turned into a template, picks, a prep batch planned and
// discarded. The token is made straight in the database; e2e/mcp.spec.ts
// covers making one in the UI. Everything happens in this spec's own band of
// far-off weeks (far-weeks.ts), so no other spec's plan is touched.

test.use({ storageState: STORAGE_STATE });

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

let rpcId = 0;
async function rpc(request: APIRequestContext, token: string, method: string, params: object = {}) {
  return request.post("/api/mcp", {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    data: { jsonrpc: "2.0", id: ++rpcId, method, params },
  });
}

/** The parsed JSON a tool answered with (tools return JSON as text). */
async function callTool(request: APIRequestContext, token: string, name: string, args: object = {}) {
  const response = await rpc(request, token, "tools/call", { name, arguments: args });
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.result.isError ?? false, `${name}: ${body.result.content?.[0]?.text}`).toBe(false);
  return JSON.parse(body.result.content[0].text);
}

const key = (date: Date) => date.toISOString().slice(0, 10);
const plusDays = (date: Date, days: number) => new Date(date.getTime() + days * 24 * 60 * 60 * 1000);

type Entry = { id: string; date: string; mealType: string; dish: string; portions: number; note: string | null; cooked: boolean; preparedBatchId: string | null };

test("an assistant can plan, cook and prep meals over MCP", async ({ page }) => {
  test.setTimeout(120_000);
  const tokenName = unique("Assistant");
  const token = `sqr_${randomBytes(32).toString("base64url")}`;
  const monday = farDay("mcp-meals", 0);
  const weeks = [0, 7, 14, 21].map((days) => plusDays(monday, days));
  const templateName = unique("Busy week");
  const recipeIds: string[] = [];
  const itemName = unique("Chickpeas");
  await withDb((db) =>
    db.query(
      `INSERT INTO "AgentToken" (id, "userId", "householdId", name, "tokenHash", prefix) VALUES ($1, $2, $3, $4, $5, $6)`,
      [uniqueId("mcp-token"), E2E_USER.id, E2E_HOUSEHOLD.id, tokenName, createHash("sha256").update(token).digest("hex"), token.slice(0, 8)],
    ),
  );
  const request = page.request;
  const plan = async (date: Date) => (await callTool(request, token, "get_meal_plan", { date: key(date) })).entries as Entry[];

  try {
    // A recipe whose one ingredient is a pantry item.
    await callTool(request, token, "add_inventory_item", { name: itemName, quantity: 10, unit: "pcs" });
    const item = (await callTool(request, token, "list_inventory", { search: itemName })).items[0];
    const recipeName = unique("Chana masala");
    const created = await callTool(request, token, "create_recipe", {
      name: recipeName,
      servings: 2,
      tags: ["vegan"],
      ingredients: [{ name: itemName, quantity: 2, unit: "pcs", itemId: item.id }],
    });
    recipeIds.push(created.recipeId);

    // Edit only the name: the ingredient keeps its link.
    const renamed = unique("Chana masala deluxe");
    await callTool(request, token, "update_recipe", { recipeId: created.recipeId, name: renamed });
    const recipe = await callTool(request, token, "get_recipe", { recipeId: created.recipeId });
    expect(recipe).toMatchObject({ name: renamed, servings: 2, tags: ["vegan"] });
    expect(recipe.ingredients).toEqual([expect.objectContaining({ name: itemName, quantity: 2, itemId: item.id })]);

    // Star it (twice is harmless), and copy it.
    await callTool(request, token, "set_recipe_favorite", { recipeId: created.recipeId, favorite: true });
    await callTool(request, token, "set_recipe_favorite", { recipeId: created.recipeId, favorite: true });
    const favorites = await callTool(request, token, "list_recipes", { search: renamed, favoritesOnly: true });
    expect(favorites.recipes.map((r: { id: string }) => r.id)).toContain(created.recipeId);
    const copy = await callTool(request, token, "duplicate_recipe", { recipeId: created.recipeId });
    recipeIds.push(copy.recipeId);
    await callTool(request, token, "delete_recipe", { recipeId: copy.recipeId });
    expect(await callTool(request, token, "list_recipes", { search: renamed })).toMatchObject({ total: 1, truncated: false });

    // Found by its ingredient, which isn't in its name, and as vegetarian
    // though it's only tagged vegan (GAP-109).
    const byIngredient = { search: itemName, tag: "vegetarian", sort: "lastCooked" };
    expect(await callTool(request, token, "list_recipes", byIngredient)).toMatchObject({
      recipes: [{ id: created.recipeId, name: renamed, timesCooked: 0, lastCookedAt: null }],
      total: 1,
    });

    // Plan it, then cook it: 2 of the 10 come out of the pantry.
    await callTool(request, token, "add_meal_to_plan", { date: key(weeks[0]), mealType: "DINNER", recipeId: created.recipeId });
    const [planned] = await plan(weeks[0]);
    expect(planned).toMatchObject({ dish: renamed, portions: 2, cooked: false });
    const preview = await callTool(request, token, "preview_cook", { entryId: planned.id });
    expect(preview.items).toEqual([expect.objectContaining({ itemId: item.id, suggestedQuantity: 2 })]);
    const cooked = await callTool(request, token, "cook_meal", { entryId: planned.id });
    expect(cooked.deducted).toEqual([{ itemId: item.id, quantity: 2 }]);
    expect((await callTool(request, token, "list_inventory", { search: itemName })).items[0].quantity).toBe(8);
    expect((await plan(weeks[0]))[0].cooked).toBe(true);
    expect((await callTool(request, token, "list_recipes", byIngredient)).recipes).toEqual([
      expect.objectContaining({ timesCooked: 1, lastCookedAt: expect.any(String) }),
    ]);
    // A retry (say, after a lost response) takes nothing more off.
    expect((await callTool(request, token, "cook_meal", { entryId: planned.id })).deducted).toEqual([]);
    expect((await callTool(request, token, "list_inventory", { search: itemName })).items[0].quantity).toBe(8);

    // The planner shows what the assistant planned.
    await page.goto(`/dashboard/meal-planning?week=${key(weeks[0])}`);
    await expect(page.getByRole("main").getByText(renamed).filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });

    // Copy the week, then change and move the copy.
    expect(await callTool(request, token, "copy_meal_plan_week", { fromDate: key(weeks[0]), toDate: key(weeks[1]) })).toMatchObject({ copied: 1 });
    const [copied] = await plan(weeks[1]);
    expect(copied).toMatchObject({ date: key(weeks[1]), dish: renamed, cooked: false });
    await callTool(request, token, "update_planned_meal", { entryId: copied.id, portions: 5, note: "Extra spicy" });
    await callTool(request, token, "move_planned_meal", { entryId: copied.id, date: key(plusDays(weeks[1], 1)), mealType: "LUNCH" });
    expect((await plan(weeks[1]))[0]).toMatchObject({
      date: key(plusDays(weeks[1], 1)),
      mealType: "LUNCH",
      dish: renamed,
      portions: 5,
      note: "Extra spicy",
    });

    // Fill empty days only proposes the days that are still empty.
    const fill = await callTool(request, token, "fill_empty_days", { date: key(weeks[1]), dryRun: true });
    const proposed = fill.proposal.map((p: { date: string }) => p.date);
    expect(proposed).not.toContain(key(plusDays(weeks[1], 1)));
    for (const day of proposed) expect(day >= key(weeks[1]) && day <= key(plusDays(weeks[1], 6))).toBe(true);

    // Save the first week as a template and apply it to another week.
    await callTool(request, token, "save_week_as_meal_plan_template", { date: key(weeks[0]), name: templateName });
    const templates = await callTool(request, token, "list_meal_plan_templates");
    const template = templates.find((t: { name: string }) => t.name === templateName);
    expect(template.meals).toEqual([expect.objectContaining({ weekday: 0, mealType: "DINNER", dish: renamed, note: null })]);
    expect(await callTool(request, token, "apply_meal_plan_template", { templateId: template.templateId, date: key(weeks[2]) })).toMatchObject({ copied: 1 });
    expect((await plan(weeks[2])).map((e) => e.dish)).toEqual([renamed]);
    await callTool(request, token, "delete_meal_plan_template", { templateId: template.templateId });
    expect((await callTool(request, token, "list_meal_plan_templates")).map((t: { name: string }) => t.name)).not.toContain(templateName);

    // Picks: pick a dish for the week, give it a day, send it back, remove it.
    const dish = unique("Taco night");
    const picked = await callTool(request, token, "add_meal_picks", { date: key(weeks[3]), picks: [{ name: dish, portions: 3 }] });
    const picks = await callTool(request, token, "list_meal_picks", { date: key(weeks[3]) });
    expect(picks.picks).toEqual([expect.objectContaining({ pickId: picked.pickIds[0], dish, portions: 3 })]);
    const placed = await callTool(request, token, "place_meal_pick", { pickId: picked.pickIds[0], date: key(plusDays(weeks[3], 2)) });
    expect((await plan(weeks[3])).map((e) => [e.id, e.dish, e.mealType])).toEqual([[placed.entryId, dish, "DINNER"]]);
    // Sent back with a note on it, the pick keeps the note (GAP-99).
    await callTool(request, token, "update_planned_meal", { entryId: placed.entryId, note: "Extra lime" });
    const back = await callTool(request, token, "return_meals_to_picks", { entryIds: [placed.entryId] });
    expect(await plan(weeks[3])).toEqual([]);
    expect((await callTool(request, token, "list_meal_picks", { date: key(weeks[3]) })).picks).toEqual([
      expect.objectContaining({ pickId: back.pickIds[0], dish, note: "Extra lime" }),
    ]);
    await callTool(request, token, "remove_meal_pick", { pickId: back.pickIds[0] });
    expect((await callTool(request, token, "list_meal_picks", { date: key(weeks[3]) })).picks).toEqual([]);

    // Meal prep: a batch of 4 (nothing taken from the pantry), one portion planned, then discarded.
    const prep = await callTool(request, token, "record_prep", {
      dishes: [{ recipeId: created.recipeId, portions: 4 }],
      deductions: [],
    });
    const [batchId] = prep.batchIds;
    // The same prep again straight away is a retry: the batch it made comes back.
    const retried = await callTool(request, token, "record_prep", {
      dishes: [{ recipeId: created.recipeId, portions: 4 }],
      deductions: [],
    });
    expect(retried).toMatchObject({ duplicate: true, batchIds: [batchId] });
    await callTool(request, token, "assign_batch_portions", {
      batchId,
      slots: [{ date: key(plusDays(weeks[3], 1)), mealType: "DINNER", portions: 1 }],
    });
    const batch = (await callTool(request, token, "list_prepared_batches")).find((b: { batchId: string }) => b.batchId === batchId);
    expect(batch).toMatchObject({ totalPortions: 4, remainingPortions: 3, plannedMeals: 1 });
    expect((await plan(weeks[3]))[0].preparedBatchId).toBe(batchId);
    await callTool(request, token, "discard_prepared_batch", { batchId });
    expect((await callTool(request, token, "list_prepared_batches")).map((b: { batchId: string }) => b.batchId)).not.toContain(batchId);
    expect((await plan(weeks[3]))[0].preparedBatchId).toBeNull();
    expect((await callTool(request, token, "list_inventory", { search: itemName })).items[0].quantity).toBe(8);

    // "I cooked this", retried: the first call's meal comes back, no second one.
    const cookDay = key(plusDays(weeks[0], 2));
    const cookedNow = await callTool(request, token, "cook_recipe", { recipeId: created.recipeId, date: cookDay, deductions: [] });
    const cookedAgain = await callTool(request, token, "cook_recipe", { recipeId: created.recipeId, date: cookDay, deductions: [] });
    expect(cookedAgain).toMatchObject({ duplicate: true, entryId: cookedNow.entryId });
    expect((await plan(weeks[0])).filter((e) => e.date === cookDay)).toHaveLength(1);

    // An action's refusal comes back as a tool error: a cooked meal can't move.
    const refused = await rpc(request, token, "tools/call", {
      name: "move_planned_meal",
      arguments: { entryId: planned.id, date: key(plusDays(weeks[0], 1)), mealType: "DINNER" },
    });
    expect((await refused.json()).result.isError).toBe(true);
  } finally {
    await withDb(async (db) => {
      await db.query(`DELETE FROM "MealPlan" WHERE "householdId" = $1 AND "weekStartDate" = ANY($2::timestamp[])`, [
        E2E_HOUSEHOLD.id,
        weeks.map(key),
      ]);
      await db.query(`DELETE FROM "MealPlanTemplate" WHERE "householdId" = $1 AND name = $2`, [E2E_HOUSEHOLD.id, templateName]);
      await db.query(`DELETE FROM "Recipe" WHERE "householdId" = $1 AND id = ANY($2)`, [E2E_HOUSEHOLD.id, recipeIds]);
      await db.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND name = $2`, [E2E_HOUSEHOLD.id, itemName]);
      await db.query(`DELETE FROM "AgentToken" WHERE "userId" = $1 AND name = $2`, [E2E_USER.id, tokenName]);
    });
  }
});
