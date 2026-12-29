// The task tools: turns, weekday and "Uses up" (GAP-110), and done, skip and
// delete (MAINT-143). The real Server Actions run behind spies, over a mocked
// Prisma, because what matters here is both what each tool sends and that the
// action then accepts or refuses it (another household's member, turns on a
// one-off) or leaves the chore as asked (done after a skip). No database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const mocks = vi.hoisted(() => ({
  taskFindMany: vi.fn(),
  taskFindFirst: vi.fn(),
  taskCreate: vi.fn(),
  taskUpdate: vi.fn(),
  taskUpdateMany: vi.fn(),
  taskDeleteMany: vi.fn(),
  completionCreate: vi.fn(),
  consumeTaskItem: vi.fn(),
}));

// Who and what is in which household; the lookups below filter on it as the
// database would, so an unscoped query would find the other household's.
const members = [
  { id: "anna", householdId: "h1" },
  { id: "bo", householdId: "h1" },
  { id: "cleo", householdId: "h1" },
  { id: "stranger", householdId: "h2" },
];
const items = [
  { id: "tablets", householdId: "h1" },
  { id: "soap", householdId: "h1" },
  { id: "their-item", householdId: "h2" },
];
type Where = { id?: string | { in: string[] }; householdId?: string };
const matching = <T extends { id: string; householdId: string }>(rows: T[], where: Where) =>
  rows.filter(
    (row) =>
      (where.householdId === undefined || row.householdId === where.householdId) &&
      (where.id === undefined || (typeof where.id === "string" ? row.id === where.id : where.id.in.includes(row.id))),
  );

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), updateTag: vi.fn() }));
vi.mock("@/lib/prisma", () => {
  const prisma = {
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
    householdTask: {
      findMany: mocks.taskFindMany,
      findFirst: mocks.taskFindFirst,
      create: mocks.taskCreate,
      update: mocks.taskUpdate,
      updateMany: mocks.taskUpdateMany,
      deleteMany: mocks.taskDeleteMany,
    },
    household: { findUnique: async () => ({ acornStashEnabled: true }) },
    taskCompletion: { findFirst: async () => null, create: mocks.completionCreate, deleteMany: vi.fn() },
    householdMember: {
      findMany: async ({ where }: { where: Where }) => matching(members, where),
      findFirst: async ({ where }: { where: Where }) => matching(members, where)[0] ?? null,
    },
    inventoryItem: { findFirst: async ({ where }: { where: Where }) => matching(items, where)[0] ?? null },
  };
  return { prisma };
});
vi.mock("@/lib/session", () => ({
  requireHousehold: vi.fn(async () => ({ household: { id: "h1" }, userId: "u1", role: "CONTRIBUTOR" })),
}));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: vi.fn(async () => "Europe/Stockholm") }));
vi.mock("@/lib/household-cache", () => ({ invalidateHome: vi.fn() }));
vi.mock("@/lib/shopping/default-list", () => ({ revalidateAutoAdded: vi.fn() }));
vi.mock("@/app/dashboard/tasks/task-item-use", () => ({
  consumeTaskItem: mocks.consumeTaskItem,
  restoreTaskItem: vi.fn(),
}));
vi.mock("@/app/dashboard/tasks/actions", async (importActual) => {
  const actual = await importActual<typeof import("@/app/dashboard/tasks/actions")>();
  return {
    ...actual,
    createTaskAction: vi.fn(actual.createTaskAction),
    updateTaskAction: vi.fn(actual.updateTaskAction),
    toggleTaskCompletedAction: vi.fn(actual.toggleTaskCompletedAction),
  };
});

const { createTaskAction, toggleTaskCompletedAction, updateTaskAction } = await import("@/app/dashboard/tasks/actions");
const { registerTaskTools } = await import("@/lib/mcp/tools/tasks");

type Registered = {
  config: { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } };
  handler: (input: Record<string, unknown>) => Promise<CallToolResult>;
};
const tools = new Map<string, Registered>();
registerTaskTools({
  registerTool: (name: string, config: Registered["config"], handler: Registered["handler"]) => {
    tools.set(name, { config, handler });
  },
} as never);

