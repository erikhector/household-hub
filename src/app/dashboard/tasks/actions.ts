"use server";

// Household Tasks v1 (see docs/archive/JOY_GAP_BACKLOG.md item 6a) — a shared task list for
// adult household co-managers. Every action follows the household-scoping
// convention used throughout the app (requireHousehold() first, every
// query/mutation filtered by householdId, never trust a client-supplied
// member/task id without checking it belongs to this household).

import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import type { ActionState } from "@/lib/actions/auth";
import { fail, toFriendlyError, v, zodFail } from "@/lib/actions/errors";
import { getTimeZone } from "@/lib/get-time-zone";
import {
  anchorForWeekday,
  isClosedBySkipOnly,
  isTaskOpen,
  isUpcoming,
  keepsWeekday,
  localWeekday,
  skippedUntilFor,
} from "@/app/dashboard/tasks/recurrence";
import { parseDueDateInput } from "@/app/dashboard/tasks/task-due";
import { consumeTaskItem, restoreTaskItem, type TaskItemUse } from "@/app/dashboard/tasks/task-item-use";
import { INTERACTIVE_TX_OPTIONS } from "@/lib/db-transaction";
import { TASK_UNDO_WINDOW_MS } from "@/lib/tasks/undo-window";
import { revalidateAutoAdded, type AutoAddedItem } from "@/lib/shopping/default-list";
import {
  MAX_ROTATION_MEMBERS,
  MIN_ROTATION_MEMBERS,
  isRotating,
  nextAssigneeInRotation,
} from "@/lib/task-rotation";
import { normalizeDecimal } from "@/lib/decimal-input";
import { invalidateHome } from "@/lib/household-cache";

// GAP-84: up to a year. 366 rather than 365 leaves room for a leap year,
// though the dialog's longest preset is 365 (recurrence-label.ts).
const recurrenceIntervalDaysSchema = z.coerce
  .number()
  .int(v("repeatWhole"))
  .min(1, v("repeatMin"))
  .max(366, v("repeatMax"))
  .nullable()
  .optional();

// Weekly days: the weekday (0 Sunday … 6 Saturday) a whole-weeks repeat
// falls on. Only used alongside such an interval (see anchorFor); missing
// keeps the old "the day it was saved" anchor.
const recurrenceWeekdaySchema = z.coerce.number().int().min(0).max(6).nullable().optional();

/**
 * The anchor for a repeat being saved now: for a whole-weeks interval with a
 * weekday sent, the next such day for a task never done (so it waits until
 * then), or for a task that has been the latest one on or before its last
 * tick (so that tick still counts, whatever day the edit is made; see
 * "Weekly days" in recurrence.ts). Else today (UX-144).
 */
function anchorFor(
  recurrenceIntervalDays: number,
  weekday: number | null | undefined,
  lastDoneAt: Date | null,
  now: Date,
  timeZone: string,
): Date {
  if (weekday == null || !keepsWeekday(recurrenceIntervalDays)) return now;
  return lastDoneAt === null
    ? anchorForWeekday(weekday, now, timeZone, "next")
    : anchorForWeekday(weekday, lastDoneAt, timeZone, "latest");
}

// UX-133: an optional due day, sent as the date field's `YYYY-MM-DD`. Empty
// or missing means no date. Only a one-off keeps it (see dueDateFor).
const dueDateSchema = z
  .string()
  .trim()
  .refine((value) => value === "" || parseDueDateInput(value) !== null, v("dueDateInvalid"))
  .nullable()
  .optional();

/** The `dueDate` column value for a parsed form value: null for no date, and for a repeating task (its due day is derived, not stored). */
function dueDateFor(value: string | null | undefined, recurrenceIntervalDays: number | null): Date | null {
  if (!value || recurrenceIntervalDays !== null) return null;
  return parseDueDateInput(value);
}

// GAP-73: free-text detail on a task. Browsers send a textarea's line breaks
// as CRLF, so they are normalised first; the text is trimmed and cut at the
// cap (the form's maxLength already stops typing there, so this only guards a
// forged call). Empty or missing means no note: `undefined` leaves an
// existing note alone on edit, `null`/"" clears it.
const TASK_NOTES_MAX_LENGTH = 500;
const notesSchema = z
  .string()
  .nullable()
  .optional()
  .transform((value) => (value == null ? value : value.replace(/\r\n?/g, "\n").trim().slice(0, TASK_NOTES_MAX_LENGTH).trim()));

