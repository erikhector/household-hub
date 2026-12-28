import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_USER, STORAGE_STATE } from "./seed";
import { dismissCookieNotice } from "./ui";

// MCP-7: the household tools over HTTP, the way an MCP client calls them:
// the notes board, the calendar, notifications, the user's own notification
// choices and the household settings any member may change. The token is
// made straight in the database (mcp.spec.ts covers making one in the UI).
// Everything changed here is put back, since a worker's later specs share
// this household and user.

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

let token = "";
let tokenId = "";

test.beforeEach(async () => {
  token = `sqr_${randomBytes(32).toString("base64url")}`;
  tokenId = uniqueId("mcp-household-token");
  await withDb((db) =>
    db.query(
      `INSERT INTO "AgentToken" (id, "userId", "householdId", name, "tokenHash", prefix) VALUES ($1, $2, $3, $4, $5, $6)`,
      [tokenId, E2E_USER.id, E2E_HOUSEHOLD.id, unique("Assistant"), createHash("sha256").update(token).digest("hex"), token.slice(0, 8)],
    ),
  );
});

test.afterEach(async () => {
  await withDb((db) => db.query(`DELETE FROM "AgentToken" WHERE id = $1 AND "userId" = $2`, [tokenId, E2E_USER.id]));
});

test("an assistant can use the notes board and the calendar", async ({ page }) => {
  const request = page.request;
  const body = unique("Fix the porch light");
  const title = unique("Dentist");
  let noteId: string | null = null;
  let eventId: string | null = null;
  try {
    // Notes: post, pin, see it on the Household page, delete.
    noteId = (await callTool(request, token, "add_note", { body })).id;
    expect(noteId).toBeTruthy();
    await callTool(request, token, "set_note_pinned", { noteId, pinned: true });
    const notes = await callTool(request, token, "list_notes");
    expect(notes.find((n: { id: string }) => n.id === noteId)).toMatchObject({ body, pinned: true, isYours: true });

    // Pinned through the tool, it shows on the board with its "Pinned" label.
    await page.goto("/dashboard/household?tab=notes");
    const row = page.getByRole("main").getByRole("listitem").filter({ hasText: body });
    await expect(row.getByText("Pinned")).toBeVisible({ timeout: 20_000 });

    // GAP-108: a new text, with the pin and the author kept.
    const edited = unique("Fix the back door light");
    await callTool(request, token, "update_note", { noteId, body: edited });
    const afterEdit = await callTool(request, token, "list_notes");
    const before = notes.find((n: { id: string }) => n.id === noteId);
    expect(afterEdit.find((n: { id: string }) => n.id === noteId)).toEqual({ ...before, body: edited });

    await callTool(request, token, "delete_note", { noteId });
    const editGone = await rpc(request, token, "tools/call", {
      name: "update_note",
      arguments: { noteId, body: edited },
    });
    expect((await editGone.json()).result).toMatchObject({
      isError: true,
      content: [{ text: en.errors.householdNoteNotFound }],
    });
    expect((await callTool(request, token, "list_notes")).some((n: { id: string }) => n.id === noteId)).toBe(false);

    // Calendar: a weekly event far ahead, so no other spec's agenda shows it.
    eventId = (
      await callTool(request, token, "create_event", { title, date: "2031-05-14", startTime: "14:30", repeats: "WEEKLY" })
    ).id;
    expect(eventId).toBeTruthy();
    const week = await callTool(request, token, "list_events", { from: "2031-05-14", days: 14 });
    expect(
      week.events.filter((e: { eventId: string }) => e.eventId === eventId).map((e: { date: string }) => e.date),
    ).toEqual(["2031-05-14", "2031-05-21"]);

    const renamed = unique("Dentist");
    await callTool(request, token, "update_event", { eventId, title: renamed, repeats: null });
    const after = await callTool(request, token, "list_events", { from: "2031-05-14", days: 14 });
    expect(after.events.filter((e: { eventId: string }) => e.eventId === eventId)).toEqual([
      expect.objectContaining({ title: renamed, date: "2031-05-14", startTime: "14:30", repeats: null }),
    ]);

    // A validation error from the app's own action comes back as a tool error.
    const refused = await rpc(request, token, "tools/call", {
      name: "update_event",
      arguments: { eventId, endTime: "09:00" },
    });
    expect((await refused.json()).result).toMatchObject({ isError: true });

    await callTool(request, token, "delete_event", { eventId });
    const gone = await callTool(request, token, "list_events", { from: "2031-05-14", days: 1 });
    expect(gone.events.some((e: { eventId: string }) => e.eventId === eventId)).toBe(false);
  } finally {
    await withDb(async (db) => {
      if (noteId) await db.query(`DELETE FROM "HouseholdNote" WHERE id = $1 AND "householdId" = $2`, [noteId, E2E_HOUSEHOLD.id]);
      if (eventId) await db.query(`DELETE FROM "HouseholdEvent" WHERE id = $1 AND "householdId" = $2`, [eventId, E2E_HOUSEHOLD.id]);
    });
  }
});