async function call(name: string, input: Record<string, unknown> = {}) {
  const result = await tools.get(name)!.handler(input);
  const text = (result.content[0] as { text: string }).text;
  return { isError: result.isError ?? false, text, data: result.isError ? null : JSON.parse(text) };
}

// Bins, weekly on Tuesdays (anchored on Tuesday 1 December 2026), Anna and Bo
// taking turns with Bo up now, one tablet used per tick. Today is a Friday.
const bins = {
  id: "t1",
  title: "Bins",
  notes: null,
  completedAt: null as Date | null,
  recurrenceIntervalDays: 7 as number | null,
  recurrenceAnchorAt: new Date("2026-11-30T23:00:00Z"),
  skippedUntil: null as Date | null,
  createdAt: new Date("2026-11-26T10:00:00Z"),
  dueDate: null,
  assignedToMemberId: "bo" as string | null,
  rotationMemberIds: ["anna", "bo"],
  consumesItemId: "tablets" as string | null,
  consumesQuantity: 1 as number | null,
};
const oneOff = {
  ...bins,
  recurrenceIntervalDays: null,
  recurrenceAnchorAt: null,
  assignedToMemberId: null,
  rotationMemberIds: [],
  consumesItemId: null,
  consumesQuantity: null,
};
const stored = (task: Partial<typeof bins> | typeof oneOff) => mocks.taskFindFirst.mockResolvedValue({ ...bins, ...task });

/** What update_task sent to the action, and what the action then wrote. */
const sent = () => vi.mocked(updateTaskAction).mock.calls[0][1];
const written = () => mocks.taskUpdate.mock.calls[0][0].data;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-04T12:00:00Z"), toFake: ["Date"] });
  mocks.taskCreate.mockResolvedValue({ id: "new" });
  mocks.taskUpdate.mockResolvedValue({});
  mocks.consumeTaskItem.mockResolvedValue({ used: null, autoAdded: null });
  stored({});
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

/**
 * Keeps one task as the database would, for the tools that read it back
 * after a write: found by its id in its own household only, and changed by
 * an updateMany whose compare-and-set still matches. Returns its row now.
 */
function keep(task: Partial<typeof bins> = {}) {
  let row: Record<string, unknown> = { ...bins, householdId: "h1", previousCompletedAt: null, ...task };
  const same = (a: unknown, b: unknown) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
  const matches = (where: object) => Object.entries(where).every(([key, value]) => same(row[key], value));
  mocks.taskFindFirst.mockImplementation(async ({ where }: { where: object }) => (matches(where) ? { ...row } : null));
  mocks.taskUpdateMany.mockImplementation(async ({ where, data }: { where: object; data: object }) => {
    if (!matches(where)) return { count: 0 };
    row = { ...row, ...data };
    return { count: 1 };
  });
  return () => row;
}

describe("annotations", () => {
  it("marks the read read-only and the delete destructive", () => {
    expect(tools.get("list_tasks")!.config.annotations?.readOnlyHint).toBe(true);
    expect(tools.get("delete_task")!.config.annotations?.destructiveHint).toBe(true);
  });
});

