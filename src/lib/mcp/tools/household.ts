import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireHousehold, requireUserId } from "@/lib/session";
import { getTimeZone } from "@/lib/get-time-zone";
import { dayKey, todayKey } from "@/lib/mcp/context";
import { fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import { AGENDA_MAX_DAYS, EVENT_MAX_DAYS, dayNumberToDate, eventDayNumber, parseEventDate } from "@/lib/household-events";
import { RECIPE_TAGS, WEEKDAY_COUNT, parseRecipeTags, parseWeekdayTags } from "@/lib/recipe-tags";
import { getNotificationHistory } from "@/lib/notifications";
import { normalizeNoteBody } from "@/lib/household-notes";
import { loadUpcomingEvents } from "@/app/dashboard/calendar/upcoming";
import { createNoteAction, deleteNoteAction, setNotePinnedAction, updateNoteAction } from "@/app/dashboard/household/notes-actions";
import { createEventAction, deleteEventAction, updateEventAction } from "@/app/dashboard/calendar/actions";
import { dismissAllNotificationsAction, dismissNotificationAction } from "@/lib/actions/notifications";
import {
  setEventReminderNudgeAction,
  setTaskDueNudgeAction,
  setTonightsDinnerNudgeAction,
} from "@/lib/actions/notification-preferences";
import { setWeeklyDigestEnabledAction } from "@/lib/actions/digest";
import {
  setAcornStashEnabledAction,
  setAutoAddLowStockToListAction,
  setRequiredTagsAction,
  setWeekdayTagAction,
} from "@/lib/actions/household";

// MCP-1: the orientation tool an assistant calls first: which household it
// acts in, who's in it (member ids are what tasks are assigned to), and what
// "today" is on the user's clock.
//
// MCP-7: the rest of the household's shared space, as a member can use it in
// the app: the notes board, the calendar, the bell's notifications, the
// user's own notification choices and the household settings every member
// may change. Every write goes through the app's own Server Action, so the
// role checks, validation and caps are the UI's. Left out on purpose:
// owner-only settings (rename, currency, budget month, inventory sync, the
// calendar feed's secret link), the shopping expense category (a budget
// setting), invites and members, and anything about the account itself
// (password, email, deleting it, tokens): a token must never be able to
// mint a token or let someone new in.

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const timeKey = z.string().regex(/^\d{2}:\d{2}$/);
const recipeTag = z.enum(RECIPE_TAGS);
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
const EVENT_LIST_DEFAULT_DAYS = 31;

const eventSelect = {
  id: true,
  title: true,
  date: true,
  endDate: true,
  startTime: true,
  endTime: true,
  notes: true,
  forMemberId: true,
  recurrence: true,
  reminder: true,
} as const;

/** The household's member-changeable settings, as get_household_settings answers them. */
async function readHouseholdSettings(householdId: string) {
  const row = await prisma.household.findUnique({
    where: { id: householdId },
    select: { autoAddLowStockToList: true, acornStashEnabled: true, requiredTags: true, weekdayTags: true },
  });
  if (!row) return null;
  const themes = parseWeekdayTags(row.weekdayTags);
  return {
    autoAddLowStockToList: row.autoAddLowStockToList,
    acornStash: row.acornStashEnabled,
    diet: parseRecipeTags(row.requiredTags),
    weekdayThemes: Object.fromEntries(WEEKDAYS.map((day, i) => [day, themes[i]])),
  };
}

/** The signed-in user's own notification choices. */
async function readNotificationPreferences(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      tonightsDinnerNudge: true,
      taskDueNudge: true,
      eventReminderNudge: true,
      weeklyDigestEnabled: true,
      emailVerifiedAt: true,
    },
  });
  if (!user) return null;
  return {
    tonightsDinner: user.tonightsDinnerNudge,
    tasksDue: user.taskDueNudge,
    eventReminders: user.eventReminderNudge,
    weeklyDigest: user.weeklyDigestEnabled,
    emailVerified: user.emailVerifiedAt !== null,
  };
}

