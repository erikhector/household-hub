// Tests the module-private Zod schema plus every IDOR guard in
// src/app/dashboard/tasks/actions.ts, indirectly through the exported Server
// Actions. All I/O (Prisma, requireHousehold, next/cache) is mocked — no
// database is touched. Same convention as src/lib/actions/household.test.ts
// and src/app/dashboard/shopping-list/list-actions.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getNextDueDate } from "@/app/dashboard/tasks/recurrence";
import { TASK_UNDO_WINDOW_MS } from "@/lib/tasks/undo-window";

const {
  requireHouseholdMock,
  householdTaskCreateMock,
  householdTaskFindFirstMock,
  householdTaskUpdateMock,
  householdTaskUpdateManyMock,
  householdTaskDeleteManyMock,
  householdMemberFindFirstMock,
  householdMemberFindManyMock,
  revalidatePathMock,
  getTimeZoneMock,
  inventoryItemFindFirstMock,
  transactionMock,
  consumeTaskItemMock,
  restoreTaskItemMock,
  revalidateAutoAddedMock,
  taskCompletionCreateMock,
  taskCompletionDeleteManyMock,
  taskCompletionFindFirstMock,
  householdFindUniqueMock,
} = vi.hoisted(() => ({
  requireHouseholdMock: vi.fn(),
  householdTaskCreateMock: vi.fn(),
  householdTaskFindFirstMock: vi.fn(),
  householdTaskUpdateMock: vi.fn(),
  householdTaskUpdateManyMock: vi.fn(),
  householdTaskDeleteManyMock: vi.fn(),
  householdMemberFindFirstMock: vi.fn(),
  householdMemberFindManyMock: vi.fn(),
  revalidatePathMock: vi.fn(),
  getTimeZoneMock: vi.fn(async () => "UTC"),
  inventoryItemFindFirstMock: vi.fn(),
  transactionMock: vi.fn(),
  consumeTaskItemMock: vi.fn(),
  restoreTaskItemMock: vi.fn(),
  revalidateAutoAddedMock: vi.fn(),
  taskCompletionCreateMock: vi.fn(),
  taskCompletionDeleteManyMock: vi.fn(),
  taskCompletionFindFirstMock: vi.fn(),
  householdFindUniqueMock: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const prisma = {
    $transaction: transactionMock,
    householdTask: {
      create: householdTaskCreateMock,
      findFirst: householdTaskFindFirstMock,
      update: householdTaskUpdateMock,
      updateMany: householdTaskUpdateManyMock,
      deleteMany: householdTaskDeleteManyMock,
    },
    householdMember: { findFirst: householdMemberFindFirstMock, findMany: householdMemberFindManyMock },
    inventoryItem: { findFirst: inventoryItemFindFirstMock },
    taskCompletion: {
      create: taskCompletionCreateMock,
      deleteMany: taskCompletionDeleteManyMock,
      findFirst: taskCompletionFindFirstMock,
    },
    household: { findUnique: householdFindUniqueMock },
  };
  // The transaction hands the callback the same mocks, so a write inside it
  // is asserted like one outside.
  transactionMock.mockImplementation(async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
  return { prisma };
});
// GAP-87: the stock half has its own tests (task-item-use.test.ts); here it
// only matters when it's called, and with what.
vi.mock("@/app/dashboard/tasks/task-item-use", () => ({
  consumeTaskItem: consumeTaskItemMock,
  restoreTaskItem: restoreTaskItemMock,
}));
vi.mock("@/lib/shopping/default-list", () => ({ revalidateAutoAdded: revalidateAutoAddedMock }));
vi.mock("@/lib/session", () => ({ requireHousehold: requireHouseholdMock }));
vi.mock("next/cache", () => ({ revalidatePath: revalidatePathMock }));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: getTimeZoneMock }));

const {
  createTaskAction,
  updateTaskAction,
  toggleTaskCompletedAction,
  skipTaskAction,
  unskipTaskAction,
  deleteTaskAction,
} = await import(
  "@/app/dashboard/tasks/actions"
);

const household = { id: "household-1", name: "The Hectors" };