// GAP-38: the ordered "take turns" list. Empty means no rotation. Shape is
// checked here; the cross-field rules (needs a repeat, needs ≥2 people,
// everyone must belong to this household) live in resolveTaskAssignment
// below because they need the other fields and a DB lookup.
const rotationMemberIdsSchema = z
  .array(z.string().trim().min(1))
  .max(MAX_ROTATION_MEMBERS, `Up to ${MAX_ROTATION_MEMBERS} people can take turns`)
  .refine((ids) => new Set(ids).size === ids.length, v("eachPersonOnce"))
  .default([]);

// GAP-87: "Uses up", the pantry item a tick takes off and how much of it, in
// the item's own unit. Opt-in: no item means none. A picked item needs an
// amount above 0; the form starts it at 1. Rounded to the 2 decimals the
// item's quantity keeps.
const consumesItemIdSchema = z.string().trim().min(1).nullable().optional();
const consumesQuantitySchema = z.coerce
  .number()
  .positive(v("quantityPositive"))
  .max(1_000_000, v("invalidInput"))
  .transform((value) => Math.round(value * 100) / 100)
  .refine((value) => value > 0, v("quantityPositive"))
  .nullable()
  .optional();

const createTaskSchema = z.object({
  title: z.string().trim().min(1, v("titleRequired")).max(120, v("titleTooLong")),
  notes: notesSchema,
  assignedToMemberId: z.string().trim().min(1).optional(),
  recurrenceIntervalDays: recurrenceIntervalDaysSchema,
  recurrenceWeekday: recurrenceWeekdaySchema,
  dueDate: dueDateSchema,
  rotationMemberIds: rotationMemberIdsSchema,
  consumesItemId: consumesItemIdSchema,
  consumesQuantity: consumesQuantitySchema,
});

const updateTaskSchema = z.object({
  // UX-24: the edit dialog can rename a task. Optional so a caller that only
  // reassigns or re-repeats leaves the title alone.
  title: createTaskSchema.shape.title.optional(),
  notes: notesSchema,
  assignedToMemberId: z.string().trim().min(1).nullable(),
  recurrenceIntervalDays: recurrenceIntervalDaysSchema,
  recurrenceWeekday: recurrenceWeekdaySchema,
  dueDate: dueDateSchema,
  rotationMemberIds: rotationMemberIdsSchema,
  consumesItemId: consumesItemIdSchema,
  consumesQuantity: consumesQuantitySchema,
});

/**
 * GAP-87: the "Uses up" columns for a parsed form. The item id comes from
 * the client, so it's re-checked to belong to the session household; no
 * item clears both columns. `undefined` (an edit caller that didn't send the
 * field) leaves the link alone.
 */
async function resolveConsumesItem(
  householdId: string,
  itemId: string | null | undefined,
  quantity: number | null | undefined,
): Promise<{ error: string } | { data: { consumesItemId?: string | null; consumesQuantity?: number | null } }> {
  if (itemId === undefined) return { data: {} };
  if (itemId === null) return { data: { consumesItemId: null, consumesQuantity: null } };
  if (quantity == null) return await fail("quantityPositive");
  const item = await prisma.inventoryItem.findFirst({
    where: { id: itemId, householdId },
    select: { id: true },
  });
  if (!item) return await fail("itemNotFound");
  return { data: { consumesItemId: item.id, consumesQuantity: quantity } };
}

type TaskAssignment = {
  assignedToMemberId: string | null;
  recurrenceIntervalDays: number | null;
  rotationMemberIds: string[];
  rotationPreviousAssigneeId: string | null;
};