test("an assistant can read notifications and change the settings a member may", async ({ page }) => {
  const request = page.request;
  const notificationId = uniqueId("mcp-notification");
  const taskLine = unique("Take out the bins");
  // A day far ahead: TASK_DUE is unique per household and day.
  await withDb((db) =>
    db.query(
      `INSERT INTO "Notification" (id, "householdId", kind, "taskDueDate", "taskLines", "taskAssigneeIds") VALUES ($1, $2, 'TASK_DUE', '2031-06-01', $3, $4)`,
      [notificationId, E2E_HOUSEHOLD.id, [taskLine], [""]],
    ),
  );
  const preferences = await callTool(request, token, "get_notification_preferences");
  const settings = await callTool(request, token, "get_household_settings");
  try {
    // Notifications: unread, then read once marked.
    const unread = await callTool(request, token, "list_notifications", { unreadOnly: true });
    expect(unread.find((n: { id: string }) => n.id === notificationId)).toMatchObject({
      kind: "taskDue",
      read: false,
      lines: [{ title: taskLine, assignee: null }],
    });
    await callTool(request, token, "mark_notification_read", { notificationId });
    const all = await callTool(request, token, "list_notifications");
    expect(all.find((n: { id: string }) => n.id === notificationId).read).toBe(true);
    expect(
      (await callTool(request, token, "list_notifications", { unreadOnly: true })).some(
        (n: { id: string }) => n.id === notificationId,
      ),
    ).toBe(false);

    // The user's own notification choices.
    const changed = await callTool(request, token, "set_notification_preferences", {
      eventReminders: !preferences.eventReminders,
    });
    expect(changed).toEqual({ ...preferences, eventReminders: !preferences.eventReminders });

    // Household settings any member may change.
    const updated = await callTool(request, token, "update_household_settings", {
      autoAddLowStockToList: !settings.autoAddLowStockToList,
      weekdayThemes: { sunday: "quick" },
    });
    expect(updated).toEqual({
      ...settings,
      autoAddLowStockToList: !settings.autoAddLowStockToList,
      weekdayThemes: { ...settings.weekdayThemes, sunday: "quick" },
    });

    // A tag outside the app's closed set is refused before any action runs.
    const refused = await rpc(request, token, "tools/call", {
      name: "update_household_settings",
      arguments: { diet: ["carnivore"] },
    });
    expect((await refused.json()).result).toMatchObject({ isError: true });
  } finally {
    await callTool(request, token, "set_notification_preferences", { eventReminders: preferences.eventReminders });
    await callTool(request, token, "update_household_settings", {
      autoAddLowStockToList: settings.autoAddLowStockToList,
      weekdayThemes: { sunday: settings.weekdayThemes.sunday },
    });
    await withDb((db) =>
      db.query(`DELETE FROM "Notification" WHERE id = $1 AND "householdId" = $2`, [notificationId, E2E_HOUSEHOLD.id]),
    );
  }
});