function formData(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

// The rotation fields toggleTaskCompletedAction selects, for a task that
// doesn't take turns.
const notRotating = { assignedToMemberId: null, rotationMemberIds: [], rotationPreviousAssigneeId: null };
// The completion fields (UX-102) of a task nobody has ever completed.
const noHistory = { completedByMemberId: null, previousCompletedAt: null, previousCompletedByMemberId: null };
// What un-completing writes for a task that had never been done.
const restoredNothing = {
  completedAt: null,
  completedByMemberId: null,
  previousCompletedAt: null,
  previousCompletedByMemberId: null,
  skippedUntil: null,
};

beforeEach(() => {
  // A compare-and-set write that matched, unless a test says otherwise.
  householdTaskUpdateManyMock.mockResolvedValue({ count: 1 });
  consumeTaskItemMock.mockResolvedValue({ used: null, autoAdded: null });
  restoreTaskItemMock.mockResolvedValue(false);
  // Acorn stash: off, as a household starts, and no earlier completion rows.
  householdFindUniqueMock.mockResolvedValue({ acornStashEnabled: false });
  taskCompletionFindFirstMock.mockResolvedValue(null);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("createTaskAction", () => {
  // The action answers with the new row's id (MCP-1's create_task tool).
  beforeEach(() => {
    householdTaskCreateMock.mockResolvedValue({ id: "task-1" });
  });

  it("rejects an empty title", async () => {
    requireHouseholdMock.mockResolvedValue({ household });

    const result = await createTaskAction({}, formData({ title: "  " }));

    expect(result.error).toBe("Title is required");
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });

  it("rejects a title over 120 characters", async () => {
    requireHouseholdMock.mockResolvedValue({ household });

    const result = await createTaskAction({}, formData({ title: "x".repeat(121) }));

    expect(result.error).toBe("Title must be 120 characters or fewer");
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });

  it("rejects an assignedToMemberId that belongs to a different household (forged id)", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    // Scoped findFirst: a member row actually belonging to another
    // household would never match household-1 and resolves to null.
    householdMemberFindFirstMock.mockResolvedValue(null);

    const result = await createTaskAction(
      {},
      formData({ title: "Take out the bins", assignedToMemberId: "member-in-other-household" }),
    );

    expect(householdMemberFindFirstMock).toHaveBeenCalledWith({
      where: { id: "member-in-other-household", householdId: "household-1" },
      select: { id: true },
    });
    expect(result.error).toBe("Member not found");
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });

  it("creates an unassigned task on the happy path", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskCreateMock.mockResolvedValue({ id: "task-1" });

    const result = await createTaskAction({}, formData({ title: "Water the plants" }));

    expect(result.error).toBeUndefined();
    expect(householdMemberFindFirstMock).not.toHaveBeenCalled();
    expect(householdTaskCreateMock).toHaveBeenCalledWith({
      data: {
        householdId: "household-1",
        title: "Water the plants",
        notes: null,
        assignedToMemberId: null,
        recurrenceIntervalDays: null,
        recurrenceAnchorAt: null,
        rotationMemberIds: [],
        rotationPreviousAssigneeId: null,
        dueDate: null,
      },
    });
    expect(result.createdId).toBe("task-1");
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/tasks");
  });

  it("creates an assigned task when the member is validated", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-2" });
    householdTaskCreateMock.mockResolvedValue({ id: "task-1" });

    const result = await createTaskAction(
      {},
      formData({ title: "Run the dishwasher", assignedToMemberId: "member-2" }),
    );

    expect(result.error).toBeUndefined();
    expect(householdTaskCreateMock).toHaveBeenCalledWith({
      data: {
        householdId: "household-1",
        title: "Run the dishwasher",
        notes: null,
        assignedToMemberId: "member-2",
        recurrenceIntervalDays: null,
        recurrenceAnchorAt: null,
        rotationMemberIds: [],
        rotationPreviousAssigneeId: null,
        dueDate: null,
      },
    });
  });

  it("creates a recurring task with a validated interval", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskCreateMock.mockResolvedValue({ id: "task-1" });

    const result = await createTaskAction(
      {},
      formData({ title: "Laundry", recurrenceIntervalDays: "3" }),
    );

    expect(result.error).toBeUndefined();
    expect(householdTaskCreateMock).toHaveBeenCalledWith({
      data: {
        householdId: "household-1",
        title: "Laundry",
        notes: null,
        assignedToMemberId: null,
        recurrenceIntervalDays: 3,
        recurrenceAnchorAt: expect.any(Date),
        rotationMemberIds: [],
        rotationPreviousAssigneeId: null,
        dueDate: null,
      },
    });
  });

  it("accepts a yearly repeat (GAP-84)", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskCreateMock.mockResolvedValue({ id: "task-1" });

    const result = await createTaskAction(
      {},
      formData({ title: "Change the smoke alarm battery", recurrenceIntervalDays: "365" }),
    );

    expect(result.error).toBeUndefined();
    expect(householdTaskCreateMock).toHaveBeenCalledWith({
      data: expect.objectContaining({ recurrenceIntervalDays: 365, recurrenceAnchorAt: expect.any(Date) }),
    });
  });

  describe("weekly days", () => {
    // Wednesday 2026-11-25, 12:00 UTC.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-25T12:00:00.000Z"));
    });
    afterEach(() => vi.useRealTimers());

    it("anchors a weekly task on the next chosen weekday", async () => {
      requireHouseholdMock.mockResolvedValue({ household });

      await createTaskAction({}, formData({ title: "Bins", recurrenceIntervalDays: "7", recurrenceWeekday: "6" }));

      expect(householdTaskCreateMock).toHaveBeenCalledWith({
        data: expect.objectContaining({ recurrenceAnchorAt: new Date("2026-11-28T00:00:00.000Z") }),
      });
    });

    it("uses the household's time zone for the day's start", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      getTimeZoneMock.mockResolvedValueOnce("Europe/Stockholm");

      await createTaskAction({}, formData({ title: "Bins", recurrenceIntervalDays: "14", recurrenceWeekday: "6" }));

      expect(householdTaskCreateMock).toHaveBeenCalledWith({
        data: expect.objectContaining({ recurrenceAnchorAt: new Date("2026-11-27T23:00:00.000Z") }),
      });
    });

    it("ignores a weekday for an interval that isn't whole weeks", async () => {
      requireHouseholdMock.mockResolvedValue({ household });

      await createTaskAction({}, formData({ title: "Plants", recurrenceIntervalDays: "3", recurrenceWeekday: "6" }));

      expect(householdTaskCreateMock).toHaveBeenCalledWith({
        data: expect.objectContaining({ recurrenceAnchorAt: new Date("2026-11-25T12:00:00.000Z") }),
      });
    });

    it("rejects a weekday out of range", async () => {
      requireHouseholdMock.mockResolvedValue({ household });

      const result = await createTaskAction(
        {},
        formData({ title: "Bins", recurrenceIntervalDays: "7", recurrenceWeekday: "7" }),
      );

      expect(result.error).toBeDefined();
      expect(householdTaskCreateMock).not.toHaveBeenCalled();
    });
  });

  it("refuses a repeat longer than 366 days (GAP-84)", async () => {
    requireHouseholdMock.mockResolvedValue({ household });

    const result = await createTaskAction(
      {},
      formData({ title: "Change the smoke alarm battery", recurrenceIntervalDays: "367" }),
    );

    expect(result.error).toBe("Repeat interval must be 366 days or fewer");
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });

  it("rejects a recurrence interval below 1 day", async () => {
    requireHouseholdMock.mockResolvedValue({ household });

    const result = await createTaskAction(
      {},
      formData({ title: "Laundry", recurrenceIntervalDays: "0" }),
    );

    expect(result.error).toBe("Repeat interval must be at least 1 day");
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });
});

