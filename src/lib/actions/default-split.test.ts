// Tests src/lib/actions/default-split.ts (GAP-93): owner-only, every write
// scoped to the session's household, every member id re-checked against it,
// and only whole percentages summing to 100 saved. Prisma, the session and
// next/cache are mocked; no database is touched.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findManyMock, updateManyMock, transactionMock, requireHouseholdMock, revalidatePathMock } = vi.hoisted(
  () => ({
    findManyMock: vi.fn(),
    updateManyMock: vi.fn(async (args: unknown) => ({ args })),
    transactionMock: vi.fn(async (ops: unknown[]) => Promise.all(ops)),
    requireHouseholdMock: vi.fn(),
    revalidatePathMock: vi.fn(),
  }),
);

vi.mock("@/lib/prisma", () => ({
  prisma: {
    householdMember: { findMany: findManyMock, updateMany: updateManyMock },
    $transaction: transactionMock,
  },
}));
vi.mock("@/lib/session", () => ({ requireHousehold: requireHouseholdMock }));
vi.mock("next/cache", () => ({ revalidatePath: revalidatePathMock }));
// errors.ts resolves messages through getDictionary(); `{}` falls back to English.
vi.mock("@/lib/i18n/get-dictionary", () => ({ getDictionary: vi.fn(async () => ({})) }));

import { clearDefaultSplitAction, restoreDefaultSplitAction, setDefaultSplitAction } from "./default-split";

function form(rows: [string, string][]) {
  const fd = new FormData();
  for (const [id, weight] of rows) {
    fd.append("memberId", id);
    fd.append("weight", weight);
  }
  return fd;
}

beforeEach(() => {
  vi.clearAllMocks();
  requireHouseholdMock.mockResolvedValue({ household: { id: "hh-1" }, role: "OWNER" });
  findManyMock.mockResolvedValue([{ id: "m-1" }, { id: "m-2" }]);
});

describe("setDefaultSplitAction", () => {
  it("saves each member's weight, scoped to the session's household", async () => {
    const result = await setDefaultSplitAction({}, form([["m-1", "60"], ["m-2", "40"]]));

    expect(result).toEqual({});
    expect(findManyMock).toHaveBeenCalledWith({ where: { householdId: "hh-1" }, select: { id: true } });
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: "m-1", householdId: "hh-1" },
      data: { defaultSplitWeight: 60 },
    });
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: "m-2", householdId: "hh-1" },
      data: { defaultSplitWeight: 40 },
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard", "layout");
  });

  it("is owner-only", async () => {
    requireHouseholdMock.mockResolvedValue({ household: { id: "hh-1" }, role: "CONTRIBUTOR" });

    const result = await setDefaultSplitAction({}, form([["m-1", "60"], ["m-2", "40"]]));

    expect(result.error).toBe("Only the household owner can change the default split");
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("rejects shares that don't add up to 100", async () => {
    const result = await setDefaultSplitAction({}, form([["m-1", "60"], ["m-2", "30"]]));

    expect(result.error).toBe("The shares add up to 90%, not 100%");
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it.each(["60.5", "", "-10", "abc", "101"])("rejects %j as a share", async (bad) => {
    const result = await setDefaultSplitAction({}, form([["m-1", bad], ["m-2", "40"]]));

    expect(result.error).toBe("Enter each share as a whole percentage from 0 to 100");
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("refuses a member id from another household", async () => {
    const result = await setDefaultSplitAction({}, form([["m-1", "60"], ["other-hh-member", "40"]]));

    expect(result.error).toBeTruthy();
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("refuses a form that leaves out a member (someone joined since it loaded)", async () => {
    findManyMock.mockResolvedValue([{ id: "m-1" }, { id: "m-2" }, { id: "m-3" }]);

    const result = await setDefaultSplitAction({}, form([["m-1", "60"], ["m-2", "40"]]));

    expect(result.error).toBeTruthy();
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("refuses a member listed twice", async () => {
    const result = await setDefaultSplitAction({}, form([["m-1", "60"], ["m-1", "40"]]));

    expect(result.error).toBeTruthy();
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("accepts a 0 % member", async () => {
    findManyMock.mockResolvedValue([{ id: "m-1" }, { id: "m-2" }, { id: "m-3" }]);

    const result = await setDefaultSplitAction({}, form([["m-1", "60"], ["m-2", "40"], ["m-3", "0"]]));

    expect(result).toEqual({});
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: "m-3", householdId: "hh-1" },
      data: { defaultSplitWeight: 0 },
    });
  });
});

describe("clearDefaultSplitAction", () => {
  it("clears every weight in the session's household", async () => {
    const result = await clearDefaultSplitAction();

    expect(result).toEqual({});
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { householdId: "hh-1" },
      data: { defaultSplitWeight: null },
    });
  });

  it("is owner-only", async () => {
    requireHouseholdMock.mockResolvedValue({ household: { id: "hh-1" }, role: "CONTRIBUTOR" });

    const result = await clearDefaultSplitAction();

    expect(result.error).toBeTruthy();
    expect(updateManyMock).not.toHaveBeenCalled();
  });
});

describe("restoreDefaultSplitAction", () => {
  it("puts back each saved weight, unset members included, scoped to the session's household", async () => {
    const result = await restoreDefaultSplitAction([
      { memberId: "m-1", weight: 60 },
      { memberId: "m-2", weight: 40 },
      { memberId: "m-3", weight: null },
    ]);

    expect(result).toEqual({});
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: "m-1", householdId: "hh-1" },
      data: { defaultSplitWeight: 60 },
    });
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: "m-3", householdId: "hh-1" },
      data: { defaultSplitWeight: null },
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard", "layout");
  });

  it("restores weights that add up to less than 100 after a member left", async () => {
    const result = await restoreDefaultSplitAction([
      { memberId: "m-1", weight: 30 },
      { memberId: "m-2", weight: 20 },
    ]);

    expect(result).toEqual({});
    expect(updateManyMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["more than 100 in total", [{ memberId: "m-1", weight: 70 }, { memberId: "m-2", weight: 40 }]],
    ["no weight at all", [{ memberId: "m-1", weight: null }]],
    ["a member listed twice", [{ memberId: "m-1", weight: 60 }, { memberId: "m-1", weight: 40 }]],
    ["a fractional weight", [{ memberId: "m-1", weight: 60.5 }, { memberId: "m-2", weight: 39.5 }]],
    ["an empty list", []],
  ])("refuses %s", async (_label, rows) => {
    const result = await restoreDefaultSplitAction(rows);

    expect(result.error).toBeTruthy();
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("is owner-only", async () => {
    requireHouseholdMock.mockResolvedValue({ household: { id: "hh-1" }, role: "CONTRIBUTOR" });

    const result = await restoreDefaultSplitAction([{ memberId: "m-1", weight: 100 }]);

    expect(result.error).toBeTruthy();
    expect(updateManyMock).not.toHaveBeenCalled();
  });
});
