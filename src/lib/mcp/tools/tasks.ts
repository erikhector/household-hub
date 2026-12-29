import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { getTimeZone } from "@/lib/get-time-zone";
import { dayKey } from "@/lib/mcp/context";
import { fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import {
  getNextDueDate,
  isClosedBySkipOnly,
  isTaskOpen,
  isUpcoming,
  keepsWeekday,
  localWeekday,
} from "@/app/dashboard/tasks/recurrence";
import { MIN_ROTATION_MEMBERS, activeRotationMembers } from "@/lib/task-rotation";
import {
  createTaskAction,
  deleteTaskAction,
  skipTaskAction,
  toggleTaskCompletedAction,
  updateTaskAction,
} from "@/app/dashboard/tasks/actions";

// MCP-1: household task (chore) tools. Completing goes through the same
// toggle the task list uses, so rotations, "uses up" pantry items and the
// Acorn stash all count it.

const taskSelect = {
  id: true,
  title: true,
  notes: true,
  completedAt: true,
  recurrenceIntervalDays: true,
  recurrenceAnchorAt: true,
  skippedUntil: true,
  createdAt: true,
  dueDate: true,
  assignedToMemberId: true,
  rotationMemberIds: true,
  consumesItemId: true,
  consumesQuantity: true,
} as const;

// GAP-110: weekdays by name, since a bare number leaves an assistant guessing
// which day a week starts on. In localWeekday's order (0 Sunday … 6 Saturday).
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

const weekdayInput = z.enum(WEEKDAYS);
const turnMemberIdsInput = z.array(z.string().min(1));
// An empty id would reach createTaskAction as "no item", dropping the amount.
const usesUpItemIdInput = z.string().min(1);
const usesUpQuantityInput = z.number().positive();

// The actions ignore both of these silently, so the tools say so instead.
const WEEKDAY_NEEDS_WEEKS = "A weekday needs a repeat of whole weeks (repeatsEveryDays 7, 14, 21, …).";
const QUANTITY_NEEDS_ITEM = "usesUpQuantity needs a pantry item: send usesUpItemId too.";

/** The weekday a whole-weeks repeat falls on, as the task form shows it, else null. */
function currentWeekday(
  task: { recurrenceIntervalDays: number | null; recurrenceAnchorAt: Date | null; createdAt: Date },
  timeZone: string,
): number | null {
  if (!keepsWeekday(task.recurrenceIntervalDays)) return null;
  return localWeekday(task.recurrenceAnchorAt ?? task.createdAt, timeZone);
}

async function householdMemberIds(householdId: string): Promise<string[]> {
  const members = await prisma.householdMember.findMany({ where: { householdId }, select: { id: true } });
  return members.map((member) => member.id);
}

function findTask(taskId: string, householdId: string) {
  return prisma.householdTask.findFirst({ where: { id: taskId, householdId }, select: taskSelect });
}

/** Whether ticking the task now completes it (as opposed to reopening it). */
function tickCompletes(
  task: Parameters<typeof isTaskOpen>[0],
  now: Date,
  timeZone: string,
): boolean {
  return isTaskOpen(task, now, timeZone) || isUpcoming(task, now, timeZone);
}

export function registerTaskTools(server: McpServer) {
  server.registerTool(
    "list_tasks",
    {
      title: "List household tasks",
      description:
        "The household's tasks (chores) with who they're assigned to (a memberId, see get_household), whether each is open now, its due date and repeat interval in days. turnMemberIds is who takes turns, in order; weekday is the day a repeat of whole weeks falls on; usesUpItemId and usesUpQuantity are the pantry item a tick takes off the shelf and how much, in the item's own unit. skippedUntil is set while a repeating task is skipped (closed until then without being done), else null. Done one-off tasks are left out unless includeDone is set.",
      inputSchema: { includeDone: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ includeDone }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const timeZone = await getTimeZone();
        const now = new Date();
        const [tasks, memberIds] = await Promise.all([
          prisma.householdTask.findMany({
            where: { householdId: household.id },
            orderBy: { createdAt: "asc" },
            select: { ...taskSelect, consumesItem: { select: { name: true } } },
          }),
          householdMemberIds(household.id),
        ]);
        const rows = tasks
          .map((task) => {
            const open = isTaskOpen(task, now, timeZone);
            const weekday = currentWeekday(task, timeZone);
            return {
              id: task.id,
              title: task.title,
              notes: task.notes,
              assignedToMemberId: task.assignedToMemberId,
              takesTurns: task.rotationMemberIds.length > 0,
              turnMemberIds: activeRotationMembers(task.rotationMemberIds, memberIds),
              repeatsEveryDays: task.recurrenceIntervalDays,
              weekday: weekday === null ? null : WEEKDAYS[weekday],
              usesUpItemId: task.consumesItemId,
              usesUpItemName: task.consumesItem?.name ?? null,
              // Deleting the item clears only the link, so its amount can linger.
              usesUpQuantity: task.consumesItemId === null ? null : task.consumesQuantity,
              open,
              upcoming: isUpcoming(task, now, timeZone),
              // A skip that has run out stays stored until the next tick.
              skippedUntil: task.skippedUntil && task.skippedUntil > now ? task.skippedUntil.toISOString() : null,
              due: dayKey(task.dueDate ?? getNextDueDate(task, timeZone)),
              lastDoneAt: task.completedAt?.toISOString() ?? null,
            };
          })
          .filter((row) => includeDone || row.open || row.upcoming || row.repeatsEveryDays !== null);
        return toolOk(rows);
      }),
  );

  server.registerTool(
    "create_task",
    {
      title: "Create a household task",
      description:
        "Creates a task. Leave repeatsEveryDays out for a one-off (which can have a dueDate, YYYY-MM-DD); set it (7 = weekly) for a chore that comes back. assignedToMemberId is a memberId from get_household. For a chore that comes back, turnMemberIds (two or more memberIds, in order) makes them take turns, starting with the assignee or else the first; weekday sets its day when it repeats in whole weeks (7, 14, …), today's otherwise. usesUpItemId (from list_inventory) with usesUpQuantity, in the item's own unit, takes that much off the pantry item each time the task is done.",
      inputSchema: {
        title: z.string().min(1),
        notes: z.string().optional(),
        assignedToMemberId: z.string().optional(),
        repeatsEveryDays: z.number().int().min(1).max(366).optional(),
        dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        turnMemberIds: turnMemberIdsInput.optional(),
        weekday: weekdayInput.optional(),
        usesUpItemId: usesUpItemIdInput.optional(),
        usesUpQuantity: usesUpQuantityInput.optional(),
      },
    },
    (input) =>
      runTool(async () => {
        if (input.weekday !== undefined && !keepsWeekday(input.repeatsEveryDays ?? null)) {
          return toolError(WEEKDAY_NEEDS_WEEKS);
        }
        if (input.usesUpQuantity !== undefined && input.usesUpItemId === undefined) {
          return toolError(QUANTITY_NEEDS_ITEM);
        }
        const result = await createTaskAction(
          {},
          toFormData({
            title: input.title,
            notes: input.notes,
            assignedToMemberId: input.assignedToMemberId,
            recurrenceIntervalDays: input.repeatsEveryDays,
            dueDate: input.dueDate,
            rotationMemberIds: input.turnMemberIds,
            recurrenceWeekday: input.weekday && WEEKDAYS.indexOf(input.weekday),
            consumesItemId: input.usesUpItemId,
            consumesQuantity: input.usesUpQuantity,
          }),
        );
        return fromActionResult(result, { ok: true, id: result.createdId ?? null, title: input.title.trim() });
      }),
  );

  server.registerTool(
    "update_task",
    {
      title: "Edit a household task",
      description:
        "Changes a task's title, notes, assignee, repeat interval, weekday, due date, who takes turns or the pantry item it uses up. Fields left out keep their value; send repeatsEveryDays null to make it a one-off (which also ends its turns), assignedToMemberId null to unassign, turnMemberIds [] to stop taking turns, usesUpItemId null to stop using up the item. turnMemberIds replaces the whole order (two or more memberIds) and needs a repeat; weekday needs a repeat of whole weeks (7, 14, …). usesUpQuantity alone changes the amount of the item already linked, in the item's own unit; send it along when linking a new item.",
      inputSchema: {
        taskId: z.string(),
        title: z.string().min(1).optional(),
        notes: z.string().optional(),
        assignedToMemberId: z.string().nullable().optional(),
        repeatsEveryDays: z.number().int().min(1).max(366).nullable().optional(),
        dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        turnMemberIds: turnMemberIdsInput.optional(),
        weekday: weekdayInput.optional(),
        usesUpItemId: usesUpItemIdInput.nullable().optional(),
        usesUpQuantity: usesUpQuantityInput.optional(),
      },
    },
    ({ taskId, ...changes }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const task = await findTask(taskId, household.id);
        if (!task) return toolError("No such task.");
        const pick = <T,>(value: T | undefined, current: T) => (value === undefined ? current : value);
        const repeats = pick(changes.repeatsEveryDays, task.recurrenceIntervalDays);
        if (changes.weekday !== undefined && !keepsWeekday(repeats)) return toolError(WEEKDAY_NEEDS_WEEKS);
        const usesUpItemId = pick(changes.usesUpItemId, task.consumesItemId);
        if (changes.usesUpQuantity !== undefined && usesUpItemId === null) return toolError(QUANTITY_NEEDS_ITEM);

        // Turns left out keep the stored order, minus anyone who has left the
        // household (the action refuses their id, even for a rename) and gone
        // altogether when that leaves one person, as in the edit sheet.
        // Ending the repeat ends them too; turns sent along with that go to
        // the action, which refuses them.
        let turnMemberIds = changes.turnMemberIds;
        if (turnMemberIds === undefined) {
          const active =
            repeats === null || task.rotationMemberIds.length === 0
              ? []
              : activeRotationMembers(task.rotationMemberIds, await householdMemberIds(household.id));
          turnMemberIds = active.length >= MIN_ROTATION_MEMBERS ? active : [];
        }
        // The assignee is whose turn it is, so one who isn't in a new order
        // makes way for its first person, unless the assistant named someone.
        const keepsAssignee =
          turnMemberIds.length === 0 ||
          (task.assignedToMemberId !== null && turnMemberIds.includes(task.assignedToMemberId));
        const assignedToMemberId = pick(
          changes.assignedToMemberId,
          keepsAssignee ? task.assignedToMemberId : turnMemberIds[0],
        );

        // A new interval without a weekday would re-anchor the chore on
        // today's, so one that stays in whole weeks sends the day it has.
        let weekday: number | null | undefined;
        if (changes.weekday !== undefined) {
          weekday = WEEKDAYS.indexOf(changes.weekday);
        } else if (repeats !== task.recurrenceIntervalDays && keepsWeekday(repeats)) {
          weekday = currentWeekday(task, await getTimeZone());
        }

        // Left out entirely, "Uses up" isn't sent, which the action leaves
        // alone. With only the item or only the amount, the other keeps its
        // value; an amount left behind by a deleted item doesn't count.
        const usesUp =
          changes.usesUpItemId === undefined && changes.usesUpQuantity === undefined
            ? {}
            : {
                consumesItemId: usesUpItemId,
                consumesQuantity:
                  usesUpItemId === null
                    ? null
                    : pick(changes.usesUpQuantity, task.consumesItemId === null ? null : task.consumesQuantity),
              };

        const result = await updateTaskAction(taskId, {
          title: changes.title,
          notes: changes.notes,
          assignedToMemberId,
          recurrenceIntervalDays: repeats,
          recurrenceWeekday: weekday,
          dueDate: pick(changes.dueDate, dayKey(task.dueDate)),
          rotationMemberIds: turnMemberIds,
          ...usesUp,
        });
        return fromActionResult(result);
      }),
  );

  server.registerTool(
    "set_task_done",
    {
      title: "Complete or reopen a task",
      description:
        "Marks a task done (done: true), like ticking it in the app, or reopens one done by mistake (done: false). For a repeating chore, done means done for this round; a skipped one can be marked done too, and done: false ends its skip.",
      inputSchema: { taskId: z.string(), done: z.boolean() },
    },
    ({ taskId, done }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const timeZone = await getTimeZone();
        let task = await findTask(taskId, household.id);
        if (!task) return toolError("No such task.");
        // MAINT-143: a skipped chore is closed but not done, and a toggle on
        // it only lifts the skip, so completing it takes a second one. Read
        // again in between: someone else may have ticked it by then, and the
        // second toggle would undo that.
        if (done && isClosedBySkipOnly(task, new Date(), timeZone)) {
          const lifted = await toggleTaskCompletedAction(taskId);
          if (lifted.error) return fromActionResult(lifted);
          task = await findTask(taskId, household.id);
          if (!task) return toolError("No such task.");
        }
        // The action toggles; only call it when the state has to change.
        const completes = tickCompletes(task, new Date(), timeZone);
        if (completes !== done) return toolOk({ ok: true, done });
        const result = await toggleTaskCompletedAction(taskId);
        return fromActionResult(result, { ok: true, done, usedFromPantry: result.used ?? null });
      }),
  );

  server.registerTool(
    "skip_task",
    {
      title: "Skip a repeating task this time",
      description: "Skips this round of a repeating task without counting it as done.",
      inputSchema: { taskId: z.string() },
    },
    ({ taskId }) => runTool(async () => fromActionResult(await skipTaskAction(taskId))),
  );

  server.registerTool(
    "delete_task",
    {
      title: "Delete a task",
      description: "Deletes a household task.",
      inputSchema: { taskId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ taskId }) => runTool(async () => fromActionResult(await deleteTaskAction(taskId))),
  );
}
