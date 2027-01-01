// MCP-7: the household tools (notes board, calendar, notifications, the
// user's notification choices and the member-changeable household settings).
// Each write must go through the app's own Server Action (mocked here), and
// each read must be scoped by the session's household, never an id the
// assistant sent. Prisma, the session and the actions are mocked; no database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const mocks = vi.hoisted(() => ({
  noteFindMany: vi.fn(),
  noteFindFirst: vi.fn(),
  eventFindFirst: vi.fn(),
  householdFindUnique: vi.fn(),
  userFindUnique: vi.fn(),
  loadUpcomingEvents: vi.fn(),
  getNotificationHistory: vi.fn(),
  createNoteAction: vi.fn(),
  deleteNoteAction: vi.fn(),
  setNotePinnedAction: vi.fn(),
  updateNoteAction: vi.fn(),
  createEventAction: vi.fn(),
  updateEventAction: vi.fn(),
  deleteEventAction: vi.fn(),
  dismissNotificationAction: vi.fn(),
  dismissAllNotificationsAction: vi.fn(),
  setTonightsDinnerNudgeAction: vi.fn(),
  setTaskDueNudgeAction: vi.fn(),
  setEventReminderNudgeAction: vi.fn(),
  setWeeklyDigestEnabledAction: vi.fn(),
  setAutoAddLowStockToListAction: vi.fn(),
  setAcornStashEnabledAction: vi.fn(),
  setRequiredTagsAction: vi.fn(),
  setWeekdayTagAction: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    householdNote: { findMany: mocks.noteFindMany, findFirst: mocks.noteFindFirst },
    householdEvent: { findFirst: mocks.eventFindFirst },
    household: { findUnique: mocks.householdFindUnique },
    user: { findUnique: mocks.userFindUnique },
  },
}));
vi.mock("@/lib/session", () => ({
  requireHousehold: vi.fn(async () => ({ household: { id: "h1" }, userId: "u1", role: "CONTRIBUTOR" })),
  requireUserId: vi.fn(async () => "u1"),
}));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: vi.fn(async () => "UTC") }));
vi.mock("@/app/dashboard/calendar/upcoming", () => ({ loadUpcomingEvents: mocks.loadUpcomingEvents }));
vi.mock("@/lib/notifications", () => ({ getNotificationHistory: mocks.getNotificationHistory }));
vi.mock("@/app/dashboard/household/notes-actions", () => ({
  createNoteAction: mocks.createNoteAction,
  deleteNoteAction: mocks.deleteNoteAction,
  setNotePinnedAction: mocks.setNotePinnedAction,
  updateNoteAction: mocks.updateNoteAction,
}));
vi.mock("@/app/dashboard/calendar/actions", () => ({
  createEventAction: mocks.createEventAction,
  updateEventAction: mocks.updateEventAction,
  deleteEventAction: mocks.deleteEventAction,
}));
vi.mock("@/lib/actions/notifications", () => ({
  dismissNotificationAction: mocks.dismissNotificationAction,
  dismissAllNotificationsAction: mocks.dismissAllNotificationsAction,
}));
vi.mock("@/lib/actions/notification-preferences", () => ({
  setTonightsDinnerNudgeAction: mocks.setTonightsDinnerNudgeAction,
  setTaskDueNudgeAction: mocks.setTaskDueNudgeAction,
  setEventReminderNudgeAction: mocks.setEventReminderNudgeAction,
}));
vi.mock("@/lib/actions/digest", () => ({ setWeeklyDigestEnabledAction: mocks.setWeeklyDigestEnabledAction }));
vi.mock("@/lib/actions/household", () => ({
  setAutoAddLowStockToListAction: mocks.setAutoAddLowStockToListAction,
  setAcornStashEnabledAction: mocks.setAcornStashEnabledAction,
  setRequiredTagsAction: mocks.setRequiredTagsAction,
  setWeekdayTagAction: mocks.setWeekdayTagAction,
}));

const { registerHouseholdTools } = await import("@/lib/mcp/tools/household");

