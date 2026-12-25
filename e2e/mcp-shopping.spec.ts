import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_USER, STORAGE_STATE } from "./seed";
import { dismissCookieNotice, expectHydrated } from "./ui";
import { en } from "@/lib/i18n/dictionaries/en";

// MCP-3: the shopping-list tools beyond MCP-1's basics, called over HTTP the
// way an MCP client would (see e2e/mcp.spec.ts for the token made through
// the UI). One trip end to end: lists, moves, pantry links and categories,
// prices, put-away, templates, sharing, completing and reopening.

test.use({ storageState: STORAGE_STATE });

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
  expect(body.result.isError ?? false, body.result.content?.[0]?.text).toBe(false);
  return JSON.parse(body.result.content[0].text);
}

async function toolError(request: APIRequestContext, token: string, name: string, args: object = {}) {
  const body = await (await rpc(request, token, "tools/call", { name, arguments: args })).json();
  expect(body.result.isError).toBe(true);
  return body.result.content[0].text as string;
}

/** A token for the seeded user, as the Profile page would make one. */
async function createToken(name: string) {
  const token = `sqr_${randomBytes(32).toString("base64url")}`;
  await withDb((db) =>
    db.query(
      `INSERT INTO "AgentToken" (id, "userId", "householdId", name, "tokenHash", prefix) VALUES ($1, $2, $3, $4, $5, $6)`,
      [uniqueId("mcp-token"), E2E_USER.id, E2E_HOUSEHOLD.id, name, createHash("sha256").update(token).digest("hex"), token.slice(0, 8)],
    ),
  );
  return token;
}

type Row = { id: string; name: string; purchased: boolean; awaitingPutAway: boolean; category: string | null; estimatedPrice: number | null; inventoryItemId: string | null };