/**
 * Shared by create and update: validates the assignee and the rotation
 * against the session household and returns the fields to write. Every
 * member id comes from the client, so each one is checked to belong to
 * `householdId` — never trusted as-is.
 *
 * With a rotation, the assignee is "whose turn it is now", so it must be one
 * of the people taking turns (defaulting to the first of them when left
 * unassigned). `rotationPreviousAssigneeId` is reset to that same explicit
 * choice, so un-completing after an edit restores what was just saved rather
 * than whoever had the task before the edit (see toggleTaskCompletedAction).
 */
async function resolveTaskAssignment(
  householdId: string,
  input: { assignedToMemberId: string | null; recurrenceIntervalDays: number | null; rotationMemberIds: string[] },
): Promise<{ error: string } | { data: TaskAssignment }> {
  const { recurrenceIntervalDays, rotationMemberIds } = input;
  let assignedToMemberId = input.assignedToMemberId;

  if (rotationMemberIds.length > 0) {
    if (recurrenceIntervalDays === null) return await fail("onlyRepeatingTurns");
    if (rotationMemberIds.length < MIN_ROTATION_MEMBERS) {
      return await fail("pickTwoPeople");
    }
    const found = await prisma.householdMember.findMany({
      where: { id: { in: rotationMemberIds }, householdId },
      select: { id: true },
    });
    if (found.length !== rotationMemberIds.length) return await fail("memberNotFound");

    if (assignedToMemberId === null) {
      assignedToMemberId = rotationMemberIds[0];
    } else if (!rotationMemberIds.includes(assignedToMemberId)) {
      return await fail("assigneeMustTakeTurns");
    }
  }

  if (assignedToMemberId) {
    const member = await prisma.householdMember.findFirst({
      where: { id: assignedToMemberId, householdId },
      select: { id: true },
    });
    if (!member) return await fail("memberNotFound");
    assignedToMemberId = member.id;
  }

  return {
    data: {
      assignedToMemberId,
      recurrenceIntervalDays,
      rotationMemberIds,
      rotationPreviousAssigneeId: rotationMemberIds.length > 0 ? assignedToMemberId : null,
    },
  };
}

export async function createTaskAction(
  _prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { household } = await requireHousehold();

  const parsed = createTaskSchema.safeParse({
    title: formData.get("title"),
    notes: formData.get("notes") ?? undefined,
    assignedToMemberId: formData.get("assignedToMemberId") || undefined,
    recurrenceIntervalDays: formData.get("recurrenceIntervalDays") || undefined,
    recurrenceWeekday: formData.get("recurrenceWeekday") || undefined,
    dueDate: formData.get("dueDate") || undefined,
    // One hidden input per person, in turn order — getAll keeps that order.
    rotationMemberIds: formData.getAll("rotationMemberIds"),
    // GAP-87: both only sent while an item is picked.
    consumesItemId: formData.get("consumesItemId") || null,
    consumesQuantity: normalizeDecimal(formData.get("consumesQuantity") || null),
  });
  if (!parsed.success) {
    return await zodFail(parsed.error);
  }

  const resolved = await resolveTaskAssignment(household.id, {
    assignedToMemberId: parsed.data.assignedToMemberId ?? null,
    recurrenceIntervalDays: parsed.data.recurrenceIntervalDays ?? null,
    rotationMemberIds: parsed.data.rotationMemberIds,
  });
  if ("error" in resolved) return { error: resolved.error };
  const consumes = await resolveConsumesItem(
    household.id,
    parsed.data.consumesItemId ?? undefined,
    parsed.data.consumesQuantity,
  );
  if ("error" in consumes) return { error: consumes.error };
  const interval = resolved.data.recurrenceIntervalDays;
  const timeZone = await getTimeZone();

  let createdId: string;
  try {
    ({ id: createdId } = await prisma.householdTask.create({
      data: {
        householdId: household.id,
        title: parsed.data.title,
        notes: parsed.data.notes || null,
        ...resolved.data,
        dueDate: dueDateFor(parsed.data.dueDate, resolved.data.recurrenceIntervalDays),
        ...consumes.data,
        // UX-144: a repeating task's anchor day starts as the day it is made,
        // or the next chosen weekday, before which it stays upcoming.
        recurrenceAnchorAt:
          interval === null ? null : anchorFor(interval, parsed.data.recurrenceWeekday, null, new Date(), timeZone),
      },
    }));
  } catch (error) {
    return toFriendlyError(error);
  }

  invalidateHome(household.id);
  revalidatePath("/dashboard/tasks");
  // MCP-1: the create_task tool answers with the new task's id.
  return { createdId };
}