type Registered = {
  config: { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };
  handler: (input: Record<string, unknown>) => Promise<CallToolResult>;
};
const tools = new Map<string, Registered>();
registerHouseholdTools({
  registerTool: (name: string, config: Registered["config"], handler: Registered["handler"]) => {
    tools.set(name, { config, handler });
  },
} as never);

async function call(name: string, input: Record<string, unknown> = {}) {
  const result = await tools.get(name)!.handler(input);
  const text = (result.content[0] as { text: string }).text;
  return { isError: result.isError ?? false, text, data: result.isError ? null : JSON.parse(text) };
}

beforeEach(() => {
  for (const name of Object.keys(mocks) as (keyof typeof mocks)[]) {
    if (name.endsWith("Action")) mocks[name].mockResolvedValue({});
  }
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("annotations", () => {
  it("marks reads read-only and deletes destructive", () => {
    for (const name of [
      "get_household",
      "list_notes",
      "list_events",
      "list_notifications",
      "get_notification_preferences",
      "get_household_settings",
    ]) {
      expect(tools.get(name)!.config.annotations?.readOnlyHint, name).toBe(true);
    }
    for (const name of ["delete_note", "delete_event"]) {
      expect(tools.get(name)!.config.annotations?.destructiveHint, name).toBe(true);
    }
  });

  it("offers nothing about the account, invites or members", () => {
    const names = [...tools.keys()].join(" ");
    expect(names).not.toMatch(/password|email|account|token|invite|member|owner|rename|currency/i);
  });
});

describe("notes", () => {
  it("lists the session household's notes with author and pin", async () => {
    mocks.noteFindMany.mockResolvedValue([
      {
        id: "n1",
        body: "Milk",
        createdAt: new Date("2026-12-01T10:00:00Z"),
        pinnedAt: new Date("2026-12-02T10:00:00Z"),
        authorMember: { userId: "u1", user: { displayName: "Ada" } },
      },
      { id: "n2", body: "Old", createdAt: new Date("2026-11-01T10:00:00Z"), pinnedAt: null, authorMember: null },
    ]);
    const { data } = await call("list_notes");
    expect(mocks.noteFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: "h1" } }));
    expect(data).toEqual([
      { id: "n1", body: "Milk", pinned: true, author: "Ada", isYours: true, createdAt: "2026-12-01T10:00:00.000Z" },
      { id: "n2", body: "Old", pinned: false, author: null, isYours: false, createdAt: "2026-11-01T10:00:00.000Z" },
    ]);
  });

  it("adds through createNoteAction and answers with the new note's id", async () => {
    mocks.noteFindFirst.mockResolvedValue({ id: "n9" });
    const { data } = await call("add_note", { body: "  Buy bulbs " });
    expect((mocks.createNoteAction.mock.calls[0][1] as FormData).get("body")).toBe("  Buy bulbs ");
    expect(mocks.noteFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { householdId: "h1", body: "Buy bulbs" } }),
    );
    expect(data).toEqual({ ok: true, id: "n9" });
  });

  it("relays the action's validation error", async () => {
    mocks.createNoteAction.mockResolvedValue({ error: "Too long" });
    expect(await call("add_note", { body: "x" })).toMatchObject({ isError: true, text: "Too long" });
    expect(mocks.noteFindFirst).not.toHaveBeenCalled();
  });

  it("pins only a note of this household, through the action", async () => {
    mocks.noteFindFirst.mockResolvedValue(null);
    expect((await call("set_note_pinned", { noteId: "other", pinned: true })).isError).toBe(true);
    expect(mocks.noteFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "other", householdId: "h1" } }));
    expect(mocks.setNotePinnedAction).not.toHaveBeenCalled();

    mocks.noteFindFirst.mockResolvedValue({ id: "n1" });
    mocks.setNotePinnedAction.mockResolvedValue({ error: "Pin limit" });
    expect(await call("set_note_pinned", { noteId: "n1", pinned: true })).toMatchObject({ isError: true, text: "Pin limit" });
    expect(mocks.setNotePinnedAction).toHaveBeenCalledWith("n1", true);
  });

  it("finds the new note by its text as stored, with \\n line breaks", async () => {
    mocks.noteFindFirst.mockResolvedValue({ id: "n9" });
    await call("add_note", { body: "Milk\r\nEggs\r\n" });
    expect(mocks.noteFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { householdId: "h1", body: "Milk\nEggs" } }),
    );
  });

  it("edits through updateNoteAction and relays its missing-note error", async () => {
    expect((await call("update_note", { noteId: "n1", body: "Wifi: acorn42" })).data).toEqual({ ok: true });
    const [noteId, , form] = mocks.updateNoteAction.mock.calls[0];
    expect(noteId).toBe("n1");
    expect(Object.fromEntries(form as FormData)).toEqual({ body: "Wifi: acorn42" });

    mocks.updateNoteAction.mockResolvedValue({ error: "No longer on the board" });
    expect(await call("update_note", { noteId: "gone", body: "x" })).toMatchObject({
      isError: true,
      text: "No longer on the board",
    });
  });

  it("deletes through deleteNoteAction", async () => {
    await call("delete_note", { noteId: "n1" });
    expect(mocks.deleteNoteAction).toHaveBeenCalledWith("n1");
  });
});