test("an assistant can run a whole shopping trip over MCP", async ({ page }) => {
  const tokenName = unique("Assistant");
  const token = await createToken(tokenName);
  // Completing with an amount logs into the household's shopping expense
  // category, which would otherwise create "Groceries" in the worker's
  // shared household. Point it at a category of this test's own instead, and
  // put the setting back afterwards.
  const categoryId = uniqueId("mcp-shop-cat");
  const otherTransactionId = uniqueId("mcp-shop-tx");
  const previousCategory = await withDb(async (db) => {
    const { rows } = await db.query(`SELECT "shoppingExpenseCategoryId" FROM "Household" WHERE id = $1`, [E2E_HOUSEHOLD.id]);
    await db.query(`INSERT INTO "BudgetCategory" (id, "householdId", name, type) VALUES ($1, $2, $3, 'EXPENSE')`, [
      categoryId,
      E2E_HOUSEHOLD.id,
      unique("Food"),
    ]);
    await db.query(`UPDATE "Household" SET "shoppingExpenseCategoryId" = $1 WHERE id = $2`, [categoryId, E2E_HOUSEHOLD.id]);
    return rows[0].shoppingExpenseCategoryId as string | null;
  });
  const request = page.request;
  const listIds: string[] = [];
  const templateNames: string[] = [];
  const pantryName = unique("Chickpeas");

  try {
    const tools = (await (await rpc(request, token, "tools/list")).json()).result.tools as {
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }[];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get("list_shopping_list_templates")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("delete_shopping_list")?.annotations?.destructiveHint).toBe(true);

    // Two lists; the first renamed.
    const first = await callTool(request, token, "create_shopping_list", { name: unique("Trip") });
    const second = await callTool(request, token, "create_shopping_list", { name: unique("Other") });
    listIds.push(first.id, second.id);
    const tripName = unique("Saturday");
    await callTool(request, token, "rename_shopping_list", { listId: first.id, name: tripName });

    const moverName = unique("Napkins");
    await callTool(request, token, "add_shopping_list_items", {
      listId: first.id,
      items: [{ name: pantryName, quantity: 2 }, { name: moverName }],
    });
    let list = await callTool(request, token, "get_shopping_list", { listId: first.id });
    expect(list.name).toBe(tripName);
    const row = (name: string) => (list.items as Row[]).find((item) => item.name.toLowerCase() === name.toLowerCase())!;
    const chickpeas = row(pantryName);
    const napkins = row(moverName);

    // Move one row to the other list.
    const moved = await callTool(request, token, "move_shopping_list_item", { itemId: napkins.id, targetListId: second.id });
    expect(moved).toMatchObject({ fromListId: first.id, merged: null });
    const other = await callTool(request, token, "get_shopping_list", { listId: second.id });
    expect(other.items.map((item: Row) => item.id)).toEqual([napkins.id]);

    // Pantry link, category and price on the other row. Smart add already
    // linked it to a new pantry item, so making another is refused.
    const pantryItemId = chickpeas.inventoryItemId!;
    expect(pantryItemId).toBeTruthy();
    expect(await toolError(request, token, "create_pantry_item_from_shopping_item", { itemId: chickpeas.id })).toMatch(/already linked/);
    await callTool(request, token, "unlink_shopping_item_from_pantry", { itemId: chickpeas.id });
    list = await callTool(request, token, "get_shopping_list", { listId: first.id });
    expect(row(pantryName).inventoryItemId).toBeNull();
    await callTool(request, token, "link_shopping_item_to_pantry", { itemId: chickpeas.id, inventoryItemId: pantryItemId });
    const category = unique("Dry goods");
    await callTool(request, token, "set_shopping_item_category", { itemId: chickpeas.id, category });
    await callTool(request, token, "set_shopping_item_price", { itemId: chickpeas.id, price: 24.5 });
    list = await callTool(request, token, "get_shopping_list", { listId: first.id });
    expect(row(pantryName)).toMatchObject({ category, estimatedPrice: 24.5, purchased: false });
    expect(row(pantryName).inventoryItemId).toBe(pantryItemId);

    // Save as a template while there's something on it, then start a list from it.
    const templateName = unique("Staples");
    templateNames.push(templateName);
    const template = await callTool(request, token, "save_shopping_list_as_template", { listId: first.id, name: templateName });
    expect(await toolError(request, token, "save_shopping_list_as_template", { listId: first.id, name: templateName })).toContain(templateName);
    const templates = await callTool(request, token, "list_shopping_list_templates");
    expect(templates.find((t: { id: string }) => t.id === template.id).items).toHaveLength(1);
    const fromTemplate = await callTool(request, token, "create_shopping_list", { templateId: template.id });
    listIds.push(fromTemplate.id);
    expect(fromTemplate).toMatchObject({ name: templateName, items: 1 });

    // Buy it and put it away (a household that counts on tick has nothing waiting).
    await callTool(request, token, "set_shopping_item_purchased", { itemId: chickpeas.id, purchased: true });
    list = await callTool(request, token, "get_shopping_list", { listId: first.id });
    if (row(pantryName).awaitingPutAway) {
      const putAway = await callTool(request, token, "put_away_shopping_items", { listId: first.id });
      expect(putAway.putAway).toBe(1);
      list = await callTool(request, token, "get_shopping_list", { listId: first.id });
    }
    expect(row(pantryName)).toMatchObject({ purchased: true, awaitingPutAway: false });
    const pantry = await callTool(request, token, "list_inventory", { search: pantryName });
    expect(pantry.items.map((item: { quantity: number }) => item.quantity)).toEqual([2]);

    // A share link works without signing in, until it's turned off.
    const shared = await callTool(request, token, "share_shopping_list", { listId: first.id });
    expect(shared.url).toMatch(/\/share\/shopping-list\//);
    const sharePath = new URL(shared.url).pathname;
    await page.goto(sharePath);
    await expect(page.getByRole("heading", { name: tripName })).toBeVisible();
    expect((await callTool(request, token, "stop_sharing_shopping_list", { listId: first.id })).revoked).toBe(1);
    expect((await callTool(request, token, "get_shopping_list", { listId: first.id })).hasShareLink).toBe(false);
    await page.goto(sharePath);
    await expect(page.getByRole("heading", { name: en.sharedShoppingList.notFoundTitle })).toBeVisible();

    // Finish without logging an expense, again is harmless, then reopen.
    const done = await callTool(request, token, "complete_shopping_list", { listId: first.id, amount: null });
    expect(done.transactionId).toBeNull();
    expect(await callTool(request, token, "complete_shopping_list", { listId: first.id })).toEqual({ ok: true, alreadyCompleted: true });
    let lists = await callTool(request, token, "list_shopping_lists", { includeDone: true });
    expect(lists.find((l: { id: string }) => l.id === first.id).status).toBe("COMPLETED");
    // An expense id that isn't this completion's is refused, and the list stays done.
    expect(await toolError(request, token, "reopen_shopping_list", { listId: first.id, transactionId: "not-this-trip" })).toMatch(
      /isn't the shopping expense/,
    );
    expect(await toolError(request, token, "add_low_stock_to_shopping_list", { listId: first.id })).toMatch(/isn't active/);
    await callTool(request, token, "reopen_shopping_list", { listId: first.id });

    // The real round trip: finish with an amount, then undo it. Another
    // expense in the same category, logged a moment ago, must survive a
    // reopen that names it.
    const finished = await callTool(request, token, "complete_shopping_list", { listId: first.id, amount: 42.5 });
    expect(finished.transactionId).toBeTruthy();
    await withDb((db) =>
      db.query(
        `INSERT INTO "Transaction" (id, "householdId", "categoryId", amount, type, description) VALUES ($1, $2, $3, 9, 'EXPENSE', 'Snacks')`,
        [otherTransactionId, E2E_HOUSEHOLD.id, categoryId],
      ),
    );
    for (const wrongId of [otherTransactionId, uniqueId("mcp-no-such-tx")]) {
      expect(await toolError(request, token, "reopen_shopping_list", { listId: first.id, transactionId: wrongId })).toMatch(
        /isn't the shopping expense/,
      );
    }
    const expenses = () =>
      withDb((db) =>
        db.query(`SELECT id, amount FROM "Transaction" WHERE "householdId" = $1 AND "categoryId" = $2 ORDER BY amount`, [
          E2E_HOUSEHOLD.id,
          categoryId,
        ]),
      );
    expect((await expenses()).rows.map((row) => [row.id, row.amount])).toEqual([
      [otherTransactionId, 9],
      [finished.transactionId, 42.5],
    ]);
    await callTool(request, token, "reopen_shopping_list", { listId: first.id, transactionId: finished.transactionId });
    expect((await expenses()).rows.map((row) => row.id)).toEqual([otherTransactionId]);
    lists = await callTool(request, token, "list_shopping_lists");
    expect(lists.find((l: { id: string }) => l.id === first.id).status).toBe("ACTIVE");

    // Archive and back.
    await callTool(request, token, "set_shopping_list_archived", { listId: first.id, archived: true });
    lists = await callTool(request, token, "list_shopping_lists");
    expect(lists.map((l: { id: string }) => l.id)).not.toContain(first.id);
    await callTool(request, token, "set_shopping_list_archived", { listId: first.id, archived: false });
    lists = await callTool(request, token, "list_shopping_lists");
    expect(lists.find((l: { id: string }) => l.id === first.id).status).toBe("ACTIVE");

    // The app shows the list the assistant renamed.
    await page.goto(`/dashboard/shopping-list/${first.id}`);
    await expect(page.getByRole("main").getByText(tripName).filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });

    // Deleting: the template, then a list, which is gone afterwards.
    await callTool(request, token, "delete_shopping_list_template", { templateId: template.id });
    expect((await callTool(request, token, "list_shopping_list_templates")).map((t: { id: string }) => t.id)).not.toContain(template.id);
    expect(await callTool(request, token, "delete_shopping_list", { listId: second.id })).toMatchObject({ ok: true });
    await toolError(request, token, "get_shopping_list", { listId: second.id });
    await toolError(request, token, "delete_shopping_list", { listId: second.id });
  } finally {
    await withDb(async (db) => {
      await db.query(`DELETE FROM "ShoppingList" WHERE id = ANY($1) AND "householdId" = $2`, [listIds, E2E_HOUSEHOLD.id]);
      await db.query(`DELETE FROM "ShoppingListTemplate" WHERE name = ANY($1) AND "householdId" = $2`, [templateNames, E2E_HOUSEHOLD.id]);
      await db.query(`DELETE FROM "InventoryItem" WHERE name ILIKE $1 AND "householdId" = $2`, [pantryName, E2E_HOUSEHOLD.id]);
      await db.query(`DELETE FROM "AgentToken" WHERE "userId" = $1 AND name = $2`, [E2E_USER.id, tokenName]);
      await db.query(`UPDATE "Household" SET "shoppingExpenseCategoryId" = $1 WHERE id = $2`, [previousCategory, E2E_HOUSEHOLD.id]);
      await db.query(`DELETE FROM "Transaction" WHERE "categoryId" = $1 AND "householdId" = $2`, [categoryId, E2E_HOUSEHOLD.id]);
      await db.query(`DELETE FROM "BudgetCategory" WHERE id = $1 AND "householdId" = $2`, [categoryId, E2E_HOUSEHOLD.id]);
    });
  }
});

