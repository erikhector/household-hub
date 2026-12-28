// GAP-110: turns, weekday and "Uses up" on the task tools. The real Server
// Actions run behind spies, over a mocked Prisma, because what matters here
// is both what each tool sends and that the action then accepts or refuses
// it (another household's member, turns on a one-off). No database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const mocks = vi.hoisted(() => ({
  taskFindMany: vi.fn(),
  taskFindFirst: vi.fn(),
  taskCreate: vi.fn(),
  taskUpdate: vi.fn(),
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
vi.mock("@/lib/prisma", () => ({
  prisma: {
    householdTask: {
      findMany: mocks.taskFindMany,
      findFirst: mocks.taskFindFirst,
      create: mocks.taskCreate,
      update: mocks.taskUpdate,
    },
    householdMember: {
      findMany: async ({ where }: { where: Where }) => matching(members, where),
      findFirst: async ({ where }: { where: Where }) => matching(members, where)[0] ?? null,
    },
    inventoryItem: { findFirst: async ({ where }: { where: Where }) => matching(items, where)[0] ?? null },
  },
}));
vi.mock("@/lib/session", () => ({
  requireHousehold: vi.fn(async () => ({ household: { id: "h1" }, userId: "u1", role: "CONTRIBUTOR" })),
}));
vi.mock("@/lib/get-time-zone", () => ({ getTimeZone: vi.fn(async () => "Europe/Stockholm") }));
vi.mock("@/lib/household-cache", () => ({ invalidateHome: vi.fn() }));
vi.mock("@/lib/shopping/default-list", () => ({ revalidateAutoAdded: vi.fn() }));
vi.mock("@/app/dashboard/tasks/task-item-use", () => ({ consumeTaskItem: vi.fn(), restoreTaskItem: vi.fn() }));
vi.mock("@/app/dashboard/tasks/actions", async (importActual) => {
  const actual = await importActual<typeof import("@/app/dashboard/tasks/actions")>();
  return {
    ...actual,
    createTaskAction: vi.fn(actual.createTaskAction),
    updateTaskAction: vi.fn(actual.updateTaskAction),
  };
});

const { createTaskAction, updateTaskAction } = await import("@/app/dashboard/tasks/actions");
const { registerTaskTools } = await import("@/lib/mcp/tools/tasks");

const tools = new Map<string, (input: Record<string, unknown>) => Promise<CallToolResult>>();
registerTaskTools({
  registerTool: (name: string, _config: unknown, handler: (input: Record<string, unknown>) => Promise<CallToolResult>) => {
    tools.set(name, handler);
  },
} as never);

async function call(name: string, input: Record<string, unknown> = {}) {
  const result = await tools.get(name)!(input);
  const text = (result.content[0] as { text: string }).text;
  return { isError: result.isError ?? false, text, data: result.isError ? null : JSON.parse(text) };
}

// Bins, weekly on Tuesdays (anchored on Tuesday 1 December 2026), Anna and Bo
// taking turns with Bo up now, one tablet used per tick. Today is a Friday.
const bins = {
  id: "t1",
  title: "Bins",
  notes: null,
  completedAt: null,
  recurrenceIntervalDays: 7 as number | null,
  recurrenceAnchorAt: new Date("2026-11-30T23:00:00Z"),
  skippedUntil: null,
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
  stored({});
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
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