describe("calendar", () => {
  it("lists occurrences from the given day for the given number of days", async () => {
    mocks.loadUpcomingEvents.mockResolvedValue({
      days: [
        {
          key: "2026-12-10",
          date: new Date("2026-12-10T00:00:00Z"),
          events: [
            {
              id: "e1",
              title: "Dentist",
              date: new Date("2026-12-10T00:00:00Z"),
              seriesDate: new Date("2026-11-12T00:00:00Z"),
              endDate: null,
              startTime: "14:30",
              endTime: null,
              notes: null,
              forMemberId: "m1",
              recurrence: "WEEKLY",
              reminder: "DAY_BEFORE",
            },
            {
              id: "e2",
              title: "Ski trip",
              date: new Date("2026-12-10T00:00:00Z"),
              seriesDate: new Date("2026-12-08T00:00:00Z"),
              endDate: new Date("2026-12-12T00:00:00Z"),
              startTime: null,
              endTime: null,
              notes: null,
              forMemberId: null,
              recurrence: null,
              reminder: null,
            },
          ],
        },
      ],
    });
    const { data } = await call("list_events", { from: "2026-12-09", days: 7 });
    const dayNumber = Date.UTC(2026, 11, 9) / 86_400_000;
    expect(mocks.loadUpcomingEvents).toHaveBeenCalledWith("h1", dayNumber, 7, { checkAny: false });
    expect(data).toEqual({
      from: "2026-12-09",
      to: "2026-12-15",
      events: [
        {
          eventId: "e1",
          title: "Dentist",
          date: "2026-12-10",
          startTime: "14:30",
          endTime: null,
          notes: null,
          forMemberId: "m1",
          repeats: "WEEKLY",
          firstDate: "2026-11-12",
          lastDate: null,
          reminder: "DAY_BEFORE",
        },
        expect.objectContaining({ eventId: "e2", date: "2026-12-10", firstDate: "2026-12-08", lastDate: "2026-12-12" }),
      ],
    });
  });

  it("refuses a date that doesn't exist", async () => {
    expect((await call("list_events", { from: "2026-02-30" })).isError).toBe(true);
    expect(mocks.loadUpcomingEvents).not.toHaveBeenCalled();
  });

  it("creates through createEventAction with the form's field names", async () => {
    mocks.eventFindFirst.mockResolvedValue({ id: "e7" });
    const { data } = await call("create_event", {
      title: "Party ",
      date: "2026-12-24",
      startTime: "18:00",
      repeats: "YEARLY",
      reminder: "MORNING_OF",
    });
    const form = mocks.createEventAction.mock.calls[0][1] as FormData;
    expect(Object.fromEntries(form)).toEqual({
      title: "Party ",
      date: "2026-12-24",
      startTime: "18:00",
      recurrence: "YEARLY",
      reminder: "MORNING_OF",
    });
    expect(mocks.eventFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { householdId: "h1", title: "Party", date: new Date("2026-12-24T00:00:00Z") },
      }),
    );
    expect(data).toEqual({ ok: true, id: "e7" });
  });

  it("sends, keeps and clears the last day of an event that lasts several (GAP-120)", async () => {
    mocks.eventFindFirst.mockResolvedValue({
      id: "e2",
      title: "Ski trip",
      date: new Date("2026-12-08T00:00:00Z"),
      endDate: new Date("2026-12-12T00:00:00Z"),
      startTime: null,
      endTime: null,
      notes: null,
      forMemberId: null,
      recurrence: null,
      reminder: null,
    });
    await call("create_event", { title: "Ski trip", date: "2026-12-08", lastDate: "2026-12-12" });
    expect((mocks.createEventAction.mock.calls[0][1] as FormData).get("endDate")).toBe("2026-12-12");

    await call("update_event", { eventId: "e2", title: "Skiing" });
    await call("update_event", { eventId: "e2", lastDate: "2026-12-10" });
    await call("update_event", { eventId: "e2", lastDate: null });
    const sent = mocks.updateEventAction.mock.calls.map((args) => (args[2] as FormData).get("endDate"));
    expect(sent).toEqual(["2026-12-12", "2026-12-10", null]);
  });

  it("edits only what was sent, keeping the rest of the event", async () => {
    mocks.eventFindFirst.mockResolvedValue({
      id: "e1",
      title: "Dentist",
      date: new Date("2026-12-10T00:00:00Z"),
      startTime: "14:30",
      endTime: "15:00",
      notes: "Bring card",
      forMemberId: "m1",
      recurrence: null,
      reminder: "DAY_BEFORE",
    });
    await call("update_event", { eventId: "e1", startTime: "09:00", endTime: null, reminder: null });
    expect(mocks.eventFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "e1", householdId: "h1" } }));
    const [eventId, , form] = mocks.updateEventAction.mock.calls[0] as [string, unknown, FormData];
    expect(eventId).toBe("e1");
    expect(Object.fromEntries(form)).toEqual({
      title: "Dentist",
      date: "2026-12-10",
      startTime: "09:00",
      notes: "Bring card",
      forMemberId: "m1",
    });
  });

  it("won't edit another household's event", async () => {
    mocks.eventFindFirst.mockResolvedValue(null);
    expect((await call("update_event", { eventId: "x", title: "Y" })).isError).toBe(true);
    expect(mocks.updateEventAction).not.toHaveBeenCalled();
  });

  it("deletes through deleteEventAction", async () => {
    await call("delete_event", { eventId: "e1" });
    expect(mocks.deleteEventAction).toHaveBeenCalledWith("e1");
  });
});