describe("list_tasks", () => {
  const list = async (task: object) => {
    mocks.taskFindMany.mockResolvedValue([{ ...bins, consumesItem: { name: "Dishwasher tablets" }, ...task }]);
    return (await call("list_tasks")).data[0];
  };

  it("returns the turn order, weekday and linked item, scoped to the household", async () => {
    expect(await list({})).toMatchObject({
      takesTurns: true,
      turnMemberIds: ["anna", "bo"],
      weekday: "tuesday",
      usesUpItemId: "tablets",
      usesUpItemName: "Dishwasher tablets",
      usesUpQuantity: 1,
    });
    expect(mocks.taskFindMany.mock.calls[0][0].where).toEqual({ householdId: "h1" });
  });

  it("leaves former members out of the turn order", async () => {
    expect((await list({ rotationMemberIds: ["bo", "left", "stranger", "anna"] })).turnMemberIds).toEqual(["bo", "anna"]);
  });

  it("has no weekday unless the repeat is whole weeks, and no amount once the item is gone", async () => {
    expect(await list({ recurrenceIntervalDays: 10, consumesItemId: null, consumesItem: null })).toMatchObject({
      weekday: null,
      usesUpItemId: null,
      usesUpItemName: null,
      usesUpQuantity: null,
    });
  });

  it("says until when a chore is skipped, and nothing once the skip has run out", async () => {
    expect(await list({ skippedUntil: new Date("2026-12-11T12:00:00Z") })).toMatchObject({
      open: false,
      upcoming: false,
      skippedUntil: "2026-12-11T12:00:00.000Z",
      lastDoneAt: null,
    });
    expect(await list({ skippedUntil: new Date("2026-12-04T11:00:00Z") })).toMatchObject({ open: true, skippedUntil: null });
    expect(await list({})).toMatchObject({ open: true, skippedUntil: null });
  });

  it("leaves out a done one-off unless asked for it", async () => {
    mocks.taskFindMany.mockResolvedValue([
      { ...oneOff, completedAt: new Date("2026-12-03T09:00:00Z"), consumesItem: null },
    ]);
    expect((await call("list_tasks")).data).toEqual([]);
    expect((await call("list_tasks", { includeDone: true })).data).toMatchObject([
      { id: "t1", open: false, lastDoneAt: "2026-12-03T09:00:00.000Z" },
    ]);
  });
});

describe("create_task", () => {
  it("sends turns, weekday and the item it uses up to the action", async () => {
    const result = await call("create_task", {
      title: "Bins",
      repeatsEveryDays: 7,
      turnMemberIds: ["bo", "anna"],
      weekday: "sunday",
      usesUpItemId: "tablets",
      usesUpQuantity: 0.5,
    });
    expect(result.data).toMatchObject({ id: "new" });
    const form = vi.mocked(createTaskAction).mock.calls[0][1];
    expect(form.getAll("rotationMemberIds")).toEqual(["bo", "anna"]);
    expect(form.get("recurrenceWeekday")).toBe("0");
    expect(mocks.taskCreate.mock.calls[0][0].data).toMatchObject({
      householdId: "h1",
      rotationMemberIds: ["bo", "anna"],
      assignedToMemberId: "bo",
      consumesItemId: "tablets",
      consumesQuantity: 0.5,
      // The next Sunday, 6 December, at its start in Stockholm.
      recurrenceAnchorAt: new Date("2026-12-05T23:00:00Z"),
    });
  });

  it.each([
    ["without a repeat", {}],
    ["with a repeat of 10 days", { repeatsEveryDays: 10 }],
  ])("refuses a weekday %s", async (_label, repeat) => {
    const result = await call("create_task", { title: "Bins", weekday: "tuesday", ...repeat });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/whole weeks/);
    expect(createTaskAction).not.toHaveBeenCalled();
  });

  it("refuses an amount without an item", async () => {
    const result = await call("create_task", { title: "Bins", usesUpQuantity: 2 });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/usesUpItemId/);
    expect(createTaskAction).not.toHaveBeenCalled();
  });

  it.each([
    ["turns without a repeat", { turnMemberIds: ["anna", "bo"] }, "Only repeating tasks can take turns"],
    ["another household's member", { repeatsEveryDays: 7, turnMemberIds: ["anna", "stranger"] }, "Member not found"],
    ["another household's item", { usesUpItemId: "their-item", usesUpQuantity: 1 }, "Item not found"],
  ])("refuses %s", async (_label, input, message) => {
    expect(await call("create_task", { title: "Bins", ...input })).toMatchObject({ isError: true, text: message });
    expect(mocks.taskCreate).not.toHaveBeenCalled();
  });
});