// GAP-102: "I bought everything except the milk" in one call.
test("an assistant can tick off several items in one call", async ({ page, context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  const tokenName = unique("Assistant");
  const bought = [
    { name: unique("Lentils"), quantity: 2 },
    { name: unique("Oats"), quantity: 3 },
    { name: unique("Rice"), quantity: 1 },
  ];
  const milk = unique("Milk");
  const names = [...bought.map((item) => item.name), milk];
  const request = page.request;
  const listIds: string[] = [];
  // Counting on the tick makes a second toggle show up in the stock.
  const previousMode = await withDb(async (db) => {
    const { rows } = await db.query(`SELECT "inventorySyncMode" FROM "Household" WHERE id = $1`, [E2E_HOUSEHOLD.id]);
    await db.query(`UPDATE "Household" SET "inventorySyncMode" = 'ON_CHECK' WHERE id = $1`, [E2E_HOUSEHOLD.id]);
    return rows[0].inventorySyncMode as string;
  });

  try {
    const token = await createToken(tokenName);
    const created = await callTool(request, token, "create_shopping_list", { name: unique("Trip") });
    listIds.push(created.id);
    await callTool(request, token, "add_shopping_list_items", { listId: created.id, items: [...bought, { name: milk }] });
    const list = await callTool(request, token, "get_shopping_list", { listId: created.id });
    const idOf = (name: string) => (list.items as Row[]).find((item) => item.name.toLowerCase() === name.toLowerCase())!.id;
    const itemIds = bought.map((item) => idOf(item.name));

    const stock = () =>
      withDb(async (db) => {
        const { rows } = await db.query(
          `SELECT i.quantity FROM "ShoppingListItem" s JOIN "InventoryItem" i ON i.id = s."inventoryItemId"
           WHERE s.id = ANY($1) ORDER BY array_position($1, s.id)`,
          [[...itemIds, idOf(milk)]],
        );
        return rows.map((row) => row.quantity as number);
      });
    expect(await stock()).toEqual([0, 0, 0, 0]);

    // An id that isn't the household's is reported without stopping the rest.
    const unknownId = uniqueId("mcp-no-such-item");
    const first = await callTool(request, token, "set_shopping_items_purchased", {
      itemIds: [unknownId, ...itemIds],
      purchased: true,
    });
    expect(first.results).toEqual([
      { itemId: unknownId, status: "failed", message: "No such shopping-list item." },
      ...itemIds.map((itemId) => ({ itemId, status: "changed" })),
    ]);
    expect(await stock()).toEqual([2, 3, 1, 0]);

    const again = await callTool(request, token, "set_shopping_items_purchased", { itemIds, purchased: true });
    expect(again).toMatchObject({ ok: true, results: itemIds.map((itemId) => ({ itemId, status: "unchanged" })) });
    expect(await stock()).toEqual([2, 3, 1, 0]);

    // The list page shows the three in the cart, and the milk still to buy.
    await page.goto(`/dashboard/shopping-list/${created.id}`);
    const main = page.getByRole("main");
    const cart = main.getByRole("button", { name: /^In the cart/ });
    await expectHydrated(cart);
    await expect(cart).toContainText("3");
    await cart.click();
    for (const { name } of bought) {
      await expect(main.getByRole("checkbox", { name: new RegExp(name, "i") })).toBeChecked();
    }
    await expect(main.getByRole("checkbox", { name: new RegExp(milk, "i") })).not.toBeChecked();
  } finally {
    await withDb(async (db) => {
      await db.query(`UPDATE "Household" SET "inventorySyncMode" = $1::"InventorySyncMode" WHERE id = $2`, [previousMode, E2E_HOUSEHOLD.id]);
      await db.query(`DELETE FROM "ShoppingList" WHERE id = ANY($1) AND "householdId" = $2`, [listIds, E2E_HOUSEHOLD.id]);
      await db.query(`DELETE FROM "InventoryItem" WHERE name ILIKE ANY($1) AND "householdId" = $2`, [names, E2E_HOUSEHOLD.id]);
      await db.query(`DELETE FROM "AgentToken" WHERE "userId" = $1 AND name = $2`, [E2E_USER.id, tokenName]);
    });
  }
});