describe("notifications", () => {
  beforeEach(() => {
    mocks.getNotificationHistory.mockResolvedValue([
      {
        id: "a",
        kind: "outOfStock",
        itemId: "i1",
        name: "Milk",
        createdAt: new Date("2026-12-08T08:00:00Z"),
        dismissedAt: null,
      },
      {
        id: "b",
        kind: "listCleared",
        shoppingListId: "l1",
        name: "Weekly",
        createdAt: new Date("2026-12-01T08:00:00Z"),
        dismissedAt: new Date("2026-12-02T08:00:00Z"),
      },
    ]);
  });

  it("lists the household's notifications with whether each is read", async () => {
    const { data } = await call("list_notifications");
    expect(mocks.getNotificationHistory).toHaveBeenCalledWith("h1");
    expect(data).toEqual([
      { id: "a", kind: "outOfStock", itemId: "i1", name: "Milk", read: false, createdAt: "2026-12-08T08:00:00.000Z" },
      { id: "b", kind: "listCleared", shoppingListId: "l1", name: "Weekly", read: true, createdAt: "2026-12-01T08:00:00.000Z" },
    ]);
    expect((await call("list_notifications", { unreadOnly: true })).data.map((n: { id: string }) => n.id)).toEqual(["a"]);
  });

  it("marks read through the bell's own actions", async () => {
    await call("mark_notification_read", { notificationId: "a" });
    expect(mocks.dismissNotificationAction).toHaveBeenCalledWith("a");
    await call("mark_all_notifications_read");
    expect(mocks.dismissAllNotificationsAction).toHaveBeenCalledOnce();
  });
});