describe("updateTaskAction", () => {
  it("rejects a task id that belongs to a different household (forged id)", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskFindFirstMock.mockResolvedValue(null);

    const result = await updateTaskAction("task-in-other-household", {
      assignedToMemberId: null,
      recurrenceIntervalDays: null,
      rotationMemberIds: [],
    });

    expect(householdTaskFindFirstMock).toHaveBeenCalledWith({
      where: { id: "task-in-other-household", householdId: "household-1" },
      select: {
        id: true,
        recurrenceIntervalDays: true,
        recurrenceAnchorAt: true,
        createdAt: true,
        completedAt: true,
        skippedUntil: true,
      },
    });
    expect(result.error).toBe("Task not found");
    expect(householdTaskUpdateMock).not.toHaveBeenCalled();
  });

  it("rejects an assignedToMemberId that belongs to a different household (forged id)", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });
    householdMemberFindFirstMock.mockResolvedValue(null);

    const result = await updateTaskAction("task-1", {
      assignedToMemberId: "member-in-other-household",
      recurrenceIntervalDays: null,
      rotationMemberIds: [],
    });

    expect(result.error).toBe("Member not found");
    expect(householdTaskUpdateMock).not.toHaveBeenCalled();
  });

  it("reassigns a task and sets its recurrence on the happy path", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-2" });

    const result = await updateTaskAction("task-1", {
      assignedToMemberId: "member-2",
      recurrenceIntervalDays: 3,
      rotationMemberIds: [],
    });

    expect(result.error).toBeUndefined();
    expect(householdTaskUpdateMock).toHaveBeenCalledWith({
      where: { id: "task-1" },
      data: {
        assignedToMemberId: "member-2",
        recurrenceIntervalDays: 3,
        recurrenceAnchorAt: expect.any(Date),
        rotationMemberIds: [],
        rotationPreviousAssigneeId: null,
        dueDate: null,
      },
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/tasks");
  });

  describe("weekly days", () => {
    // Wednesday 2026-11-25; the task's anchor is Monday 2026-11-23.
    const weeklyOnMonday = {
      id: "task-1",
      recurrenceIntervalDays: 7,
      recurrenceAnchorAt: new Date("2026-11-23T08:00:00.000Z"),
      createdAt: new Date("2026-11-01T08:00:00.000Z"),
    };
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-25T12:00:00.000Z"));
    });
    afterEach(() => vi.useRealTimers());

    it("moves the anchor when only the weekday changes", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      householdTaskFindFirstMock.mockResolvedValue(weeklyOnMonday);

      await updateTaskAction("task-1", {
        assignedToMemberId: null,
        recurrenceIntervalDays: 7,
        recurrenceWeekday: 6,
        rotationMemberIds: [],
      });

      expect(householdTaskUpdateMock).toHaveBeenCalledWith({
        where: { id: "task-1" },
        data: expect.objectContaining({ recurrenceAnchorAt: new Date("2026-11-28T00:00:00.000Z") }),
      });
    });

    it("anchors a task that has been done on the latest such day before its tick, so the tick still counts", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      householdTaskFindFirstMock.mockResolvedValue({
        ...weeklyOnMonday,
        completedAt: new Date("2026-11-23T10:00:00.000Z"),
      });

      await updateTaskAction("task-1", {
        assignedToMemberId: null,
        recurrenceIntervalDays: 7,
        recurrenceWeekday: 6,
        rotationMemberIds: [],
      });

      expect(householdTaskUpdateMock).toHaveBeenCalledWith({
        where: { id: "task-1" },
        data: expect.objectContaining({ recurrenceAnchorAt: new Date("2026-11-21T00:00:00.000Z") }),
      });
    });

    it("anchors from the tick, not the edit day: moved to Saturdays on a Saturday it is due that day", async () => {
      // Saturday 2026-11-28; done Monday 11-23.
      vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));
      requireHouseholdMock.mockResolvedValue({ household });
      const completedAt = new Date("2026-11-23T10:00:00.000Z");
      householdTaskFindFirstMock.mockResolvedValue({ ...weeklyOnMonday, completedAt });

      await updateTaskAction("task-1", {
        assignedToMemberId: null,
        recurrenceIntervalDays: 7,
        recurrenceWeekday: 6,
        rotationMemberIds: [],
      });

      const anchor = householdTaskUpdateMock.mock.calls[0][0].data.recurrenceAnchorAt;
      expect(anchor).toEqual(new Date("2026-11-21T00:00:00.000Z"));
      expect(
        getNextDueDate({ completedAt, recurrenceIntervalDays: 7, createdAt: completedAt, recurrenceAnchorAt: anchor, skippedUntil: null }),
      ).toEqual(new Date("2026-11-28T00:00:00.000Z"));
    });

    it("drops a skip that has run out when it re-anchors, and keeps one still running", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      householdTaskFindFirstMock.mockResolvedValueOnce({
        ...weeklyOnMonday,
        skippedUntil: new Date("2026-11-18T00:00:00.000Z"),
      });
      const input = { assignedToMemberId: null, recurrenceIntervalDays: 7, recurrenceWeekday: 6, rotationMemberIds: [] };

      await updateTaskAction("task-1", input);
      expect(householdTaskUpdateMock.mock.calls[0][0].data).toMatchObject({ skippedUntil: null });

      householdTaskFindFirstMock.mockResolvedValueOnce({
        ...weeklyOnMonday,
        skippedUntil: new Date("2026-11-30T00:00:00.000Z"),
      });
      await updateTaskAction("task-1", input);
      expect(householdTaskUpdateMock.mock.calls[1][0].data).not.toHaveProperty("skippedUntil");
    });

    it("leaves the anchor alone when the interval and weekday are unchanged", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      householdTaskFindFirstMock.mockResolvedValue(weeklyOnMonday);

      await updateTaskAction("task-1", {
        assignedToMemberId: null,
        recurrenceIntervalDays: 7,
        recurrenceWeekday: 1,
        rotationMemberIds: [],
      });

      const { data } = householdTaskUpdateMock.mock.calls[0][0];
      expect(data).not.toHaveProperty("recurrenceAnchorAt");
    });

    it("anchors on the chosen weekday when the interval changes too", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      householdTaskFindFirstMock.mockResolvedValue(weeklyOnMonday);

      await updateTaskAction("task-1", {
        assignedToMemberId: null,
        recurrenceIntervalDays: 14,
        recurrenceWeekday: 1,
        rotationMemberIds: [],
      });

      expect(householdTaskUpdateMock).toHaveBeenCalledWith({
        where: { id: "task-1" },
        data: expect.objectContaining({ recurrenceAnchorAt: new Date("2026-11-30T00:00:00.000Z") }),
      });
    });
  });

  it("renames a task with a trimmed title (UX-24)", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });

    const result = await updateTaskAction("task-1", {
      title: "  Water the plants  ",
      assignedToMemberId: null,
      recurrenceIntervalDays: null,
      rotationMemberIds: [],
    });

    expect(result.error).toBeUndefined();
    expect(householdTaskUpdateMock).toHaveBeenCalledWith({
      where: { id: "task-1" },
      data: expect.objectContaining({ title: "Water the plants" }),
    });
  });

  describe("notes (GAP-73)", () => {
    const base = { assignedToMemberId: null, recurrenceIntervalDays: null, rotationMemberIds: [] };
    const savedNotes = () => householdTaskUpdateMock.mock.calls[0][0].data.notes;

    it("trims the note and normalises line breaks", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });
      await updateTaskAction("task-1", { ...base, notes: "  under the sink\r\nthe 20x25 one  " });
      expect(savedNotes()).toBe("under the sink\nthe 20x25 one");
    });

    it("caps the note at 500 characters", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });
      await updateTaskAction("task-1", { ...base, notes: "a".repeat(700) });
      expect(savedNotes()).toBe("a".repeat(500));
    });

    it("clears the note when it is empty or only spaces", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });
      await updateTaskAction("task-1", { ...base, notes: "   " });
      expect(savedNotes()).toBeNull();
    });

    it("leaves the note alone when the caller does not send one", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });
      await updateTaskAction("task-1", base);
      expect(householdTaskUpdateMock.mock.calls[0][0].data).not.toHaveProperty("notes");
    });

    it("saves a trimmed, capped note on create and null when blank", async () => {
      requireHouseholdMock.mockResolvedValue({ household });
      householdTaskCreateMock.mockResolvedValue({ id: "task-1" });
      await createTaskAction({}, formData({ title: "Filter", notes: `  ${"b".repeat(600)}  ` }));
      expect(householdTaskCreateMock.mock.calls[0][0].data.notes).toBe("b".repeat(500));
      await createTaskAction({}, formData({ title: "Filter", notes: "  " }));
      expect(householdTaskCreateMock.mock.calls[1][0].data.notes).toBeNull();
    });
  });

  it("rejects a blank title on edit and leaves the task alone (UX-24)", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });

    const result = await updateTaskAction("task-1", {
      title: "   ",
      assignedToMemberId: null,
      recurrenceIntervalDays: null,
      rotationMemberIds: [],
    });

    expect(result.error).toBe("Title is required");
    expect(householdTaskUpdateMock).not.toHaveBeenCalled();
  });

  it("clears the assignee and recurrence when both are set to null", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });

    const result = await updateTaskAction("task-1", {
      assignedToMemberId: null,
      recurrenceIntervalDays: null,
      rotationMemberIds: [],
    });

    expect(result.error).toBeUndefined();
    expect(householdMemberFindFirstMock).not.toHaveBeenCalled();
    expect(householdTaskUpdateMock).toHaveBeenCalledWith({
      where: { id: "task-1" },
      data: {
        assignedToMemberId: null,
        recurrenceIntervalDays: null,
        recurrenceAnchorAt: null,
        skippedUntil: null,
        rotationMemberIds: [],
        rotationPreviousAssigneeId: null,
        dueDate: null,
      },
    });
  });
});