export function registerHouseholdTools(server: McpServer) {
  server.registerTool(
    "get_household",
    {
      title: "Get the household",
      description:
        "The household this connection acts in: its name and currency, its members (memberId, name, role) with which one is you, and today's date and time zone. Call it first.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household, userId, role } = await requireHousehold();
        const members = await prisma.householdMember.findMany({
          where: { householdId: household.id },
          orderBy: { createdAt: "asc" },
          select: { id: true, userId: true, role: true, user: { select: { displayName: true } } },
        });
        return toolOk({
          household: { name: household.name, currency: household.currencyCode },
          you: { role },
          members: members.map((m) => ({
            memberId: m.id,
            name: m.user.displayName,
            role: m.role,
            isYou: m.userId === userId,
          })),
          today: await todayKey(),
          timeZone: await getTimeZone(),
        });
      }),
  );

  // --- Notes board (GAP-16/61): add, edit (GAP-108), pin, delete. ---

  server.registerTool(
    "list_notes",
    {
      title: "List the household notes",
      description:
        "The household's notes board: pinned notes first, then newest first, each with its author's name (null once they've left) and whether you wrote it.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household, userId } = await requireHousehold();
        const notes = await prisma.householdNote.findMany({
          where: { householdId: household.id },
          // The board's own order (src/app/dashboard/household/page.tsx).
          orderBy: [{ pinnedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
          select: {
            id: true,
            body: true,
            createdAt: true,
            pinnedAt: true,
            authorMember: { select: { userId: true, user: { select: { displayName: true } } } },
          },
        });
        return toolOk(
          notes.map((note) => ({
            id: note.id,
            body: note.body,
            pinned: note.pinnedAt !== null,
            author: note.authorMember?.user.displayName ?? null,
            isYours: note.authorMember?.userId === userId,
            createdAt: note.createdAt.toISOString(),
          })),
        );
      }),
  );

  server.registerTool(
    "add_note",
    {
      title: "Add a note to the board",
      description: "Posts a note on the household's notes board, as you. Use update_note to change its text later.",
      inputSchema: { body: z.string().min(1) },
    },
    ({ body }) =>
      runTool(async () => {
        const result = await createNoteAction({}, toFormData({ body }));
        if (result.error) return toolError(result.error);
        // The action doesn't return the new row; it's this household's
        // newest note with the same text, as the action stored it.
        const { household } = await requireHousehold();
        const note = await prisma.householdNote.findFirst({
          where: { householdId: household.id, body: normalizeNoteBody(body) },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        return toolOk({ ok: true, id: note?.id ?? null });
      }),
  );

  server.registerTool(
    "update_note",
    {
      title: "Edit a note",
      description:
        "Replaces a note's text with body; send the whole text, not just the change. Any member may edit any note, and its author, date and pin stay as they are.",
      inputSchema: { noteId: z.string(), body: z.string().min(1) },
    },
    // The action itself answers with an error when there's no such note.
    ({ noteId, body }) => runTool(async () => fromActionResult(await updateNoteAction(noteId, {}, toFormData({ body })))),
  );

  server.registerTool(
    "set_note_pinned",
    {
      title: "Pin or unpin a note",
      description: "Pins a note to the top of the board (pinned: true) or unpins it. Only a few notes can be pinned at once.",
      inputSchema: { noteId: z.string(), pinned: z.boolean() },
    },
    ({ noteId, pinned }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        // The action is a silent no-op for an unknown id; say so instead.
        const note = await prisma.householdNote.findFirst({
          where: { id: noteId, householdId: household.id },
          select: { id: true },
        });
        if (!note) return toolError("No such note.");
        return fromActionResult(await setNotePinnedAction(noteId, pinned), { ok: true, pinned });
      }),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description: "Deletes a note from the household's board (any member may delete any note).",
      inputSchema: { noteId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ noteId }) => runTool(async () => fromActionResult(await deleteNoteAction(noteId))),
  );

  // --- Calendar (GAP-35) ---

  server.registerTool(
    "list_events",
    {
      title: "List calendar events",
      description: `The household calendar's events from a date (YYYY-MM-DD, default today) for a number of days (default ${EVENT_LIST_DEFAULT_DAYS}, at most ${AGENDA_MAX_DAYS}), one row per occurrence with repeats expanded, oldest first. An event that lasts several days has a row for each, with the same firstDate and lastDate; lastDate is null for a one-day event. Times are HH:MM with no zone; none means all day. forMemberId is a memberId from get_household.`,
      inputSchema: {
        from: dateKey.optional(),
        days: z.number().int().min(1).max(AGENDA_MAX_DAYS).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    ({ from, days = EVENT_LIST_DEFAULT_DAYS }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const start = parseEventDate(from ?? (await todayKey()));
        if (!start) return toolError("Not a real date.");
        const first = eventDayNumber(start);
        const agenda = await loadUpcomingEvents(household.id, first, days, { checkAny: false });
        return toolOk({
          from: dayKey(start),
          to: dayKey(dayNumberToDate(first + days - 1)),
          events: agenda.days.flatMap((day) =>
            day.events.map((event) => ({
              eventId: event.id,
              title: event.title,
              date: day.key,
              startTime: event.startTime,
              endTime: event.endTime,
              notes: event.notes,
              forMemberId: event.forMemberId,
              repeats: event.recurrence,
              firstDate: dayKey(event.seriesDate),
              lastDate: event.endDate ? dayKey(event.endDate) : null,
              reminder: event.reminder,
            })),
          ),
        });
      }),
  );

  const eventFields = {
    lastDate: dateKey.nullable().optional(),
    startTime: timeKey.nullable().optional(),
    endTime: timeKey.nullable().optional(),
    notes: z.string().nullable().optional(),
    forMemberId: z.string().nullable().optional(),
    repeats: z.enum(["WEEKLY", "MONTHLY", "YEARLY"]).nullable().optional(),
    reminder: z.enum(["MORNING_OF", "DAY_BEFORE"]).nullable().optional(),
  };

  server.registerTool(
    "create_event",
    {
      title: "Add a calendar event",
      description:
        `Adds an event to the household calendar: a title and a date (YYYY-MM-DD), optionally a lastDate (YYYY-MM-DD, inclusive) for an all-day event that lasts several days (at most ${EVENT_MAX_DAYS}, with no time and no repeat), a start and end time (HH:MM, 24-hour; leave both out for all day), notes, who it's for (a memberId), a repeat (WEEKLY, MONTHLY, YEARLY) and a push reminder (MORNING_OF or DAY_BEFORE).`,
      inputSchema: { title: z.string().min(1), date: dateKey, ...eventFields },
    },
    (input) =>
      runTool(async () => {
        const result = await createEventAction(
          {},
          toFormData({
            title: input.title,
            date: input.date,
            endDate: input.lastDate,
            startTime: input.startTime,
            endTime: input.endTime,
            notes: input.notes,
            forMemberId: input.forMemberId,
            recurrence: input.repeats,
            reminder: input.reminder,
          }),
        );
        if (result.error) return toolError(result.error);
        // The action doesn't return the new row; it's the newest event with
        // this title on this date.
        const { household } = await requireHousehold();
        const event = await prisma.householdEvent.findFirst({
          where: { householdId: household.id, title: input.title.trim(), date: parseEventDate(input.date) ?? undefined },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        return toolOk({ ok: true, id: event?.id ?? null });
      }),
  );

  server.registerTool(
    "update_event",
    {
      title: "Edit a calendar event",
      description:
        "Changes a calendar event (the whole series, for a repeating one). Fields left out keep their value; send null to clear the lastDate (back to one day), a time, the notes, who it's for, the repeat or the reminder. Moving an event that lasts several days needs both date and lastDate.",
      inputSchema: { eventId: z.string(), title: z.string().min(1).optional(), date: dateKey.optional(), ...eventFields },
    },
    ({ eventId, ...changes }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const event = await prisma.householdEvent.findFirst({
          where: { id: eventId, householdId: household.id },
          select: eventSelect,
        });
        if (!event) return toolError("No such event.");
        const pick = <T,>(value: T | undefined, current: T) => (value === undefined ? current : value);
        // The edit sheet posts the whole form, so the fields the assistant
        // left out are sent as the event has them.
        const result = await updateEventAction(
          eventId,
          {},
          toFormData({
            title: changes.title ?? event.title,
            date: changes.date ?? dayKey(event.date),
            endDate: pick(changes.lastDate, event.endDate ? dayKey(event.endDate) : null),
            startTime: pick(changes.startTime, event.startTime),
            endTime: pick(changes.endTime, event.endTime),
            notes: pick(changes.notes, event.notes),
            forMemberId: pick(changes.forMemberId, event.forMemberId),
            recurrence: pick(changes.repeats, event.recurrence),
            reminder: pick(changes.reminder, event.reminder),
          }),
        );
        return fromActionResult(result);
      }),
  );

  server.registerTool(
    "delete_event",
    {
      title: "Delete a calendar event",
      description: "Deletes a calendar event; for a repeating one, every occurrence.",
      inputSchema: { eventId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ eventId }) => runTool(async () => fromActionResult(await deleteEventAction(eventId))),
  );

  // --- Notifications: the bell and the notification center ---

  server.registerTool(
    "list_notifications",
    {
      title: "List notifications",
      description:
        "The household's notifications, newest first (at most 200), each with its kind (outOfStock, expiringSoon, priceSpike, listCleared, putAwayReminder, mealNotLogged, tonightsDinner, taskDue), what it's about and whether it has been read. unreadOnly leaves the read ones out.",
      inputSchema: { unreadOnly: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ unreadOnly }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const items = await getNotificationHistory(household.id);
        return toolOk(
          items
            .filter((item) => !unreadOnly || item.dismissedAt === null)
            .map(({ createdAt, dismissedAt, ...item }) => ({
              ...item,
              read: dismissedAt !== null,
              createdAt: createdAt.toISOString(),
            })),
        );
      }),
  );

  server.registerTool(
    "mark_notification_read",
    {
      title: "Mark a notification as read",
      description: "Marks one notification as read, which clears it from the bell for the whole household.",
      inputSchema: { notificationId: z.string() },
    },
    ({ notificationId }) => runTool(async () => fromActionResult(await dismissNotificationAction(notificationId))),
  );

  server.registerTool(
    "mark_all_notifications_read",
    {
      title: "Mark all notifications as read",
      description: "Marks every unread notification as read, clearing the bell for the whole household.",
      inputSchema: {},
    },
    () => runTool(async () => fromActionResult(await dismissAllNotificationsAction())),
  );

  server.registerTool(
    "get_notification_preferences",
    {
      title: "Get your notification choices",
      description:
        "Which reminders you (not the household) get: tonightsDinner, tasksDue and eventReminders are morning pushes (they need push turned on for a device in the app), weeklyDigest is an email (it needs a verified email address, see emailVerified).",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const preferences = await readNotificationPreferences(await requireUserId());
        return preferences ? toolOk(preferences) : toolError("Something went wrong. Please try again.");
      }),
  );

  server.registerTool(
    "set_notification_preferences",
    {
      title: "Change your notification choices",
      description:
        "Turns your own reminders on or off: tonightsDinner, tasksDue, eventReminders (morning pushes) and weeklyDigest (an email). Fields left out are left as they are. Answers with the choices as they now are.",
      inputSchema: {
        tonightsDinner: z.boolean().optional(),
        tasksDue: z.boolean().optional(),
        eventReminders: z.boolean().optional(),
        weeklyDigest: z.boolean().optional(),
      },
    },
    (input) =>
      runTool(async () => {
        const userId = await requireUserId();
        const steps: [boolean | undefined, (enabled: boolean) => Promise<{ error?: string }>][] = [
          [input.tonightsDinner, setTonightsDinnerNudgeAction],
          [input.tasksDue, setTaskDueNudgeAction],
          [input.eventReminders, setEventReminderNudgeAction],
          [input.weeklyDigest, setWeeklyDigestEnabledAction],
        ];
        for (const [value, action] of steps) {
          if (value === undefined) continue;
          const result = await action(value);
          if (result.error) return toolError(result.error);
        }
        const preferences = await readNotificationPreferences(userId);
        return preferences ? toolOk(preferences) : toolError("Something went wrong. Please try again.");
      }),
  );

  // --- Household settings any member may change (the Household page) ---

  server.registerTool(
    "get_household_settings",
    {
      title: "Get the household settings",
      description: `The household settings any member may change: autoAddLowStockToList (put items that run low on the shopping list), acornStash (the chore game on Tasks), diet (tags every planned recipe must have) and weekdayThemes (a tag per weekday for "Fill empty days", or null). Tags are ${RECIPE_TAGS.join(", ")}.`,
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const settings = await readHouseholdSettings(household.id);
        return settings ? toolOk(settings) : toolError("Something went wrong. Please try again.");
      }),
  );

  server.registerTool(
    "update_household_settings",
    {
      title: "Change the household settings",
      description:
        "Changes the settings get_household_settings lists, for the whole household. Fields left out are left as they are; diet replaces the whole set; weekdayThemes changes only the days given (null clears a day). Answers with the settings as they now are.",
      inputSchema: {
        autoAddLowStockToList: z.boolean().optional(),
        acornStash: z.boolean().optional(),
        diet: z.array(recipeTag).optional(),
        weekdayThemes: z.object(Object.fromEntries(WEEKDAYS.map((day) => [day, recipeTag.nullable().optional()]))).optional(),
      },
    },
    (input) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const steps: (() => Promise<{ error?: string }>)[] = [];
        if (input.autoAddLowStockToList !== undefined) {
          steps.push(setAutoAddLowStockToListAction.bind(null, input.autoAddLowStockToList));
        }
        if (input.acornStash !== undefined) steps.push(setAcornStashEnabledAction.bind(null, input.acornStash));
        if (input.diet !== undefined) steps.push(setRequiredTagsAction.bind(null, input.diet));
        // One call per day, as the planner's day chips save: the action only
        // touches the day it's given, so a member changing another day at
        // the same time isn't undone.
        const themes = (input.weekdayThemes ?? {}) as Partial<Record<(typeof WEEKDAYS)[number], string | null>>;
        for (let day = 0; day < WEEKDAY_COUNT; day++) {
          const tag = themes[WEEKDAYS[day]];
          if (tag !== undefined) steps.push(setWeekdayTagAction.bind(null, day, tag));
        }
        for (const run of steps) {
          const result = await run();
          if (result.error) return toolError(result.error);
        }
        const settings = await readHouseholdSettings(household.id);
        return settings ? toolOk(settings) : toolError("Something went wrong. Please try again.");
      }),
  );
}