export async function updateTaskAction(
  taskId: string,
  input: {
    title?: string;
    notes?: string | null;
    assignedToMemberId: string | null;
    recurrenceIntervalDays: number | null;
    /** The weekday (0 Sunday … 6 Saturday) a whole-weeks repeat falls on; omitted keeps the anchor rule of UX-144. */
    recurrenceWeekday?: number | null;
    dueDate?: string | null;
    rotationMemberIds: string[];
    /** GAP-87: the "Uses up" item, null for none; omitted leaves it alone. */
    consumesItemId?: string | null;
    consumesQuantity?: number | null;
  },
): Promise<ActionState> {
  const { household } = await requireHousehold();

  const task = await prisma.householdTask.findFirst({
    where: { id: taskId, householdId: household.id },
    select: {
      id: true,
      recurrenceIntervalDays: true,
      recurrenceAnchorAt: true,
      createdAt: true,
      completedAt: true,
      skippedUntil: true,
    },
  });
  if (!task) return await fail("taskNotFound");

  const parsed = updateTaskSchema.safeParse(input);
  if (!parsed.success) {
    return await zodFail(parsed.error);
  }

  const resolved = await resolveTaskAssignment(household.id, {
    assignedToMemberId: parsed.data.assignedToMemberId,
    recurrenceIntervalDays: parsed.data.recurrenceIntervalDays ?? null,
    rotationMemberIds: parsed.data.rotationMemberIds,
  });
  if ("error" in resolved) return { error: resolved.error };
  const consumes = await resolveConsumesItem(household.id, parsed.data.consumesItemId, parsed.data.consumesQuantity);
  if ("error" in consumes) return { error: consumes.error };

  // UX-144: editing the interval re-anchors the schedule on today, or on the
  // next chosen weekday. Picking another weekday for the same interval moves
  // the anchor too; saving the same interval and day leaves it alone, and
  // dropping the repeat clears it.
  const interval = resolved.data.recurrenceIntervalDays;
  const weekday = parsed.data.recurrenceWeekday;
  const timeZone = await getTimeZone();
  const now = new Date();
  const intervalChanged = interval !== (task.recurrenceIntervalDays ?? null);
  const weekdayChanged =
    interval !== null &&
    keepsWeekday(interval) &&
    weekday != null &&
    weekday !== localWeekday(task.recurrenceAnchorAt ?? task.createdAt, timeZone);

  try {
    await prisma.householdTask.update({
      where: { id: task.id },
      data: {
        ...resolved.data,
        ...consumes.data,
        dueDate: dueDateFor(parsed.data.dueDate, resolved.data.recurrenceIntervalDays),
        ...(parsed.data.title !== undefined && { title: parsed.data.title }),
        ...(parsed.data.notes !== undefined && { notes: parsed.data.notes || null }),
        ...(interval === null
          ? // GAP-60: a one-off has no schedule to skip, so a leftover skip goes too.
            { recurrenceAnchorAt: null, skippedUntil: null }
          : (intervalChanged || weekdayChanged) && {
              recurrenceAnchorAt: anchorFor(interval, weekday, task.completedAt ?? null, now, timeZone),
              // A skip that has run out belonged to the old schedule. Left
              // behind, it would stand in as a never-done task's due day and
              // show it overdue before the new one starts.
              ...(task.skippedUntil != null && task.skippedUntil <= now && { skippedUntil: null }),
            }),
      },
    });
  } catch (error) {
    return toFriendlyError(error);
  }

  invalidateHome(household.id);
  revalidatePath("/dashboard/tasks");
  return {};
}