describe("toggleTaskCompletedAction", () => {
  it("rejects a task id that belongs to a different household (forged id)", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue(null);

    const result = await toggleTaskCompletedAction("task-in-other-household");

    expect(householdTaskFindFirstMock).toHaveBeenCalledWith({
      where: { id: "task-in-other-household", householdId: "household-1" },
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
    expect(result.error).toBe("Task not found");
    expect(householdTaskUpdateMock).not.toHaveBeenCalled();
  });

  it("completes an upcoming task (its first weekday still ahead) instead of reopening it", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({
      ...notRotating,
      ...noHistory,
      id: "task-1",
      completedAt: null,
      skippedUntil: null,
      recurrenceIntervalDays: 7,
      createdAt: new Date(),
      recurrenceAnchorAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
      consumesItemId: null,
      consumesQuantity: null,
    });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ completedAt: expect.any(Date), completedByMemberId: "member-1" }),
      }),
    );
  });

  it("completes an open task, attributing it to the caller's own member id", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({ ...notRotating, ...noHistory, id: "task-1", completedAt: null, recurrenceIntervalDays: null });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    expect(householdMemberFindFirstMock).toHaveBeenCalledWith({
      where: { householdId: "household-1", userId: "user-1" },
      select: { id: true },
    });
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt: null },
      data: {
        completedAt: expect.any(Date),
        completedByMemberId: "member-1",
        previousCompletedAt: null,
        previousCompletedByMemberId: null,
        skippedUntil: null,
      },
    });
  });

  it("un-ticking a never-done one-off leaves no 'Last done by' behind", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    const tickedAt = new Date();
    // The state right after an accidental tick of a never-done task.
    householdTaskFindFirstMock.mockResolvedValue({
      ...notRotating,
      ...noHistory,
      id: "task-1",
      completedAt: tickedAt,
      completedByMemberId: "member-1",
      recurrenceIntervalDays: null,
    });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    expect(householdMemberFindFirstMock).not.toHaveBeenCalled();
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt: tickedAt },
      data: restoredNothing,
    });
  });

  it("un-ticking a recurring task restores its earlier completion and completer exactly", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    const earlier = new Date("2020-01-01T00:00:00.000Z");
    const tickedAt = new Date();
    householdTaskFindFirstMock.mockResolvedValue({
      ...notRotating,
      id: "task-1",
      completedAt: tickedAt,
      completedByMemberId: "member-2",
      previousCompletedAt: earlier,
      previousCompletedByMemberId: "member-1",
      recurrenceIntervalDays: 3,
    });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    expect(householdMemberFindFirstMock).toHaveBeenCalledWith({
      where: { id: "member-1", householdId: "household-1" },
      select: { id: true },
    });
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt: tickedAt },
      data: {
        completedAt: earlier,
        completedByMemberId: "member-1",
        previousCompletedAt: null,
        previousCompletedByMemberId: null,
        skippedUntil: null,
      },
    });
  });

  it("tick then untick round-trips completedAt and completedBy", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-2" });
    const earlier = new Date("2020-01-01T00:00:00.000Z");
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-2" });
    householdTaskFindFirstMock.mockResolvedValueOnce({
      ...notRotating,
      id: "task-1",
      completedAt: earlier,
      completedByMemberId: "member-1",
      previousCompletedAt: null,
      previousCompletedByMemberId: null,
      recurrenceIntervalDays: 3,
    });

    await toggleTaskCompletedAction("task-1");
    const tick = householdTaskUpdateManyMock.mock.calls[0][0].data;
    expect(tick).toMatchObject({
      completedByMemberId: "member-2",
      previousCompletedAt: earlier,
      previousCompletedByMemberId: "member-1",
    });

    // Feed the written row back in, then untick it.
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    householdTaskFindFirstMock.mockResolvedValueOnce({ ...notRotating, id: "task-1", recurrenceIntervalDays: 3, ...tick });
    await toggleTaskCompletedAction("task-1");

    expect(householdTaskUpdateManyMock.mock.calls[1][0].data).toMatchObject({
      completedAt: earlier,
      completedByMemberId: "member-1",
    });
  });

  it("un-ticking drops a previous completer who has since left the household", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    const earlier = new Date("2020-01-01T00:00:00.000Z");
    householdTaskFindFirstMock.mockResolvedValue({
      ...notRotating,
      id: "task-1",
      completedAt: new Date(),
      completedByMemberId: "member-2",
      previousCompletedAt: earlier,
      previousCompletedByMemberId: "member-gone",
      recurrenceIntervalDays: 3,
    });
    householdMemberFindFirstMock.mockResolvedValue(null);

    await toggleTaskCompletedAction("task-1");

    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: expect.anything(),
      data: expect.objectContaining({ completedAt: earlier, completedByMemberId: null }),
    });
  });

  it("reads a daily chore ticked at 23:40 local as open again once the local day has rolled over (UX-137)", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    // Ticked 23:40 Stockholm time on 14 Sept; it's now 00:30 on the 15th there
    // (22:30Z), still the same UTC day, so only the user's zone says "open".
    vi.useFakeTimers({ now: new Date("2026-09-14T22:30:00.000Z") });
    getTimeZoneMock.mockResolvedValueOnce("Europe/Stockholm");
    const tickedAt = new Date("2026-09-14T21:40:00.000Z");
    householdTaskFindFirstMock.mockResolvedValue({
      ...notRotating,
      ...noHistory,
      id: "task-1",
      completedAt: tickedAt,
      recurrenceIntervalDays: 1,
      createdAt: new Date("2026-08-01T09:00:00.000Z"),
    });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    try {
      await toggleTaskCompletedAction("task-1");
    } finally {
      vi.useRealTimers();
    }

    // Completing again (not un-ticking): the new completion is written.
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt: tickedAt },
      data: expect.objectContaining({ completedAt: new Date("2026-09-14T22:30:00.000Z"), previousCompletedAt: tickedAt }),
    });
  });

  it("treats a recurring task whose interval has elapsed as open, completing it again and remembering the old completion", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    const earlier = new Date("2020-01-01T00:00:00.000Z");
    householdTaskFindFirstMock.mockResolvedValue({
      ...notRotating,
      ...noHistory,
      id: "task-1",
      completedAt: earlier,
      completedByMemberId: "member-2",
      recurrenceIntervalDays: 3,
    });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt: earlier },
      data: {
        completedAt: expect.any(Date),
        completedByMemberId: "member-1",
        previousCompletedAt: earlier,
        previousCompletedByMemberId: "member-2",
        skippedUntil: null,
      },
    });
  });
});