describe("notification preferences", () => {
  const user = {
    tonightsDinnerNudge: true,
    taskDueNudge: false,
    eventReminderNudge: false,
    weeklyDigestEnabled: true,
    emailVerifiedAt: null,
  };

  it("reads the signed-in user's own choices", async () => {
    mocks.userFindUnique.mockResolvedValue(user);
    const { data } = await call("get_notification_preferences");
    expect(mocks.userFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "u1" } }));
    expect(data).toEqual({ tonightsDinner: true, tasksDue: false, eventReminders: false, weeklyDigest: true, emailVerified: false });
  });

  it("changes only the choices given, through their actions", async () => {
    mocks.userFindUnique.mockResolvedValue(user);
    await call("set_notification_preferences", { tasksDue: true, weeklyDigest: false });
    expect(mocks.setTaskDueNudgeAction).toHaveBeenCalledWith(true);
    expect(mocks.setWeeklyDigestEnabledAction).toHaveBeenCalledWith(false);
    expect(mocks.setTonightsDinnerNudgeAction).not.toHaveBeenCalled();
    expect(mocks.setEventReminderNudgeAction).not.toHaveBeenCalled();
  });

  it("stops at the first refusal", async () => {
    mocks.setTonightsDinnerNudgeAction.mockResolvedValue({ error: "Nope" });
    const result = await call("set_notification_preferences", { tonightsDinner: true, tasksDue: true });
    expect(result).toMatchObject({ isError: true, text: "Nope" });
    expect(mocks.setTaskDueNudgeAction).not.toHaveBeenCalled();
  });
});

describe("household settings", () => {
  const row = {
    autoAddLowStockToList: true,
    acornStashEnabled: false,
    requiredTags: ["vegetarian"],
    weekdayTags: ["", "quick"],
  };

  it("reads the session household's member settings", async () => {
    mocks.householdFindUnique.mockResolvedValue(row);
    const { data } = await call("get_household_settings");
    expect(mocks.householdFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "h1" } }));
    expect(data).toEqual({
      autoAddLowStockToList: true,
      acornStash: false,
      diet: ["vegetarian"],
      weekdayThemes: {
        monday: null,
        tuesday: "quick",
        wednesday: null,
        thursday: null,
        friday: null,
        saturday: null,
        sunday: null,
      },
    });
  });

  it("changes each setting through its own action, a day at a time", async () => {
    mocks.householdFindUnique.mockResolvedValue(row);
    await call("update_household_settings", {
      acornStash: true,
      diet: ["vegan"],
      weekdayThemes: { friday: "quick", monday: null },
    });
    expect(mocks.setAcornStashEnabledAction).toHaveBeenCalledWith(true);
    expect(mocks.setRequiredTagsAction).toHaveBeenCalledWith(["vegan"]);
    expect(mocks.setWeekdayTagAction.mock.calls).toEqual([
      [0, null],
      [4, "quick"],
    ]);
    expect(mocks.setAutoAddLowStockToListAction).not.toHaveBeenCalled();
  });

  it("relays an action's refusal", async () => {
    mocks.setAutoAddLowStockToListAction.mockResolvedValue({ error: "Nope" });
    const result = await call("update_household_settings", { autoAddLowStockToList: false, acornStash: true });
    expect(result).toMatchObject({ isError: true, text: "Nope" });
    expect(mocks.setAcornStashEnabledAction).not.toHaveBeenCalled();
  });
});