describe("update_task", () => {
  it("refuses a task that isn't this household's", async () => {
    keep({ householdId: "h2" } as never);
    expect(await call("update_task", { taskId: "t1", title: "Mine" })).toMatchObject({ isError: true, text: "No such task." });
    expect(updateTaskAction).not.toHaveBeenCalled();
  });

  it("leaves turns, weekday and the linked item alone on a rename", async () => {
    expect((await call("update_task", { taskId: "t1", title: "Take out the bins" })).isError).toBe(false);
    expect(mocks.taskFindFirst.mock.calls[0][0].where).toEqual({ id: "t1", householdId: "h1" });
    expect(written()).toMatchObject({
      title: "Take out the bins",
      assignedToMemberId: "bo",
      rotationMemberIds: ["anna", "bo"],
      recurrenceIntervalDays: 7,
    });
    for (const untouched of ["recurrenceAnchorAt", "consumesItemId", "consumesQuantity"]) {
      expect(written()).not.toHaveProperty(untouched);
    }
  });

  it("sends new turns, weekday and item to the action", async () => {
    await call("update_task", {
      taskId: "t1",
      turnMemberIds: ["cleo", "bo", "anna"],
      weekday: "saturday",
      usesUpItemId: "soap",
      usesUpQuantity: 2,
    });
    expect(sent()).toMatchObject({
      rotationMemberIds: ["cleo", "bo", "anna"],
      recurrenceWeekday: 6,
      consumesItemId: "soap",
      consumesQuantity: 2,
    });
    // Saturday 5 December, at its start in Stockholm.
    expect(written().recurrenceAnchorAt).toEqual(new Date("2026-12-04T23:00:00Z"));
  });

  describe("turns", () => {
    it("drops a former member on a rename while two others are left", async () => {
      stored({ rotationMemberIds: ["anna", "left", "bo"] });
      expect((await call("update_task", { taskId: "t1", title: "Bins!" })).isError).toBe(false);
      expect(written()).toMatchObject({ rotationMemberIds: ["anna", "bo"], assignedToMemberId: "bo" });
    });

    it("ends the turns on a rename when only one member is left", async () => {
      stored({ rotationMemberIds: ["left", "bo"] });
      expect((await call("update_task", { taskId: "t1", title: "Bins!" })).isError).toBe(false);
      expect(written()).toMatchObject({ rotationMemberIds: [], assignedToMemberId: "bo" });
    });

    it("keeps the assignee who is in the new order, else starts with its first", async () => {
      await call("update_task", { taskId: "t1", turnMemberIds: ["cleo", "bo"] });
      expect(written().assignedToMemberId).toBe("bo");
      mocks.taskUpdate.mockClear();
      await call("update_task", { taskId: "t1", turnMemberIds: ["cleo", "anna"] });
      expect(written().assignedToMemberId).toBe("cleo");
    });

    it("starts with the assignee sent along", async () => {
      await call("update_task", { taskId: "t1", turnMemberIds: ["cleo", "bo"], assignedToMemberId: "cleo" });
      expect(written().assignedToMemberId).toBe("cleo");
    });

    it("clears them with an empty list, keeping the assignee", async () => {
      await call("update_task", { taskId: "t1", turnMemberIds: [] });
      expect(written()).toMatchObject({ rotationMemberIds: [], assignedToMemberId: "bo", recurrenceIntervalDays: 7 });
    });

    it("clears them when the repeat ends", async () => {
      expect((await call("update_task", { taskId: "t1", repeatsEveryDays: null })).isError).toBe(false);
      expect(written()).toMatchObject({ rotationMemberIds: [], recurrenceIntervalDays: null });
    });

    it.each([
      ["on a one-off", oneOff, {}],
      ["while ending the repeat", {}, { repeatsEveryDays: null }],
    ])("refuses turns sent %s", async (_label, task, input) => {
      stored(task);
      expect(await call("update_task", { taskId: "t1", turnMemberIds: ["anna", "bo"], ...input })).toMatchObject({
        isError: true,
        text: "Only repeating tasks can take turns",
      });
      expect(mocks.taskUpdate).not.toHaveBeenCalled();
    });

    it("refuses another household's member", async () => {
      expect(await call("update_task", { taskId: "t1", turnMemberIds: ["anna", "stranger"] })).toMatchObject({
        isError: true,
        text: "Member not found",
      });
      expect(mocks.taskUpdate).not.toHaveBeenCalled();
    });
  });

  describe("weekday", () => {
    it("is kept when the repeat goes from 7 to 14 days", async () => {
      await call("update_task", { taskId: "t1", repeatsEveryDays: 14 });
      expect(sent().recurrenceWeekday).toBe(2);
      // Never done, so it starts on the next Tuesday, 8 December.
      expect(written().recurrenceAnchorAt).toEqual(new Date("2026-12-07T23:00:00Z"));
    });

    it("falls back to the day the task was made when it has no anchor", async () => {
      stored({ recurrenceAnchorAt: null as never });
      await call("update_task", { taskId: "t1", repeatsEveryDays: 14 });
      expect(sent().recurrenceWeekday).toBe(4);
    });

    it.each([
      ["without a repeat", oneOff, {}],
      ["with a repeat of 10 days", {}, { repeatsEveryDays: 10 }],
    ])("is refused %s", async (_label, task, input) => {
      stored(task);
      const result = await call("update_task", { taskId: "t1", weekday: "tuesday", ...input });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/whole weeks/);
      expect(updateTaskAction).not.toHaveBeenCalled();
    });
  });

  describe("uses up", () => {
    it("applies an amount sent alone to the item already linked", async () => {
      await call("update_task", { taskId: "t1", usesUpQuantity: 3 });
      expect(written()).toMatchObject({ consumesItemId: "tablets", consumesQuantity: 3 });
    });

    it("keeps the amount when only the item changes", async () => {
      await call("update_task", { taskId: "t1", usesUpItemId: "soap" });
      expect(written()).toMatchObject({ consumesItemId: "soap", consumesQuantity: 1 });
    });

    it("clears the item and its amount with null", async () => {
      await call("update_task", { taskId: "t1", usesUpItemId: null });
      expect(written()).toMatchObject({ consumesItemId: null, consumesQuantity: null });
    });

    it.each([
      ["when none is linked", { consumesItemId: null }, {}],
      ["when the item is cleared in the same call", {}, { usesUpItemId: null }],
    ])("refuses an amount %s", async (_label, task, input) => {
      stored(task);
      const result = await call("update_task", { taskId: "t1", usesUpQuantity: 2, ...input });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/usesUpItemId/);
      expect(updateTaskAction).not.toHaveBeenCalled();
    });

    it("asks for an amount for a first item, ignoring one a deleted item left behind", async () => {
      stored({ consumesItemId: null, consumesQuantity: 5 });
      expect(await call("update_task", { taskId: "t1", usesUpItemId: "soap" })).toMatchObject({
        isError: true,
        text: "Quantity must be greater than 0",
      });
      expect(mocks.taskUpdate).not.toHaveBeenCalled();
    });

    it("refuses another household's item", async () => {
      expect(await call("update_task", { taskId: "t1", usesUpItemId: "their-item" })).toMatchObject({
        isError: true,
        text: "Item not found",
      });
      expect(mocks.taskUpdate).not.toHaveBeenCalled();
    });
  });
});