describe("task rotation (GAP-38)", () => {
  function rotationForm(fields: Record<string, string>, rotation: string[]) {
    const fd = formData(fields);
    for (const id of rotation) fd.append("rotationMemberIds", id);
    return fd;
  }

  it("creates a rotating task, defaulting the assignee to the first person in line", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdMemberFindManyMock.mockResolvedValue([{ id: "member-2" }, { id: "member-1" }]);
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-2" });

    const result = await createTaskAction(
      {},
      rotationForm({ title: "Bins", recurrenceIntervalDays: "7" }, ["member-2", "member-1"]),
    );

    expect(result.error).toBeUndefined();
    expect(householdMemberFindManyMock).toHaveBeenCalledWith({
      where: { id: { in: ["member-2", "member-1"] }, householdId: "household-1" },
      select: { id: true },
    });
    expect(householdTaskCreateMock).toHaveBeenCalledWith({
      data: {
        householdId: "household-1",
        title: "Bins",
        notes: null,
        assignedToMemberId: "member-2",
        recurrenceIntervalDays: 7,
        recurrenceAnchorAt: expect.any(Date),
        rotationMemberIds: ["member-2", "member-1"],
        rotationPreviousAssigneeId: "member-2",
        dueDate: null,
      },
    });
  });

  it("rejects a rotation on a task that doesn't repeat", async () => {
    requireHouseholdMock.mockResolvedValue({ household });

    const result = await createTaskAction({}, rotationForm({ title: "Bins" }, ["member-1", "member-2"]));

    expect(result.error).toBe("Only repeating tasks can take turns");
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });

  it("rejects a one-person rotation", async () => {
    requireHouseholdMock.mockResolvedValue({ household });

    const result = await createTaskAction(
      {},
      rotationForm({ title: "Bins", recurrenceIntervalDays: "7" }, ["member-1"]),
    );

    expect(result.error).toBe("Pick at least two people to take turns");
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });

  it("rejects the same person twice in a rotation", async () => {
    requireHouseholdMock.mockResolvedValue({ household });

    const result = await createTaskAction(
      {},
      rotationForm({ title: "Bins", recurrenceIntervalDays: "7" }, ["member-1", "member-1"]),
    );

    expect(result.error).toBe("Each person can only take turns once");
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });

  it("rejects a rotation member from another household (forged id)", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });
    // Scoped findMany: the forged id never matches household-1.
    householdMemberFindManyMock.mockResolvedValue([{ id: "member-1" }]);

    const result = await updateTaskAction("task-1", {
      assignedToMemberId: null,
      recurrenceIntervalDays: 7,
      rotationMemberIds: ["member-1", "member-in-other-household"],
    });

    expect(householdMemberFindManyMock).toHaveBeenCalledWith({
      where: { id: { in: ["member-1", "member-in-other-household"] }, householdId: "household-1" },
      select: { id: true },
    });
    expect(result.error).toBe("Member not found");
    expect(householdTaskUpdateMock).not.toHaveBeenCalled();
  });

  it("rejects an assignee who isn't taking turns", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });
    householdMemberFindManyMock.mockResolvedValue([{ id: "member-1" }, { id: "member-2" }]);

    const result = await updateTaskAction("task-1", {
      assignedToMemberId: "member-3",
      recurrenceIntervalDays: 7,
      rotationMemberIds: ["member-1", "member-2"],
    });

    expect(result.error).toBe("The person assigned must be one of the people taking turns");
    expect(householdTaskUpdateMock).not.toHaveBeenCalled();
  });

  it("an edit resets the undo point to the assignee it saves", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskFindFirstMock.mockResolvedValue({ id: "task-1" });
    householdMemberFindManyMock.mockResolvedValue([{ id: "member-1" }, { id: "member-2" }]);
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-2" });

    const result = await updateTaskAction("task-1", {
      assignedToMemberId: "member-2",
      recurrenceIntervalDays: 7,
      rotationMemberIds: ["member-1", "member-2"],
    });

    expect(result.error).toBeUndefined();
    expect(householdTaskUpdateMock).toHaveBeenCalledWith({
      where: { id: "task-1" },
      data: {
        assignedToMemberId: "member-2",
        recurrenceIntervalDays: 7,
        recurrenceAnchorAt: expect.any(Date),
        rotationMemberIds: ["member-1", "member-2"],
        rotationPreviousAssigneeId: "member-2",
        dueDate: null,
      },
    });
  });

  it("completing a rotating task passes it to the next person and remembers who had it", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({
      ...noHistory,
      id: "task-1",
      completedAt: null,
      recurrenceIntervalDays: 7,
      assignedToMemberId: "member-3",
      rotationMemberIds: ["member-1", "member-2", "member-3"],
      rotationPreviousAssigneeId: "member-2",
    });
    // The caller (member-1) completes member-3's turn.
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    householdMemberFindManyMock.mockResolvedValue([{ id: "member-1" }, { id: "member-2" }, { id: "member-3" }]);

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    expect(householdMemberFindManyMock).toHaveBeenCalledWith({
      where: { householdId: "household-1" },
      select: { id: true },
    });
    // Advances from the assignee (wrapping to member-1), not the completer.
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt: null },
      data: {
        completedAt: expect.any(Date),
        completedByMemberId: "member-1",
        previousCompletedAt: null,
        previousCompletedByMemberId: null,
        assignedToMemberId: "member-1",
        rotationPreviousAssigneeId: "member-3",
        skippedUntil: null,
      },
    });
  });

  it("skips a member who has left when passing the task on", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({
      ...noHistory,
      id: "task-1",
      completedAt: new Date("2020-01-01T00:00:00.000Z"),
      recurrenceIntervalDays: 7,
      createdAt: new Date("2019-01-01T00:00:00.000Z"),
      assignedToMemberId: "member-1",
      rotationMemberIds: ["member-1", "member-gone", "member-3"],
      rotationPreviousAssigneeId: null,
    });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    householdMemberFindManyMock.mockResolvedValue([{ id: "member-1" }, { id: "member-3" }]);

    await toggleTaskCompletedAction("task-1");

    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt: new Date("2020-01-01T00:00:00.000Z") },
      data: expect.objectContaining({ assignedToMemberId: "member-3", rotationPreviousAssigneeId: "member-1" }),
    });
  });

  it("un-completing a rotating task hands the turn back instead of advancing again", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({
      ...noHistory,
      id: "task-1",
      completedAt: new Date(),
      recurrenceIntervalDays: 7,
      assignedToMemberId: "member-2",
      rotationMemberIds: ["member-1", "member-2"],
      rotationPreviousAssigneeId: "member-1",
    });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    expect(householdMemberFindFirstMock).toHaveBeenCalledWith({
      where: { id: "member-1", householdId: "household-1" },
      select: { id: true },
    });
    expect(householdMemberFindManyMock).not.toHaveBeenCalled();
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt: expect.any(Date) },
      data: { ...restoredNothing, assignedToMemberId: "member-1" },
    });
  });

  it("un-completing leaves the task unassigned if the previous person has left", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({
      ...noHistory,
      id: "task-1",
      completedAt: new Date(),
      recurrenceIntervalDays: 7,
      assignedToMemberId: "member-2",
      rotationMemberIds: ["member-gone", "member-2"],
      rotationPreviousAssigneeId: "member-gone",
    });
    householdMemberFindFirstMock.mockResolvedValue(null);

    await toggleTaskCompletedAction("task-1");

    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt: expect.any(Date) },
      data: { ...restoredNothing, assignedToMemberId: null },
    });
  });

  it("a second completion that lost the race is a no-op success, not a second advance", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    // Both requests read the task while it was still open on member-1's turn...
    householdTaskFindFirstMock.mockResolvedValue({
      ...noHistory,
      id: "task-1",
      completedAt: null,
      recurrenceIntervalDays: 7,
      assignedToMemberId: "member-1",
      rotationMemberIds: ["member-1", "member-2", "member-3"],
      rotationPreviousAssigneeId: null,
    });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    householdMemberFindManyMock.mockResolvedValue([{ id: "member-1" }, { id: "member-2" }, { id: "member-3" }]);
    // ...but the other one already wrote, so this conditional write matches nothing.
    householdTaskUpdateManyMock.mockResolvedValue({ count: 0 });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    // The write is guarded on the completedAt that was read, so it can
    // only ever advance member-1 -> member-2 once.
    expect(householdTaskUpdateManyMock).toHaveBeenCalledTimes(1);
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt: null },
      data: expect.objectContaining({ assignedToMemberId: "member-2", rotationPreviousAssigneeId: "member-1" }),
    });
    expect(householdTaskUpdateMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/tasks");
  });

  it("an undo that lost the race is a no-op success", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    const completedAt = new Date();
    householdTaskFindFirstMock.mockResolvedValue({
      ...noHistory,
      id: "task-1",
      completedAt,
      recurrenceIntervalDays: 7,
      assignedToMemberId: "member-2",
      rotationMemberIds: ["member-1", "member-2"],
      rotationPreviousAssigneeId: "member-1",
    });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    householdTaskUpdateManyMock.mockResolvedValue({ count: 0 });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "task-1", householdId: "household-1", completedAt },
      data: { ...restoredNothing, assignedToMemberId: "member-1" },
    });
    expect(householdTaskUpdateMock).not.toHaveBeenCalled();
  });
});

describe("deleteTaskAction", () => {
  it("is scoped to the caller's household (never a bare id delete)", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskDeleteManyMock.mockResolvedValue({ count: 0 });

    const result = await deleteTaskAction("task-in-other-household");

    expect(householdTaskDeleteManyMock).toHaveBeenCalledWith({
      where: { id: "task-in-other-household", householdId: "household-1" },
    });
    expect(result.error).toBeUndefined();
  });

  it("deletes a task on the happy path", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskDeleteManyMock.mockResolvedValue({ count: 1 });

    const result = await deleteTaskAction("task-1");

    expect(result.error).toBeUndefined();
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/tasks");
  });
});

