import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { getTimeZone } from "@/lib/get-time-zone";
import { dayKey } from "@/lib/mcp/context";
import { fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import { getNextDueDate, isTaskOpen, isUpcoming } from "@/app/dashboard/tasks/recurrence";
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
} as const;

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
        "The household's tasks (chores) with who they're assigned to (a memberId, see get_household), whether each is open now, its due date and repeat interval in days. Done one-off tasks are left out unless includeDone is set.",
      inputSchema: { includeDone: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ includeDone }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const timeZone = await getTimeZone();
        const now = new Date();
        const tasks = await prisma.householdTask.findMany({
          where: { householdId: household.id },
          orderBy: { createdAt: "asc" },
          select: taskSelect,
        });
        const rows = tasks
          .map((task) => {
            const open = isTaskOpen(task, now, timeZone);
            return {
              id: task.id,
              title: task.title,
              notes: task.notes,
              assignedToMemberId: task.assignedToMemberId,
              takesTurns: task.rotationMemberIds.length > 0,
              repeatsEveryDays: task.recurrenceIntervalDays,
              open,
              upcoming: isUpcoming(task, now, timeZone),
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
        "Creates a task. Leave repeatsEveryDays out for a one-off (which can have a dueDate, YYYY-MM-DD); set it (7 = weekly) for a chore that comes back. assignedToMemberId is a memberId from get_household.",
      inputSchema: {
        title: z.string().min(1),
        notes: z.string().optional(),
        assignedToMemberId: z.string().optional(),
        repeatsEveryDays: z.number().int().min(1).max(366).optional(),
        dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      },
    },
    (input) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const before = new Date();
        const result = await createTaskAction(
          {},
          toFormData({
            title: input.title,
            notes: input.notes,
            assignedToMemberId: input.assignedToMemberId,
            recurrenceIntervalDays: input.repeatsEveryDays,
            dueDate: input.dueDate,
          }),
        );
        if (result.error) return toolError(result.error);
        const task = await prisma.householdTask.findFirst({
          where: { householdId: household.id, title: input.title.trim(), createdAt: { gte: before } },
          orderBy: { createdAt: "desc" },
          select: { id: true, title: true },
        });
        return toolOk({ ok: true, ...task });
      }),
  );

  server.registerTool(
    "update_task",
    {
      title: "Edit a household task",
      description:
        "Changes a task's title, notes, assignee, repeat interval or due date. Fields left out keep their value; send repeatsEveryDays null to make it a one-off, assignedToMemberId null to unassign.",
      inputSchema: {
        taskId: z.string(),
        title: z.string().min(1).optional(),
        notes: z.string().optional(),
        assignedToMemberId: z.string().nullable().optional(),
        repeatsEveryDays: z.number().int().min(1).max(366).nullable().optional(),
        dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      },
    },
    ({ taskId, ...changes }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const task = await prisma.householdTask.findFirst({
          where: { id: taskId, householdId: household.id },
          select: taskSelect,
        });
        if (!task) return toolError("No such task.");
        const pick = <T,>(value: T | undefined, current: T) => (value === undefined ? current : value);
        const repeats = pick(changes.repeatsEveryDays, task.recurrenceIntervalDays);
        // Fields the assistant left out keep the task's own values; the
        // rotation and "uses up" item are left alone (turning the repeat off
        // ends a rotation, as in the edit sheet).
        const result = await updateTaskAction(taskId, {
          title: changes.title,
          notes: changes.notes,
          assignedToMemberId: pick(changes.assignedToMemberId, task.assignedToMemberId),
          recurrenceIntervalDays: repeats,
          dueDate: pick(changes.dueDate, dayKey(task.dueDate)),
          rotationMemberIds: repeats === null ? [] : task.rotationMemberIds,
        });
        return fromActionResult(result);
      }),
  );

  server.registerTool(
    "set_task_done",
    {
      title: "Complete or reopen a task",
      description:
        "Marks a task done (done: true), like ticking it in the app, or reopens one done by mistake (done: false). For a repeating chore, done means done for this round.",
      inputSchema: { taskId: z.string(), done: z.boolean() },
    },
    ({ taskId, done }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const task = await prisma.householdTask.findFirst({
          where: { id: taskId, householdId: household.id },
          select: taskSelect,
        });
        if (!task) return toolError("No such task.");
        // The action toggles; only call it when the state has to change.
        const completes = tickCompletes(task, new Date(), await getTimeZone());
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
