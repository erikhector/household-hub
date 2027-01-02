import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { en } from "@/lib/i18n/dictionaries/en";
import { E2E_HOUSEHOLD, E2E_USER, STORAGE_STATE } from "./seed";
import { dismissCookieNotice, expectHydrated, expectRouterPatched, waitForSheetSettled } from "./ui";
import { format } from "@/lib/i18n/format";

// MCP-1: an AI assistant reaches Squirrel through /api/mcp with a token made
// on the Profile page. Made through the UI, used over HTTP the way an MCP
// client would (JSON-RPC POSTs with a bearer token), then revoked through
// the UI, after which the same token is refused.
const t = en.profile.agentTokens;

test.use({ storageState: STORAGE_STATE });

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

// A user may hold only 10 tokens, and every project reruns this spec as the
// same seed user, so a run that fails before revoking mustn't leave its
// token behind.
const made: string[] = [];
test.afterEach(async () => {
  if (made.length === 0) return;
  await withDb((db) =>
    db.query(`DELETE FROM "AgentToken" WHERE "userId" = $1 AND name = ANY($2)`, [E2E_USER.id, made.splice(0)]),
  );
});

let rpcId = 0;
async function rpc(request: APIRequestContext, token: string | null, method: string, params: object = {}) {
  return request.post("/api/mcp", {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
  expect(body.result.isError ?? false, body.result.content?.[0]?.text).toBe(false);
  return JSON.parse(body.result.content[0].text);
}

test("an assistant token made on the profile works over MCP until it's revoked", async ({ page }) => {
  const tokenName = unique("Assistant");
  made.push(tokenName);
  await page.goto("/dashboard/profile");
  await page.getByRole("main").getByText(t.title, { exact: true }).click();
  const nameField = page.getByLabel(t.nameLabel);
  await expectHydrated(nameField);
  await nameField.fill(tokenName);
  await page.getByRole("button", { name: t.create, exact: true }).click();

  const tokenField = page.getByRole("textbox", { name: t.tokenLabel });
  await expect(tokenField).toHaveValue(/^sqr_/, { timeout: 20_000 });
  const token = await tokenField.inputValue();
  await expect(page.getByRole("textbox", { name: t.urlLabel })).toHaveValue(/\/api\/mcp$/);
  await expect(page.getByRole("list", { name: t.listLabel }).getByText(tokenName)).toBeVisible();

  // Only the hash is stored.
  const stored = await withDb((db) =>
    db.query(`SELECT "tokenHash", "householdId" FROM "AgentToken" WHERE "userId" = $1 AND name = $2`, [
      E2E_USER.id,
      tokenName,
    ]),
  );
  expect(stored.rows).toHaveLength(1);
  expect(stored.rows[0].tokenHash).not.toContain(token);
  expect(stored.rows[0].householdId).toBe(E2E_HOUSEHOLD.id);

  const request = page.request;

  // The tool list is there, and the household tool answers for this household.
  const list = await rpc(request, token, "tools/list");
  expect(list.status()).toBe(200);
  const tools = (await list.json()).result.tools.map((tool: { name: string }) => tool.name);
  expect(tools).toEqual(expect.arrayContaining(["get_household", "add_shopping_list_items", "set_task_done"]));

  const household = await callTool(request, token, "get_household");
  expect(household.members.some((m: { isYou: boolean }) => m.isYou)).toBe(true);

  // A write goes through the app's own action and shows up in the app.
  const itemName = unique("Oatmilk");
  const added = await callTool(request, token, "add_shopping_list_items", { items: [{ name: itemName, quantity: 2 }] });
  const shopping = await callTool(request, token, "get_shopping_list", { listId: added.listId });
  expect(shopping.items.map((i: { name: string }) => i.name)).toContain(itemName);
  await page.goto(`/dashboard/shopping-list/${added.listId}`);
  await expect(page.getByRole("main").getByText(itemName).filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });

  // A refusal comes back as a tool error, not a crash.
  const refused = await rpc(request, token, "tools/call", { name: "set_task_done", arguments: { taskId: "no-such-task", done: true } });
  expect((await refused.json()).result.isError).toBe(true);

  // The browser session alone isn't enough: no bearer token, no access.
  expect((await rpc(request, null, "tools/list")).status()).toBe(401);

  // Revoking it in the UI ends it at once.
  await page.goto("/dashboard/profile");
  await page.getByRole("main").getByText(t.title, { exact: true }).click();
  const revoke = page.getByRole("button", { name: format(t.revokeLabel, { name: tokenName }) });
  await expectHydrated(revoke);
  await expectRouterPatched(page);
  await revoke.click();
  const confirm = page.getByRole("dialog");
  await waitForSheetSettled(confirm);
  await confirm.getByRole("button", { name: t.revokeConfirm.confirm }).click();
  await expect(page.getByText(t.revokedToast)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("list", { name: t.listLabel }).getByText(tokenName)).toHaveCount(0);
  expect((await rpc(request, token, "tools/list")).status()).toBe(401);
});

test("the tools cover pantry, tasks, meals and the budget", async ({ page }) => {
  // Made straight in the database: the UI path is covered above.
  const tokenName = unique("Assistant");
  made.push(tokenName);
  const token = `sqr_${randomBytes(32).toString("base64url")}`;
  const categoryId = uniqueId("mcp-cat");
  await withDb(async (db) => {
    await db.query(
      `INSERT INTO "AgentToken" (id, "userId", "householdId", name, "tokenHash", prefix) VALUES ($1, $2, $3, $4, $5, $6)`,
      [uniqueId("mcp-token"), E2E_USER.id, E2E_HOUSEHOLD.id, tokenName, createHash("sha256").update(token).digest("hex"), token.slice(0, 8)],
    );
    await db.query(
      `INSERT INTO "BudgetCategory" (id, "householdId", name, type) VALUES ($1, $2, $3, 'EXPENSE')`,
      [categoryId, E2E_HOUSEHOLD.id, unique("Groceries")],
    );
  });
  const request = page.request;

  try {
    // Pantry: add, find, take some.
    const itemName = unique("Lentils");
    await callTool(request, token, "add_inventory_item", { name: itemName, quantity: 3, unit: "pcs" });
    const pantry = await callTool(request, token, "list_inventory", { search: itemName });
    expect(pantry.items).toHaveLength(1);
    const adjusted = await callTool(request, token, "adjust_inventory_quantity", { itemId: pantry.items[0].id, delta: -1 });
    expect(adjusted.item.quantity).toBe(2);
    expect((await callTool(request, token, "list_inventory", { search: itemName, lowStockOnly: true })).items).toHaveLength(0);
    await callTool(request, token, "mark_inventory_item_empty", { itemId: pantry.items[0].id });
    const low = await callTool(request, token, "list_inventory", { search: itemName, lowStockOnly: true });
    expect(low.items.map((i: { id: string; quantity: number }) => [i.id, i.quantity])).toEqual([[pantry.items[0].id, 0]]);

    // Tasks: create, complete (twice is harmless), reopen.
    const title = unique("Water the plants");
    const created = await callTool(request, token, "create_task", { title });
    expect(created.id).toBeTruthy();
    await callTool(request, token, "set_task_done", { taskId: created.id, done: true });
    await callTool(request, token, "set_task_done", { taskId: created.id, done: true });
    let tasks = await callTool(request, token, "list_tasks", { includeDone: true });
    expect(tasks.find((task: { id: string }) => task.id === created.id).open).toBe(false);
    await callTool(request, token, "set_task_done", { taskId: created.id, done: false });
    tasks = await callTool(request, token, "list_tasks");
    expect(tasks.find((task: { id: string }) => task.id === created.id).open).toBe(true);

    // A skipped chore reads as skipped, not done, and can still be done
    // (MAINT-143), also once it has been moved to a day still ahead.
    const chore = await callTool(request, token, "create_task", { title: unique("Sweep the hall"), repeatsEveryDays: 7 });
    const readChore = async () =>
      (await callTool(request, token, "list_tasks")).find((task: { id: string }) => task.id === chore.id);
    await callTool(request, token, "skip_task", { taskId: chore.id });
    expect(await readChore()).toMatchObject({ open: false, skippedUntil: expect.any(String), lastDoneAt: null });
    // Three days on is a later weekday in every time zone.
    const weekday = new Date(Date.now() + 3 * 86_400_000).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
    await callTool(request, token, "update_task", { taskId: chore.id, weekday: weekday.toLowerCase() });
    expect(await readChore()).toMatchObject({ open: false, upcoming: false, skippedUntil: expect.any(String) });
    await callTool(request, token, "set_task_done", { taskId: chore.id, done: true });
    expect(await readChore()).toMatchObject({ open: false, skippedUntil: null, lastDoneAt: expect.any(String) });
    await callTool(request, token, "delete_task", { taskId: chore.id });
    expect(await readChore()).toBeUndefined();

    // Meals: a free-text dish far in the future, so no other spec's week is touched.
    const dish = unique("Soup");
    await callTool(request, token, "add_meal_to_plan", { date: "2031-03-12", mealType: "DINNER", name: dish });
    const plan = await callTool(request, token, "get_meal_plan", { date: "2031-03-12" });
    expect(plan.weekStart).toBe("2031-03-10");
    const entry = plan.entries.find((e: { dish: string }) => e.dish === dish);
    expect(entry.date).toBe("2031-03-12");
    await callTool(request, token, "delete_meal_from_plan", { entryId: entry.id });

    // Budget: log an expense in the seeded category and read it back.
    const categories = await callTool(request, token, "list_budget_categories");
    expect(categories.categories.map((c: { id: string }) => c.id)).toContain(categoryId);
    const description = unique("Groceries run");
    const logged = await callTool(request, token, "add_transaction", { categoryId, amount: 123.45, date: "2026-12-01", description });
    const listed = await callTool(request, token, "list_transactions", { from: "2026-12-01", to: "2026-12-01", categoryId });
    expect(listed.transactions.map((tx: { id: string; amount: number }) => [tx.id, tx.amount])).toContainEqual([logged.id, 123.45]);

    // A validation error from the app's own action comes back as a tool error.
    const refused = await rpc(request, token, "tools/call", {
      name: "add_transaction",
      arguments: { categoryId: "not-a-category", amount: 5 },
    });
    expect((await refused.json()).result).toMatchObject({ isError: true });
  } finally {
    await withDb(async (db) => {
      await db.query(`DELETE FROM "Transaction" WHERE "categoryId" = $1 AND "householdId" = $2`, [categoryId, E2E_HOUSEHOLD.id]);
      await db.query(`DELETE FROM "BudgetCategory" WHERE id = $1 AND "householdId" = $2`, [categoryId, E2E_HOUSEHOLD.id]);
    });
  }
});