describe("task due dates (UX-133)", () => {
  it("stores a one-off's due date as that calendar day", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskCreateMock.mockResolvedValue({ id: "task-1" });

    const result = await createTaskAction({}, formData({ title: "Book the car service", dueDate: "2026-11-02" }));

    expect(result.error).toBeUndefined();
    expect(householdTaskCreateMock).toHaveBeenCalledWith({
      data: expect.objectContaining({ dueDate: new Date("2026-11-02T00:00:00.000Z") }),
    });
  });

  it("rejects a due date that isn't a real date", async () => {
    requireHouseholdMock.mockResolvedValue({ household });

    const result = await createTaskAction({}, formData({ title: "Book the car service", dueDate: "2026-02-30" }));

    expect(result.error).toBe("Due date must be a real date");
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });

  it("drops the date on a repeating task, whose due day is derived from its schedule", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskCreateMock.mockResolvedValue({ id: "task-1" });

    await createTaskAction(
      {},
      formData({ title: "Water the plants", recurrenceIntervalDays: "3", dueDate: "2026-11-02" }),
    );

    expect(householdTaskCreateMock).toHaveBeenCalledWith({ data: expect.objectContaining({ dueDate: null }) });
  });

  it("sets, changes and clears the date on edit", async () => {
    requireHouseholdMock.mockResolvedValue({ household });
    householdTaskFindFirstMock.mockResolvedValue({ id: "task-1", recurrenceIntervalDays: null });
    const base = { assignedToMemberId: null, recurrenceIntervalDays: null, rotationMemberIds: [] };

    await updateTaskAction("task-1", { ...base, dueDate: "2026-11-02" });
    expect(householdTaskUpdateMock).toHaveBeenLastCalledWith({
      where: { id: "task-1" },
      data: expect.objectContaining({ dueDate: new Date("2026-11-02T00:00:00.000Z") }),
    });

    await updateTaskAction("task-1", { ...base, dueDate: "" });
    expect(householdTaskUpdateMock).toHaveBeenLastCalledWith({
      where: { id: "task-1" },
      data: expect.objectContaining({ dueDate: null }),
    });

    await updateTaskAction("task-1", { ...base, recurrenceIntervalDays: 7, dueDate: "2026-11-02" });
    expect(householdTaskUpdateMock).toHaveBeenLastCalledWith({
      where: { id: "task-1" },
      data: expect.objectContaining({ dueDate: null }),
    });
  });
});

describe("skipTaskAction (GAP-60)", () => {
  const openRecurring = {
    id: "task-1",
    completedAt: null,
    recurrenceIntervalDays: 2,
    recurrenceAnchorAt: null,
    skippedUntil: null,
    createdAt: new Date("2026-08-01T09:00:00.000Z"),
  };

  it("looks the task up within the session household only", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue(null);

    const result = await skipTaskAction("task-in-other-household");

    expect(householdTaskFindFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "task-in-other-household", householdId: "household-1" } }),
    );
    expect(result.error).toBe("Task not found");
    expect(householdTaskUpdateManyMock).not.toHaveBeenCalled();
  });

  it("rejects a task that does not repeat", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({ ...openRecurring, recurrenceIntervalDays: null });

    const result = await skipTaskAction("task-1");

    expect(result.error).toBe("Only repeating tasks can be skipped");
    expect(householdTaskUpdateManyMock).not.toHaveBeenCalled();
  });

  it("sets skippedUntil one interval from now and writes no completion", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue(openRecurring);
    const before = Date.now();

    const result = await skipTaskAction("task-1");

    expect(result.error).toBeUndefined();
    const call = householdTaskUpdateManyMock.mock.calls[0][0];
    expect(call.where).toEqual({ id: "task-1", householdId: "household-1", skippedUntil: null });
    // Only skippedUntil: completedAt and completedByMemberId feed the recap and "Last done by".
    expect(Object.keys(call.data)).toEqual(["skippedUntil"]);
    const until = call.data.skippedUntil.getTime();
    expect(until).toBeGreaterThanOrEqual(before + 2 * 86_400_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 2 * 86_400_000);
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/tasks");
  });

  it("leaves a task that is already closed alone", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({
      ...openRecurring,
      completedAt: new Date(),
      recurrenceIntervalDays: 7,
    });

    const result = await skipTaskAction("task-1");

    expect(result.error).toBeUndefined();
    expect(householdTaskUpdateManyMock).not.toHaveBeenCalled();
  });
});

describe("unskipTaskAction (GAP-60)", () => {
  it("restores the previous value within the session household", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    const previous = new Date("2020-01-01T00:00:00.000Z");

    await unskipTaskAction("task-1", previous);
    await unskipTaskAction("task-1", null);

    expect(householdTaskUpdateManyMock).toHaveBeenNthCalledWith(1, {
      where: { id: "task-1", householdId: "household-1" },
      data: { skippedUntil: previous },
    });
    expect(householdTaskUpdateManyMock).toHaveBeenNthCalledWith(2, {
      where: { id: "task-1", householdId: "household-1" },
      data: { skippedUntil: null },
    });
  });

  it("refuses a restore date in the future", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });

    const result = await unskipTaskAction("task-1", new Date(Date.now() + 86_400_000));

    expect(result.error).toBeTruthy();
    expect(householdTaskUpdateManyMock).not.toHaveBeenCalled();
  });
});

