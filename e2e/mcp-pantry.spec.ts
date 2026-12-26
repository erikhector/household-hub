import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { unique, uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_USER, STORAGE_STATE } from "./seed";
import { dismissCookieNotice } from "./ui";

// MCP-4: the pantry over MCP, end to end against the real actions and
// database. A token is inserted straight into the database (making one in
// the UI is mcp.spec.ts's job), the tools are called over HTTP the way an
// MCP client would, and one edit is checked on the item page itself.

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
  expect(body.result.isError ?? false, body.result.content?.[0]?.text).toBe(false);
  return JSON.parse(body.result.content[0].text);
}

/** A tool's refusal text (it must be one). */
async function toolRefusal(request: APIRequestContext, token: string, name: string, args: object = {}) {
  const body = await (await rpc(request, token, "tools/call", { name, arguments: args })).json();
  expect(body.result.isError).toBe(true);
  return body.result.content[0].text as string;
}

/** A new access token for the e2e user, stored under `name`. */
async function insertToken(name: string) {
  const token = `sqr_${randomBytes(32).toString("base64url")}`;
  await withDb((db) =>
    db.query(
      `INSERT INTO "AgentToken" (id, "userId", "householdId", name, "tokenHash", prefix) VALUES ($1, $2, $3, $4, $5, $6)`,
      [uniqueId("mcp-token"), E2E_USER.id, E2E_HOUSEHOLD.id, name, createHash("sha256").update(token).digest("hex"), token.slice(0, 8)],
    ),
  );
  return token;
}