// GAP-87: `used` is set when the tick took a linked pantry item off the
// shelf, for the toast to name it.
export async function toggleTaskCompletedAction(
  taskId: string,
): Promise<ActionState & { used?: TaskItemUse; earnedAcorn?: true }> {
  const { household, userId } = await requireHousehold();

  const task = await prisma.householdTask.findFirst({
    where: { id: taskId, householdId: household.id },
    select: {
      id: true,
      completedAt: true,
      completedByMemberId: true,
      previousCompletedAt: true,
      previousCompletedByMemberId: true,
      recurrenceIntervalDays: true,
      recurrenceAnchorAt: true,
      skippedUntil: true,
      createdAt: true,
      assignedToMemberId: true,
      rotationMemberIds: true,
      rotationPreviousAssigneeId: true,
      consumesItemId: true,
      consumesQuantity: true,
    },
  });
  if (!task) return await fail("taskNotFound");

  const now = new Date();
  const timeZone = await getTimeZone();
  // Weekly days: an upcoming task (never done, its first day still ahead) is
  // closed but not done, so a tick completes it early rather than reopening.
  const nextCompleted = isTaskOpen(task, now, timeZone) || isUpcoming(task, now, timeZone);
  const rotating = isRotating(task);
  // Compare-and-set: the completion and rotating-undo writes below only
  // apply if the task still has the `completedAt` read above. Without it,
  // two members ticking the same rotating task at once (or one double-tap)
  // would both see it open and advance the turn twice, skipping someone.
  // A write that matches nothing means someone else already toggled it, so
  // it's treated as a no-op success rather than an error — the revalidate
  // below still refreshes the caller's stale view.
  // GAP-60: `skippedUntil` is part of the same read, for the same reason.
  const unchangedSinceRead = {
    id: task.id,
    householdId: household.id,
    completedAt: task.completedAt,
    skippedUntil: task.skippedUntil,
  };
  // GAP-87: what the linked pantry item did, set only by a write that matched.
  let used: TaskItemUse | null = null;
  let autoAdded: AutoAddedItem | null = null;
  let stockMoved = false;
  // Acorn stash: whether this tick earned an acorn, so the Tasks page drops
  // one on the pile only for a tick that really added to it.
  let earnedAcorn = false;

  try {
    if (nextCompleted) {
      const member = await prisma.householdMember.findFirst({
        where: { householdId: household.id, userId },
        select: { id: true },
      });
      // GAP-38: a rotating task passes to the next person the moment it's
      // done, not when it reopens. Reopening is derived lazily at read time
      // (recurrence.ts) and never writes, so this is the only write there
      // is — and it means the next person sees it on their dashboard's "my
      // tasks" as soon as it's theirs. The turn advances from the
      // *assignee*, not the completer: helping out on someone else's turn
      // doesn't reorder the rotation.
      let rotationData = {};
      if (rotating) {
        const members = await prisma.householdMember.findMany({
          where: { householdId: household.id },
          select: { id: true },
        });
        rotationData = {
          assignedToMemberId: nextAssigneeInRotation({
            rotation: task.rotationMemberIds,
            currentAssigneeId: task.assignedToMemberId,
            activeMemberIds: members.map((m) => m.id),
          }),
          rotationPreviousAssigneeId: task.assignedToMemberId,
        };
      }
      ({ used, autoAdded } = await prisma.$transaction(async (tx) => {
        const { count } = await tx.householdTask.updateMany({
          where: unchangedSinceRead,
          data: {
            completedAt: now,
            completedByMemberId: member?.id ?? null,
            // UX-102: park the completion this tick overwrites (null for a
            // never-done task) so un-ticking can put it back.
            previousCompletedAt: task.completedAt,
            previousCompletedByMemberId: task.completedByMemberId,
            // GAP-60: a tick after a skip has run out starts the schedule afresh.
            skippedUntil: null,
            ...rotationData,
          },
        });
        // GAP-87: only the tick that really closed the task uses the item.
        if (count === 0) return { used: null, autoAdded: null };
        // Acorn stash (see TaskCompletion): a row only while the household
        // has the game on, so turning it on starts everyone from zero. Read
        // here, in the tick's transaction, so a tick racing the switch
        // follows whichever state it commits against.
        const stash = await tx.household.findUnique({
          where: { id: household.id },
          select: { acornStashEnabled: true },
        });
        if (stash?.acornStashEnabled) {
          // A late untick (past the undo window, below) keeps its row and
          // puts the task's completedAt back to the completion before it, so
          // that kept row is newer than the completedAt read above. The next
          // tick of the task is then recorded but earns nothing: the acorn
          // the kept row holds already paid for it, whether the tick comes a
          // minute later or when a recurring task next falls due. Otherwise
          // a tick finds no newer row (every earlier row is at or before the
          // completedAt it read) and earns its acorn. With no completedAt at
          // all (a first tick unticked late), any row for the task is that one.
          const reTick = await tx.taskCompletion.findFirst({
            where: {
              householdId: household.id,
              taskId: task.id,
              ...(task.completedAt ? { completedAt: { gt: task.completedAt } } : {}),
            },
            select: { id: true },
          });
          earnedAcorn = !reTick;
          // Same `completedAt` as the task, so the undo below can find
          // exactly this row again.
          await tx.taskCompletion.create({
            data: {
              householdId: household.id,
              taskId: task.id,
              memberId: member?.id ?? null,
              completedAt: now,
              acorns: earnedAcorn ? 1 : 0,
            },
          });
        }
        return consumeTaskItem(tx, {
          householdId: household.id,
          userId,
          taskId: task.id,
          itemId: task.consumesItemId,
          quantity: task.consumesQuantity,
        });
      }, INTERACTIVE_TX_OPTIONS));
      stockMoved = used !== null;
    } else if (isClosedBySkipOnly(task, now, timeZone)) {
      // GAP-60: the task is closed by a skip alone, so reopening it undoes
      // just the skip. completedAt and its completer are the real last
      // completion; the restore below would overwrite them with whatever
      // the last tick parked in previousCompletedAt.
      await prisma.householdTask.updateMany({ where: unchangedSinceRead, data: { skippedUntil: null } });
    } else {
      // Un-completing is an undo, so it puts back exactly what the tick
      // overwrote (UX-102): the earlier completedAt and its completer, or
      // null for both when the task had never been done. Otherwise an
      // accidental tick-untick leaves a permanent "Last done by" on a
      // never-done task, and unticking a recurring task credits the wrong
      // person and loses its real last completion. The stored completer
      // has no FK, so restore it only if that person is still in the
      // household; otherwise it reads as no one, as onDelete: SetNull
      // would have for completedByMemberId itself.
      let restoredBy: string | null = null;
      if (task.previousCompletedByMemberId) {
        const previousCompleter = await prisma.householdMember.findFirst({
          where: { id: task.previousCompletedByMemberId, householdId: household.id },
          select: { id: true },
        });
        restoredBy = previousCompleter?.id ?? null;
      }
      let restoreData: Prisma.HouseholdTaskUncheckedUpdateManyInput = {
        completedAt: task.previousCompletedAt,
        completedByMemberId: restoredBy,
        previousCompletedAt: null,
        previousCompletedByMemberId: null,
        skippedUntil: null,
      };
      if (rotating) {
        // Also hand the turn back to whoever had it before the completion
        // advanced it, rather than advancing again ("Undo over confirm"
        // only works if undo really puts things back). Same membership
        // check as above, for the same no-FK reason.
        let previous: string | null = null;
        if (task.rotationPreviousAssigneeId) {
          const member = await prisma.householdMember.findFirst({
            where: { id: task.rotationPreviousAssigneeId, householdId: household.id },
            select: { id: true },
          });
          previous = member?.id ?? null;
        }
        restoreData = { ...restoreData, assignedToMemberId: previous };
      }
      // GAP-87: the un-tick is an undo, so it also puts back what the tick
      // used up. Same transaction and same guard: an undo that lost the race
      // restores nothing.
      stockMoved = await prisma.$transaction(async (tx) => {
        const { count } = await tx.householdTask.updateMany({ where: unchangedSinceRead, data: restoreData });
        if (count === 0) return false;
        // Acorn stash: the toast's Undo takes back the acorn the tick earned;
        // an untick later keeps it (the owner's rule: only the Undo of a
        // recent tick counts as never having done it). Both arrive here, so
        // the tick's age tells them apart (TASK_UNDO_WINDOW_MS, undo-window.ts).
        // The tick wrote its row with the task's `completedAt`, so matching on
        // it removes that one completion and none of the task's earlier ones.
        // A tick made while the game was off wrote no row; nothing matches
        // and nothing is lost. A kept row (a late untick) is what makes the
        // next tick of the task earn nothing (see the tick above).
        if (task.completedAt && now.getTime() - task.completedAt.getTime() <= TASK_UNDO_WINDOW_MS) {
          await tx.taskCompletion.deleteMany({
            where: { householdId: household.id, taskId: task.id, completedAt: task.completedAt },
          });
        }
        return restoreTaskItem(tx, { householdId: household.id, userId, taskId: task.id });
      }, INTERACTIVE_TX_OPTIONS);
    }
  } catch (error) {
    return toFriendlyError(error);
  }

  invalidateHome(household.id);
  revalidatePath("/dashboard/tasks");
  if (stockMoved) {
    revalidatePath("/dashboard/inventory");
    revalidatePath("/dashboard/inventory/items/[id]", "page");
    revalidatePath("/dashboard");
    revalidateAutoAdded([autoAdded]);
  }
  return { ...(used ? { used } : {}), ...(earnedAcorn ? { earnedAcorn: true as const } : {}) };
}

