// The shopping row's quantity stepper (quantity-actions.ts): the tenancy and
// active-list guard, validation, the compare-and-set write (a step lands on
// the server's amount, never below zero, never on a ticked row) and the
// revalidation. Prisma, the session, next/cache and the home cache are
// mocked — no database is touched.
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  requireHouseholdMock,
  shoppingListItemFindFirstMock,
  shoppingListItemUpdateManyMock,
  revalidatePathMock,
  invalidateHomeMock,
} = vi.hoisted(() => ({
  requireHouseholdMock: vi.fn(),
  shoppingListItemFindFirstMock: vi.fn(),
  shoppingListItemUpdateManyMock: vi.fn(async () => ({ count: 1 })),
  revalidatePathMock: vi.fn(),
  invalidateHomeMock: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    shoppingListItem: { findFirst: shoppingListItemFindFirstMock, updateMany: shoppingListItemUpdateManyMock },
  },
}));
vi.mock("@/lib/session", () => ({ requireHousehold: requireHouseholdMock }));
vi.mock("next/cache", () => ({ revalidatePath: revalidatePathMock }));
vi.mock("@/lib/household-cache", () => ({ invalidateHome: invalidateHomeMock }));
vi.mock("@/lib/actions/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actions/errors")>()),
  toFriendlyError: () => ({ error: "Something went wrong. Please try again." }),
}));

import { changeShoppingListItemQuantityAction } from "./quantity-actions";

const HOUSEHOLD = { id: "hh-1" };
requireHouseholdMock.mockResolvedValue({ household: HOUSEHOLD, userId: "user-1" });

const row = (quantity: number, purchased = false) => ({ id: "item-1", shoppingListId: "list-1", quantity, purchased });

afterEach(() => {
  vi.clearAllMocks();
  requireHouseholdMock.mockResolvedValue({ household: HOUSEHOLD, userId: "user-1" });
  shoppingListItemFindFirstMock.mockReset();
  shoppingListItemUpdateManyMock.mockReset();
  shoppingListItemUpdateManyMock.mockResolvedValue({ count: 1 });
});

describe("changeShoppingListItemQuantityAction", () => {
  it("finds the row only on an active list in the caller's household, and refuses one outside it", async () => {
    shoppingListItemFindFirstMock.mockResolvedValue(null);

    const result = await changeShoppingListItemQuantityAction("someone-elses-item", { by: 1 });

    expect(result.error).toBe("Item not found");
    expect(shoppingListItemFindFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "someone-elses-item", shoppingList: { householdId: "hh-1", status: "ACTIVE" } },
      }),
    );
    expect(shoppingListItemUpdateManyMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("adds a step to the amount the server holds, only while that amount and the unticked state hold", async () => {
    // Another member made it 5 since this screen showed 2: + makes it 6.
    shoppingListItemFindFirstMock.mockResolvedValue(row(5));

    const result = await changeShoppingListItemQuantityAction("item-1", { by: 1 });

    expect(result).toEqual({});
    expect(shoppingListItemUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "item-1", purchased: false, quantity: 5 },
      data: { quantity: 6 },
    });
    expect(invalidateHomeMock).toHaveBeenCalledWith("hh-1");
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard/shopping-list/list-1");
  });

  it("sets a picked amount, rounded to 2 decimals", async () => {
    shoppingListItemFindFirstMock.mockResolvedValue(row(1));

    await changeShoppingListItemQuantityAction("item-1", { to: 0.333 });

    expect(shoppingListItemUpdateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: { quantity: 0.33 } }),
    );
  });

  it("retries when the row moved between the read and the write", async () => {
    shoppingListItemFindFirstMock.mockResolvedValueOnce(row(2)).mockResolvedValueOnce(row(4));
    shoppingListItemUpdateManyMock.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

    const result = await changeShoppingListItemQuantityAction("item-1", { by: 1 });

    expect(result).toEqual({});
    expect(shoppingListItemUpdateManyMock).toHaveBeenLastCalledWith({
      where: { id: "item-1", purchased: false, quantity: 4 },
      data: { quantity: 5 },
    });
  });

  it("gives up with an error after three lost races", async () => {
    shoppingListItemFindFirstMock.mockResolvedValue(row(2));
    shoppingListItemUpdateManyMock.mockResolvedValue({ count: 0 });

    const result = await changeShoppingListItemQuantityAction("item-1", { by: 1 });

    expect(result.error).toBe("Something went wrong. Please try again.");
    expect(shoppingListItemUpdateManyMock).toHaveBeenCalledTimes(3);
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("refuses a step that would leave nothing to buy", async () => {
    shoppingListItemFindFirstMock.mockResolvedValue(row(1));

    const result = await changeShoppingListItemQuantityAction("item-1", { by: -1 });

    expect(result.error).toBe("Quantity must be greater than 0");
    expect(shoppingListItemUpdateManyMock).not.toHaveBeenCalled();
  });

  it("refuses a ticked-off row", async () => {
    shoppingListItemFindFirstMock.mockResolvedValue(row(2, true));

    const result = await changeShoppingListItemQuantityAction("item-1", { by: 1 });

    expect(result.error).toBe("A ticked-off item's amount can't be changed");
    expect(shoppingListItemUpdateManyMock).not.toHaveBeenCalled();
  });

  it.each([
    { by: 0 },
    { by: Number.NaN },
    { by: 100_001 },
    { to: 0 },
    { to: -1 },
    { to: 100_001 },
    { neither: 1 },
  ])("rejects %o without reading the row", async (change) => {
    const result = await changeShoppingListItemQuantityAction("item-1", change as never);

    expect(result.error).toBeDefined();
    expect(shoppingListItemFindFirstMock).not.toHaveBeenCalled();
  });

  it("turns a database failure into the friendly error", async () => {
    shoppingListItemFindFirstMock.mockResolvedValue(row(2));
    shoppingListItemUpdateManyMock.mockRejectedValue(new Error("db down"));

    const result = await changeShoppingListItemQuantityAction("item-1", { by: 1 });

    expect(result.error).toBe("Something went wrong. Please try again.");
  });
});