// Acorn stash: while the game is on, every tick writes a TaskCompletion row
// in the tick's own transaction, and the undo (an un-tick) removes exactly
// that row.
describe("toggleTaskCompletedAction completion history (acorn stash)", () => {
  beforeEach(() => {
    householdFindUniqueMock.mockResolvedValue({ acornStashEnabled: true });
  });

  it("writes no row while the household has the game off", async () => {
    householdFindUniqueMock.mockResolvedValue({ acornStashEnabled: false });
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({ ...notRotating, ...noHistory, id: "task-1", completedAt: null, recurrenceIntervalDays: null });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });

    const result = await toggleTaskCompletedAction("task-1");

    // The tick itself still lands...
    expect(result).toEqual({});
    expect(householdTaskUpdateManyMock).toHaveBeenCalledTimes(1);
    // ...but leaves no history, so turning the game on starts from zero.
    expect(taskCompletionCreateMock).not.toHaveBeenCalled();
    // The switch is read for this household only, inside the tick's transaction.
    expect(householdFindUniqueMock).toHaveBeenCalledWith({
      where: { id: "household-1" },
      select: { acornStashEnabled: true },
    });
  });

  it("writes a completion row for the caller's member, at the same instant as the tick", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({ ...notRotating, ...noHistory, id: "task-1", completedAt: null, recurrenceIntervalDays: null });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    expect(taskCompletionCreateMock).toHaveBeenCalledTimes(1);
    const { data } = taskCompletionCreateMock.mock.calls[0][0];
    expect(data).toEqual({
      householdId: "household-1",
      taskId: "task-1",
      memberId: "member-1",
      completedAt: expect.any(Date),
      acorns: 1,
    });
    // The same instant the task's completedAt was set to, so undo can match it.
    expect(data.completedAt).toBe(householdTaskUpdateManyMock.mock.calls[0][0].data.completedAt);
    // Inside the tick's transaction.
    expect(transactionMock).toHaveBeenCalledTimes(1);
    // The page drops an acorn on the pile only when told the tick earned one.
    expect(result).toEqual({ earnedAcorn: true });
  });

  // A late untick keeps its row and restores the task's earlier completedAt,
  // so the kept row is newer than it: the next tick earns nothing.
  const lateUntickedRecurring = {
    ...notRotating,
    ...noHistory,
    id: "task-1",
    // The completion the late untick put back: long enough ago that a daily
    // repeat reads as open.
    completedAt: new Date("2020-01-01T00:00:00.000Z"),
    completedByMemberId: "member-1",
    recurrenceIntervalDays: 1,
    recurrenceAnchorAt: null,
    skippedUntil: null,
    createdAt: new Date("2019-12-01T00:00:00.000Z"),
  };

  it("records a re-tick after a late untick with 0 acorns", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    householdTaskFindFirstMock.mockResolvedValue(lateUntickedRecurring);
    // The row the late untick kept.
    taskCompletionFindFirstMock.mockResolvedValue({ id: "kept" });

    const result = await toggleTaskCompletedAction("task-1");

    // Looked for a row newer than the task's current completedAt, for this
    // household and task only.
    expect(taskCompletionFindFirstMock).toHaveBeenCalledWith({
      where: {
        householdId: "household-1",
        taskId: "task-1",
        completedAt: { gt: lateUntickedRecurring.completedAt },
      },
      select: { id: true },
    });
    expect(taskCompletionCreateMock).toHaveBeenCalledWith({
      data: expect.objectContaining({ taskId: "task-1", memberId: "member-1", acorns: 0 }),
    });
    expect(result).toEqual({});
  });

  it("a later repeat of a recurring task, with no newer row, earns 1", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    householdTaskFindFirstMock.mockResolvedValue(lateUntickedRecurring);
    taskCompletionFindFirstMock.mockResolvedValue(null);

    const result = await toggleTaskCompletedAction("task-1");

    expect(taskCompletionCreateMock).toHaveBeenCalledWith({
      data: expect.objectContaining({ taskId: "task-1", acorns: 1 }),
    });
    expect(result).toEqual({ earnedAcorn: true });
  });

  it("a first tick unticked late (completedAt back to null) makes any row for the task count as newer", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    householdTaskFindFirstMock.mockResolvedValue({ ...notRotating, ...noHistory, id: "task-1", completedAt: null, recurrenceIntervalDays: null });
    taskCompletionFindFirstMock.mockResolvedValue({ id: "kept" });

    await toggleTaskCompletedAction("task-1");

    expect(taskCompletionFindFirstMock).toHaveBeenCalledWith({
      where: { householdId: "household-1", taskId: "task-1" },
      select: { id: true },
    });
    expect(taskCompletionCreateMock).toHaveBeenCalledWith({ data: expect.objectContaining({ acorns: 0 }) });
  });

  it("earns again on every tick of a recurring task", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    // Done long enough ago that a daily repeat is open again.
    householdTaskFindFirstMock.mockResolvedValue({
      ...notRotating,
      ...noHistory,
      id: "task-1",
      completedAt: new Date("2020-01-01T00:00:00.000Z"),
      completedByMemberId: "member-1",
      recurrenceIntervalDays: 1,
      recurrenceAnchorAt: null,
      skippedUntil: null,
      createdAt: new Date("2019-12-01T00:00:00.000Z"),
    });

    await toggleTaskCompletedAction("task-1");

    expect(taskCompletionCreateMock).toHaveBeenCalledTimes(1);
    expect(taskCompletionDeleteManyMock).not.toHaveBeenCalled();
  });

  it("writes no row when another tick got there first", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({ ...notRotating, ...noHistory, id: "task-1", completedAt: null, recurrenceIntervalDays: null });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    householdTaskUpdateManyMock.mockResolvedValue({ count: 0 });

    await toggleTaskCompletedAction("task-1");

    expect(taskCompletionCreateMock).not.toHaveBeenCalled();
  });

  it("writes nothing for a task in another household", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue(null);

    await toggleTaskCompletedAction("task-in-other-household");

    expect(taskCompletionCreateMock).not.toHaveBeenCalled();
    expect(taskCompletionDeleteManyMock).not.toHaveBeenCalled();
  });

  it("undo removes exactly the row the tick wrote, scoped to the household", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-2" });
    const tickedAt = new Date();
    householdTaskFindFirstMock.mockResolvedValue({
      ...notRotating,
      id: "task-1",
      completedAt: tickedAt,
      completedByMemberId: "member-1",
      previousCompletedAt: new Date("2020-01-01T00:00:00.000Z"),
      previousCompletedByMemberId: null,
      recurrenceIntervalDays: 3,
      recurrenceAnchorAt: null,
      skippedUntil: null,
      createdAt: new Date("2019-12-01T00:00:00.000Z"),
    });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    expect(taskCompletionDeleteManyMock).toHaveBeenCalledWith({
      where: { householdId: "household-1", taskId: "task-1", completedAt: tickedAt },
    });
    expect(taskCompletionCreateMock).not.toHaveBeenCalled();
  });

  // The owner's rule: only the toast's Undo of a recent tick takes the acorn
  // back. The Undo and a later untick are the same call, told apart by the
  // tick's age against TASK_UNDO_WINDOW_MS (the toast plus a grace).
  const oneOffDoneAgo = (ms: number) => ({
    ...notRotating,
    ...noHistory,
    id: "task-1",
    completedAt: new Date(Date.now() - ms),
    completedByMemberId: "member-1",
    recurrenceIntervalDays: null,
  });

  it("an Undo pressed late in the toast, within the grace, still takes the acorn back", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    // After the toast's own 5 s (its timer pauses on hover or a hidden tab).
    const task = oneOffDoneAgo(TASK_UNDO_WINDOW_MS - 2000);
    householdTaskFindFirstMock.mockResolvedValue(task);

    await toggleTaskCompletedAction("task-1");

    expect(taskCompletionDeleteManyMock).toHaveBeenCalledWith({
      where: { householdId: "household-1", taskId: "task-1", completedAt: task.completedAt },
    });
  });

  it("unticking a task after the undo window reopens it but keeps the acorn", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue(oneOffDoneAgo(60 * 60 * 1000));

    const result = await toggleTaskCompletedAction("task-1");

    expect(result.error).toBeUndefined();
    // The task itself is still put back as the untick asks...
    expect(householdTaskUpdateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ completedAt: null, completedByMemberId: null }) }),
    );
    // ...but the completion, and its acorn, stay.
    expect(taskCompletionDeleteManyMock).not.toHaveBeenCalled();
  });

  it("an undo that lost the race removes nothing", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({
      ...notRotating,
      ...noHistory,
      id: "task-1",
      completedAt: new Date(),
      completedByMemberId: "member-1",
      recurrenceIntervalDays: null,
    });
    householdTaskUpdateManyMock.mockResolvedValue({ count: 0 });

    await toggleTaskCompletedAction("task-1");

    expect(taskCompletionDeleteManyMock).not.toHaveBeenCalled();
  });

  it("reopening a task closed only by a skip leaves the history alone", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({
      ...notRotating,
      ...noHistory,
      id: "task-1",
      // Done long ago, so only the running skip keeps it closed.
      completedAt: new Date("2020-01-01T00:00:00.000Z"),
      completedByMemberId: "member-1",
      recurrenceIntervalDays: 1,
      recurrenceAnchorAt: null,
      skippedUntil: new Date(Date.now() + 60 * 60 * 1000),
      createdAt: new Date("2019-12-01T00:00:00.000Z"),
    });

    await toggleTaskCompletedAction("task-1");

    expect(taskCompletionDeleteManyMock).not.toHaveBeenCalled();
    expect(taskCompletionCreateMock).not.toHaveBeenCalled();
  });
});