/**
 * GAP-60: "Skip this time" on a repeating task that is open now. The
 * schedule moves on for one interval without a completion being logged:
 * `completedAt` and `completedByMemberId` stay as they were, since they
 * feed the weekly recap and "Last done by".
 */
export async function skipTaskAction(taskId: string): Promise<ActionState> {
  const { household } = await requireHousehold();

  const task = await prisma.householdTask.findFirst({
    where: { id: taskId, householdId: household.id },
    select: {
      id: true,
      completedAt: true,
      recurrenceIntervalDays: true,
      recurrenceAnchorAt: true,
      skippedUntil: true,
      createdAt: true,
    },
  });
  if (!task) return await fail("taskNotFound");
  if (task.recurrenceIntervalDays === null) return await fail("skipNeedsRepeat");

  const now = new Date();
  // Already closed (ticked, or skipped by someone a moment earlier): nothing
  // to skip. A quiet success, like a double toggle, with the revalidate below
  // refreshing the caller's stale view.
  if (isTaskOpen(task, now, await getTimeZone())) {
    try {
      await prisma.householdTask.updateMany({
        // Compare-and-set, so two members skipping at once skip once.
        where: { id: task.id, householdId: household.id, skippedUntil: task.skippedUntil },
        data: { skippedUntil: skippedUntilFor(now, task.recurrenceIntervalDays) },
      });
    } catch (error) {
      return toFriendlyError(error);
    }
  }

  invalidateHome(household.id);
  revalidatePath("/dashboard/tasks");
  return {};
}