test("an assistant can do on the pantry what the inventory and item pages do", async ({ page }) => {
  const tokenName = unique("Assistant");
  const token = await insertToken(tokenName);
  const request = page.request;
  const tag = uniqueTag();
  // Far enough apart that the duplicate finder never pairs flour with sugar
  // over the tag they share.
  const flour = `Wholemeal flour ${tag}`;
  const sugar = `Sugar ${tag}`;
  const sugarDupe = `Sugars ${tag}`;
  const shelf = unique("Shelf");

  try {
    // A batch add, with a shared location; a repeat name is skipped.
    const added = await callTool(request, token, "add_inventory_items", {
      items: [{ name: flour, quantity: 2 }, { name: sugar, quantity: 1 }, { name: sugarDupe, quantity: 1 }],
      category: "Baking",
      location: shelf,
    });
    expect(added).toMatchObject({ added: 3, skippedAsAlreadyInPantry: 0 });
    expect(
      (await callTool(request, token, "add_inventory_items", { items: [{ name: flour.toUpperCase() }] }))
        .skippedAsAlreadyInPantry,
    ).toBe(1);
    const listed = await callTool(request, token, "list_inventory", { search: tag });
    const id = (name: string) => listed.items.find((i: { name: string }) => i.name === name).id as string;
    const [flourId, sugarId, sugarDupeId] = [id(flour), id(sugar), id(sugarDupe)];

    // Full edit: only the named fields change.
    await callTool(request, token, "update_inventory_item", {
      itemId: flourId,
      expiresAt: "2031-06-30",
      lowStockThreshold: 1.5,
      useWithinDaysOpened: 3,
    });
    let item = await callTool(request, token, "get_inventory_item", { itemId: flourId });
    expect(item).toMatchObject({
      name: flour,
      category: "Baking",
      location: shelf,
      quantity: 2,
      lowStockThreshold: 1.5,
      expiresAt: "2031-06-30",
      expiresAtEstimated: false,
      useWithinDaysOpened: 3,
    });

    // Opened pulls the date in; a second time is refused. Freezing pushes it out.
    const opened = await callTool(request, token, "mark_inventory_item_opened", { itemId: flourId });
    expect(opened.expiresAt < "2031-06-30").toBe(true);
    await toolRefusal(request, token, "mark_inventory_item_opened", { itemId: flourId });
    const frozen = await callTool(request, token, "freeze_inventory_item", { itemId: flourId });
    expect(frozen.frozenAt).toBeTruthy();
    item = await callTool(request, token, "get_inventory_item", { itemId: flourId });
    expect(item).toMatchObject({ openedAt: opened.openedAt, frozenAt: frozen.frozenAt });

    // Counted quantities replace what's on record, and show in the history.
    expect((await callTool(request, token, "set_inventory_quantities", { updates: [{ itemId: flourId, quantity: 5 }] })).updated).toBe(1);
    item = await callTool(request, token, "get_inventory_item", { itemId: flourId });
    expect(item.quantity).toBe(5);
    expect(item.history[0]).toMatchObject({ reason: "adjusted", change: 3 });

    // Bulk edit: one field across several items.
    const newShelf = unique("Cellar");
    const bulk = await callTool(request, token, "set_inventory_items_field", {
      itemIds: [flourId, sugarId],
      field: "location",
      value: newShelf,
    });
    expect(bulk.updated).toBe(2);
    expect((await callTool(request, token, "list_inventory", { location: newShelf })).total).toBe(2);

    // On the list without touching stock, and not twice.
    expect(await callTool(request, token, "add_inventory_items_to_shopping_list", { itemIds: [sugarId] })).toMatchObject({ added: 1 });
    expect(await callTool(request, token, "add_inventory_items_to_shopping_list", { itemIds: [sugarId] })).toMatchObject({
      added: 0,
      alreadyOnList: 1,
    });
    item = await callTool(request, token, "get_inventory_item", { itemId: sugarId });
    expect(item.quantity).toBe(1);
    expect(item.onShoppingLists).toHaveLength(1);

    // Units: a conversion, then a unit change that converts the stock.
    await callTool(request, token, "save_inventory_unit_conversion", { itemId: flourId, fromUnit: "cup", factor: 0.25 });
    item = await callTool(request, token, "get_inventory_item", { itemId: flourId });
    expect(item.unitConversions).toEqual([expect.objectContaining({ fromUnit: "cup", factor: 0.25 })]);
    // The form can't rename a unit under stock; the item page's change can.
    await toolRefusal(request, token, "update_inventory_item", { itemId: flourId, unit: "g" });
    await callTool(request, token, "change_inventory_item_unit", { itemId: flourId, unit: "g", factor: 400 });
    item = await callTool(request, token, "get_inventory_item", { itemId: flourId });
    expect(item).toMatchObject({ unit: "g", quantity: 2000, lowStockThreshold: 600 });
    const cup = item.unitConversions.find((c: { fromUnit: string }) => c.fromUnit === "cup");
    expect(cup.factor).toBe(100);
    await callTool(request, token, "delete_inventory_unit_conversion", { conversionId: cup.id });

    // Barcodes: linked, then found without asking Open Food Facts.
    const barcode = `2${Date.now().toString().slice(-12)}`;
    await callTool(request, token, "link_barcode_to_inventory_item", { barcode, itemId: sugarId });
    expect(await callTool(request, token, "lookup_barcode", { barcode })).toEqual({
      kind: "known",
      item: { id: sugarId, name: sugar, unit: "pcs" },
    });

    // Duplicates: found, previewed, merged (stock added up, the other gone).
    const issues = await callTool(request, token, "find_inventory_item_issues");
    const group = issues.duplicateGroups.find((g: { members: { id: string }[] }) =>
      g.members.some((m) => m.id === sugarDupeId),
    );
    expect(group.members.map((m: { id: string }) => m.id).sort()).toEqual([sugarId, sugarDupeId].sort());
    const preview = await callTool(request, token, "preview_inventory_merge", { keeperId: sugarId, mergeIds: [sugarDupeId] });
    expect(preview.items[0].counts).toMatchObject({ recipes: 0 });
    await callTool(request, token, "merge_inventory_items", { keeperId: sugarId, merge: [{ id: sugarDupeId }] });
    expect((await callTool(request, token, "get_inventory_item", { itemId: sugarId })).quantity).toBe(2);
    await toolRefusal(request, token, "get_inventory_item", { itemId: sugarDupeId });

    // The app shows what the assistant changed.
    await page.goto(`/dashboard/inventory/items/${flourId}`);
    await expect(page.getByRole("main").getByText(`Baking · ${newShelf}`)).toBeVisible({ timeout: 20_000 });
  } finally {
    await withDb(async (db) => {
      await db.query(
        `DELETE FROM "ShoppingListItem" WHERE "inventoryItemId" IN (SELECT id FROM "InventoryItem" WHERE "householdId" = $1 AND name LIKE $2)
           AND "shoppingListId" IN (SELECT id FROM "ShoppingList" WHERE "householdId" = $1)`,
        [E2E_HOUSEHOLD.id, `% ${tag}`],
      );
      await db.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND name LIKE $2`, [E2E_HOUSEHOLD.id, `% ${tag}`]);
      await db.query(`DELETE FROM "AgentToken" WHERE "userId" = $1 AND name = $2`, [E2E_USER.id, tokenName]);
    });
  }
});

// GAP-104: "what should we eat up this week?" in one call.
test("an assistant can list what expires soon, soonest first", async ({ request }) => {
  const tokenName = unique("Assistant");
  const token = await insertToken(tokenName);
  const tag = uniqueTag();
  // Alphabetically the reverse of their dates, so name order can't pass.
  const expired = `Yoghurt ${tag}`;
  const dueSoon = `Ham ${tag}`;
  const dueLater = `Cheese ${tag}`;
  const undated = `Apples ${tag}`;
  const usedUp = `Butter ${tag}`;

  try {
    const { today } = await callTool(request, token, "get_household");
    const inDays = (days: number) =>
      new Date(Date.parse(`${today}T00:00:00Z`) + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    await callTool(request, token, "add_inventory_items", {
      items: [expired, dueSoon, dueLater, undated, usedUp].map((name) => ({ name, quantity: name === usedUp ? 0 : 1 })),
      // A category with no shelf-life estimate, so `undated` stays undated.
      category: "Baking",
    });
    const listed = await callTool(request, token, "list_inventory", { search: tag });
    expect(listed.items.map((i: { name: string }) => i.name)).toEqual([undated, usedUp, dueLater, dueSoon, expired]);
    expect(listed.items[0]).toMatchObject({ expiresAt: null });
    const id = (name: string) => listed.items.find((i: { name: string }) => i.name === name).id as string;
    for (const [name, days] of [[expired, -1], [dueSoon, 2], [dueLater, 20], [usedUp, 1]] as const) {
      await callTool(request, token, "update_inventory_item", { itemId: id(name), expiresAt: inDays(days) });
    }

    const expiring = await callTool(request, token, "list_inventory", { search: tag, expiringWithinDays: 7 });
    expect(expiring.total).toBe(2);
    expect(expiring.items).toEqual([
      expect.objectContaining({ name: expired, expiresAt: inDays(-1), expiresAtEstimated: false }),
      expect.objectContaining({ name: dueSoon, expiresAt: inDays(2), expiresAtEstimated: false }),
    ]);
  } finally {
    await withDb(async (db) => {
      await db.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND name LIKE $2`, [E2E_HOUSEHOLD.id, `% ${tag}`]);
      await db.query(`DELETE FROM "AgentToken" WHERE "userId" = $1 AND name = $2`, [E2E_USER.id, tokenName]);
    });
  }
});