describe("set_task_done", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const skippedUntil = new Date("2026-12-11T12:00:00Z");

  it("completes an open chore, passing the turn on", async () => {
    const row = keep();
    expect((await call("set_task_done", { taskId: "t1", done: true })).data).toMatchObject({ ok: true, done: true });
    expect(row()).toMatchObject({ completedAt: now, assignedToMemberId: "anna" });
  });

  it("completes a chore whose first day is still ahead", async () => {
    const row = keep({ recurrenceAnchorAt: new Date("2026-12-07T23:00:00Z") });
    await call("set_task_done", { taskId: "t1", done: true });
    expect(row().completedAt).toEqual(now);
  });

  it("reopens a done one", async () => {
    const row = keep({ completedAt: new Date("2026-12-04T11:00:00Z") });
    expect((await call("set_task_done", { taskId: "t1", done: false })).data).toMatchObject({ ok: true, done: false });
    expect(row().completedAt).toBeNull();
  });

  it.each([
    ["done", { completedAt: new Date("2026-12-04T11:00:00Z") }, true],
    ["open", {}, false],
  ])("leaves a task that is already %s alone", async (_label, task, done) => {
    keep(task);
    expect((await call("set_task_done", { taskId: "t1", done })).data).toEqual({ ok: true, done });
    expect(toggleTaskCompletedAction).not.toHaveBeenCalled();
  });

  it("refuses a task that isn't this household's", async () => {
    keep({ householdId: "h2" } as never);
    expect(await call("set_task_done", { taskId: "t1", done: true })).toMatchObject({ isError: true, text: "No such task." });
    expect(toggleTaskCompletedAction).not.toHaveBeenCalled();
  });

  describe("on a skipped chore", () => {
    it("completes it: the turn moves on, the item is used and the acorn earned, once", async () => {
      const used = { name: "Dishwasher tablets", quantity: 1, unit: "pcs" };
      mocks.consumeTaskItem.mockResolvedValueOnce({ used, autoAdded: null });
      const row = keep({ skippedUntil });
      expect((await call("set_task_done", { taskId: "t1", done: true })).data).toEqual({
        ok: true,
        done: true,
        usedFromPantry: used,
      });
      expect(row()).toMatchObject({ completedAt: now, skippedUntil: null, assignedToMemberId: "anna" });
      expect(mocks.consumeTaskItem).toHaveBeenCalledTimes(1);
      expect(mocks.completionCreate).toHaveBeenCalledTimes(1);

      // Asked again, it is done already.
      await call("set_task_done", { taskId: "t1", done: true });
      expect(row().completedAt).toEqual(now);
    });

    it("completes one moved to a later weekday while skipped", async () => {
      const row = keep({ skippedUntil, recurrenceAnchorAt: new Date("2026-12-06T23:00:00Z") });
      await call("set_task_done", { taskId: "t1", done: true });
      expect(row()).toMatchObject({ completedAt: now, skippedUntil: null, assignedToMemberId: "anna" });
    });

    it("only lifts the skip when reopened, keeping the last completion", async () => {
      const completedAt = new Date("2026-11-24T12:00:00Z");
      const row = keep({ completedAt, skippedUntil });
      await call("set_task_done", { taskId: "t1", done: false });
      expect(row()).toMatchObject({ completedAt, skippedUntil: null, assignedToMemberId: "bo" });
    });

    it("stops when lifting the skip fails", async () => {
      const row = keep({ skippedUntil });
      vi.mocked(toggleTaskCompletedAction).mockResolvedValueOnce({ error: "Try again" });
      expect(await call("set_task_done", { taskId: "t1", done: true })).toMatchObject({ isError: true, text: "Try again" });
      expect(toggleTaskCompletedAction).toHaveBeenCalledTimes(1);
      expect(row()).toMatchObject({ completedAt: null, skippedUntil });
    });

    it("doesn't undo a tick someone else made while the skip was being lifted", async () => {
      const row = keep({ skippedUntil });
      vi.mocked(toggleTaskCompletedAction).mockImplementationOnce(async () => {
        await mocks.taskUpdateMany({ where: { id: "t1" }, data: { completedAt: now, skippedUntil: null } });
        return {};
      });
      expect((await call("set_task_done", { taskId: "t1", done: true })).data).toEqual({ ok: true, done: true });
      expect(toggleTaskCompletedAction).toHaveBeenCalledTimes(1);
      expect(row().completedAt).toEqual(now);
    });
  });
});

describe("skip_task", () => {
  it("skips an open chore for one interval without completing it", async () => {
    const row = keep();
    expect((await call("skip_task", { taskId: "t1" })).data).toEqual({ ok: true });
    expect(row()).toMatchObject({ skippedUntil: new Date("2026-12-11T12:00:00Z"), completedAt: null, assignedToMemberId: "bo" });
  });

  it.each([
    ["a task that isn't this household's", { householdId: "h2" }, "Task not found"],
    ["a one-off", { recurrenceIntervalDays: null }, "Only repeating tasks can be skipped"],
  ])("refuses %s", async (_label, task, message) => {
    keep(task as never);
    expect(await call("skip_task", { taskId: "t1" })).toMatchObject({ isError: true, text: message });
    expect(mocks.taskUpdateMany).not.toHaveBeenCalled();
  });
});

describe("delete_task", () => {
  it("deletes only within the session's household", async () => {
    mocks.taskDeleteMany.mockResolvedValue({ count: 1 });
    expect((await call("delete_task", { taskId: "t1" })).data).toEqual({ ok: true });
    expect(mocks.taskDeleteMany).toHaveBeenCalledWith({ where: { id: "t1", householdId: "h1" } });
  });
});