describe("toggleTaskCompletedAction on a skipped task (GAP-60)", () => {
  const lastDone = new Date("2026-09-01T12:00:00.000Z");
  const skippedRow = {
    ...notRotating,
    id: "task-1",
    completedAt: lastDone,
    completedByMemberId: "member-1",
    previousCompletedAt: null,
    previousCompletedByMemberId: "member-0",
    recurrenceIntervalDays: 1,
    skippedUntil: new Date(Date.now() + 86_400_000),
  };

  it("un-completing clears skippedUntil and keeps completedAt and its completer", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue(skippedRow);

    await toggleTaskCompletedAction("task-1");

    const call = householdTaskUpdateManyMock.mock.calls[0][0];
    expect(call.data).toEqual({ skippedUntil: null });
    expect(call.where).toMatchObject({ completedAt: lastDone, skippedUntil: skippedRow.skippedUntil });
  });

  it("only lifts the skip of a never-done task moved to a later day", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdTaskFindFirstMock.mockResolvedValue({
      ...skippedRow,
      completedAt: null,
      completedByMemberId: null,
      previousCompletedByMemberId: null,
      recurrenceIntervalDays: 7,
      recurrenceAnchorAt: new Date(Date.now() + 3 * 86_400_000),
      createdAt: new Date(),
      assignedToMemberId: "member-1",
      rotationMemberIds: ["member-1", "member-2"],
      // As the edit that moved it stored it: the assignee.
      rotationPreviousAssigneeId: "member-1",
    });

    await toggleTaskCompletedAction("task-1");

    expect(householdTaskUpdateManyMock.mock.calls[0][0].data).toEqual({ skippedUntil: null });
  });

  it("clears a skip that has run out when the task is ticked", async () => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    householdTaskFindFirstMock.mockResolvedValue({ ...skippedRow, skippedUntil: new Date("2026-09-02T00:00:00.000Z") });

    await toggleTaskCompletedAction("task-1");

    const data = householdTaskUpdateManyMock.mock.calls[0][0].data;
    expect(data).toMatchObject({ skippedUntil: null });
    expect(data.completedAt).toBeInstanceOf(Date);
  });
});

describe("a task that uses up a pantry item (GAP-87)", () => {
  const linkedOpen = {
    ...notRotating,
    ...noHistory,
    id: "task-1",
    completedAt: null,
    recurrenceIntervalDays: 7,
    skippedUntil: null,
    consumesItemId: "item-1",
    consumesQuantity: 1,
  };

  beforeEach(() => {
    requireHouseholdMock.mockResolvedValue({ household, userId: "user-1" });
  });

  it("saves the link on create, after checking the item is this household's", async () => {
    inventoryItemFindFirstMock.mockResolvedValue({ id: "item-1" });

    const result = await createTaskAction(
      {},
      formData({ title: "Run the dishwasher", consumesItemId: "item-1", consumesQuantity: "0.333" }),
    );

    expect(result.error).toBeUndefined();
    expect(inventoryItemFindFirstMock).toHaveBeenCalledWith({
      where: { id: "item-1", householdId: "household-1" },
      select: { id: true },
    });
    expect(householdTaskCreateMock.mock.calls[0][0].data).toMatchObject({
      consumesItemId: "item-1",
      consumesQuantity: 0.33,
    });
  });

  it("reads an amount used typed with a decimal comma (UX-30)", async () => {
    inventoryItemFindFirstMock.mockResolvedValue({ id: "item-1" });

    const result = await createTaskAction(
      {},
      formData({ title: "Run the dishwasher", consumesItemId: "item-1", consumesQuantity: "0,5" }),
    );

    expect(result.error).toBeUndefined();
    expect(householdTaskCreateMock.mock.calls[0][0].data).toMatchObject({ consumesQuantity: 0.5 });
  });

  it("refuses another household's item (forged id)", async () => {
    inventoryItemFindFirstMock.mockResolvedValue(null);

    const result = await createTaskAction(
      {},
      formData({ title: "Run the dishwasher", consumesItemId: "foreign", consumesQuantity: "1" }),
    );

    expect(result.error).toBe("Item not found");
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });

  it("needs an amount above 0 with an item", async () => {
    for (const consumesQuantity of ["", "0", "-1"]) {
      const result = await createTaskAction(
        {},
        formData({ title: "Run the dishwasher", consumesItemId: "item-1", consumesQuantity }),
      );
      expect(result.error).toBe("Quantity must be greater than 0");
    }
    expect(householdTaskCreateMock).not.toHaveBeenCalled();
  });

  it("clears the link on edit when no item is sent, and leaves it alone when the field is omitted", async () => {
    householdTaskFindFirstMock.mockResolvedValue({ id: "task-1", recurrenceIntervalDays: null });
    const base = { assignedToMemberId: null, recurrenceIntervalDays: null, rotationMemberIds: [] };

    await updateTaskAction("task-1", { ...base, consumesItemId: null, consumesQuantity: null });
    expect(householdTaskUpdateMock.mock.calls[0][0].data).toMatchObject({ consumesItemId: null, consumesQuantity: null });

    await updateTaskAction("task-1", base);
    expect(householdTaskUpdateMock.mock.calls[1][0].data).not.toHaveProperty("consumesItemId");
    expect(inventoryItemFindFirstMock).not.toHaveBeenCalled();
  });

  it("uses the item up in the tick's transaction and names it for the toast", async () => {
    householdTaskFindFirstMock.mockResolvedValue(linkedOpen);
    householdMemberFindFirstMock.mockResolvedValue({ id: "member-1" });
    const used = { itemName: "Dishwasher tablets", quantity: 1, unit: "pcs" };
    consumeTaskItemMock.mockResolvedValue({ used, autoAdded: null });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result).toEqual({ used });
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(consumeTaskItemMock).toHaveBeenCalledWith(expect.anything(), {
      householdId: "household-1",
      userId: "user-1",
      taskId: "task-1",
      itemId: "item-1",
      quantity: 1,
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/inventory");
  });

  it("uses nothing when the tick lost the race (a double tap, or two members at once)", async () => {
    householdTaskFindFirstMock.mockResolvedValue(linkedOpen);
    householdTaskUpdateManyMock.mockResolvedValue({ count: 0 });

    const result = await toggleTaskCompletedAction("task-1");

    expect(result).toEqual({});
    expect(consumeTaskItemMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalledWith("/dashboard/inventory");
  });

  it("un-ticking puts the item back, only when its own write matched", async () => {
    const ticked = { ...linkedOpen, completedAt: new Date(), completedByMemberId: "member-1" };
    householdTaskFindFirstMock.mockResolvedValue(ticked);
    restoreTaskItemMock.mockResolvedValue(true);

    expect(await toggleTaskCompletedAction("task-1")).toEqual({});
    expect(restoreTaskItemMock).toHaveBeenCalledWith(expect.anything(), {
      householdId: "household-1",
      userId: "user-1",
      taskId: "task-1",
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/inventory");

    restoreTaskItemMock.mockClear();
    householdTaskUpdateManyMock.mockResolvedValue({ count: 0 });
    await toggleTaskCompletedAction("task-1");
    expect(restoreTaskItemMock).not.toHaveBeenCalled();
  });

  it("skipping, and un-ticking a skip, use and restore nothing", async () => {
    householdTaskFindFirstMock.mockResolvedValue({ ...linkedOpen, recurrenceAnchorAt: null, createdAt: new Date() });
    await skipTaskAction("task-1");

    householdTaskFindFirstMock.mockResolvedValue({
      ...linkedOpen,
      recurrenceAnchorAt: null,
      createdAt: new Date("2026-08-01T12:00:00.000Z"),
      completedAt: new Date("2026-09-01T12:00:00.000Z"),
      skippedUntil: new Date(Date.now() + 86_400_000),
    });
    await toggleTaskCompletedAction("task-1");

    expect(consumeTaskItemMock).not.toHaveBeenCalled();
    expect(restoreTaskItemMock).not.toHaveBeenCalled();
  });
});