/**
 * GAP-60: the Undo of a skip. `previousSkippedUntil` is what the column held
 * before the skip. A task can only be skipped while open, so that is always
 * null or a moment already past; anything later is refused rather than
 * letting a caller close a task for as long as it likes.
 */
export async function unskipTaskAction(taskId: string, previousSkippedUntil: Date | null): Promise<ActionState> {
  const { household } = await requireHousehold();

  const parsed = z.date().nullable().safeParse(previousSkippedUntil);
  if (!parsed.success || (parsed.data !== null && parsed.data.getTime() > Date.now())) {
    return await fail("invalidInput");
  }

  // No compare-and-set on the current skip: if another member skipped it
  // again in the seconds before this Undo, the Undo clears their skip too.
  // That costs one extra open task, and the toast's window is short.
  try {
    await prisma.householdTask.updateMany({
      where: { id: taskId, householdId: household.id },
      data: { skippedUntil: parsed.data },
    });
  } catch (error) {
    return toFriendlyError(error);
  }

  invalidateHome(household.id);
  revalidatePath("/dashboard/tasks");
  return {};
}

export async function deleteTaskAction(taskId: string): Promise<ActionState> {
  const { household } = await requireHousehold();

  try {
    await prisma.householdTask.deleteMany({
      where: { id: taskId, householdId: household.id },
    });
  } catch (error) {
    return toFriendlyError(error);
  }

  invalidateHome(household.id);
  revalidatePath("/dashboard/tasks");
  return {};
}
