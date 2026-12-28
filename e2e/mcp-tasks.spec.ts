import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_MEMBER, E2E_MEMBER_SV, E2E_USER } from "./seed";

// GAP-110: "take turns on the bins every Tuesday" over HTTP, the way an MCP
// client asks for it: a weekly chore with two people taking turns that uses
// up a pantry item, read back, then ticked so the other person is up. The
// token is made straight in the database (mcp.spec.ts covers the UI).

let rpcId = 0;
/** The parsed JSON a tool answered with (tools return JSON as text). */
async function callTool(request: APIRequestContext, token: string, name: string, args: object = {}) {
  const response = await request.post("/api/mcp", {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    data: { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } },
  });
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.result.isError ?? false, body.result.content?.[0]?.text).toBe(false);
  return JSON.parse(body.result.content[0].text);
}

let token = "";
let tokenId = "";
let itemId = "";
let title = "";

test.beforeEach(async () => {
  token = `sqr_${randomBytes(32).toString("base64url")}`;
  tokenId = uniqueId("mcp-tasks-token");
  itemId = uniqueId("mcp-tasks-item");
  title = unique("Take out the bins");
  await withDb(async (db) => {
    await db.query(
      `INSERT INTO "AgentToken" (id, "userId", "householdId", name, "tokenHash", prefix) VALUES ($1, $2, $3, $4, $5, $6)`,
      [tokenId, E2E_USER.id, E2E_HOUSEHOLD.id, unique("Assistant"), createHash("sha256").update(token).digest("hex"), token.slice(0, 8)],
    );
    await db.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "lowStockThreshold", "everStocked", "updatedAt")
       VALUES ($1, $2, $3, 'Cleaning', 10, 'pcs', 0, true, now())`,
      [itemId, E2E_HOUSEHOLD.id, unique("Bin bags")],
    );
  });
});

test.afterEach(async () => {
  await withDb(async (db) => {
    await db.query(`DELETE FROM "HouseholdTask" WHERE "householdId" = $1 AND title = $2`, [E2E_HOUSEHOLD.id, title]);
    await db.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND id = $2`, [E2E_HOUSEHOLD.id, itemId]);
    await db.query(`DELETE FROM "AgentToken" WHERE id = $1 AND "userId" = $2`, [tokenId, E2E_USER.id]);
  });
});

test("an assistant sets up a weekly chore two people take turns on", async ({ request }) => {
  const turns = [E2E_MEMBER_SV, E2E_MEMBER];
  const { id: taskId } = await callTool(request, token, "create_task", {
    title,
    repeatsEveryDays: 7,
    weekday: "tuesday",
    turnMemberIds: turns,
    usesUpItemId: itemId,
    usesUpQuantity: 1,
  });
  const readBack = async () =>
    (await callTool(request, token, "list_tasks")).find((task: { id: string }) => task.id === taskId);

  // The first in the order is up, on the day asked for.
  expect(await readBack()).toMatchObject({
    turnMemberIds: turns,
    assignedToMemberId: turns[0],
    weekday: "tuesday",
    usesUpItemId: itemId,
    usesUpQuantity: 1,
  });

  // Every other week instead: still Tuesdays, same turns, same item.
  await callTool(request, token, "update_task", { taskId, repeatsEveryDays: 14, usesUpQuantity: 2 });
  expect(await readBack()).toMatchObject({
    repeatsEveryDays: 14,
    turnMemberIds: turns,
    assignedToMemberId: turns[0],
    weekday: "tuesday",
    usesUpItemId: itemId,
    usesUpQuantity: 2,
  });

  // Ticking it uses the item up and passes the turn on.
  await callTool(request, token, "set_task_done", { taskId, done: true });
  expect((await readBack()).assignedToMemberId).toBe(turns[1]);
  const item = await callTool(request, token, "get_inventory_item", { itemId });
  expect(item.quantity).toBe(8);

  // Both can be taken off again.
  await callTool(request, token, "update_task", { taskId, turnMemberIds: [], usesUpItemId: null });
  expect(await readBack()).toMatchObject({ takesTurns: false, turnMemberIds: [], weekday: "tuesday", usesUpItemId: null });
});
