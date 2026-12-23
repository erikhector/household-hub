// Tests src/lib/actions/hide-amounts.ts and its reader
// src/lib/get-hide-amounts.ts (GAP-97): hiding sets the cookie, showing
// removes it, and only "1" counts as hidden.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { setMock, deleteMock, getMock } = vi.hoisted(() => ({ setMock: vi.fn(), deleteMock: vi.fn(), getMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: setMock, delete: deleteMock, get: getMock }) }));

import { getHideAmounts } from "@/lib/get-hide-amounts";
import { setHideAmountsAction } from "./hide-amounts";

beforeEach(() => vi.clearAllMocks());

describe("setHideAmountsAction", () => {
  it("remembers the choice for a year", async () => {
    await setHideAmountsAction(true);
    expect(setMock).toHaveBeenCalledWith("hide_amounts", "1", { maxAge: 60 * 60 * 24 * 365, path: "/", sameSite: "lax" });
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("removes the cookie when the amounts are shown again", async () => {
    await setHideAmountsAction(false);
    expect(deleteMock).toHaveBeenCalledWith("hide_amounts");
    expect(setMock).not.toHaveBeenCalled();
  });

  it("stores nothing for a value that isn't true", async () => {
    await setHideAmountsAction("yes" as unknown as boolean);
    expect(setMock).not.toHaveBeenCalled();
  });
});

describe("getHideAmounts", () => {
  it("is on only for the value the action writes", async () => {
    getMock.mockReturnValue({ value: "1" });
    expect(await getHideAmounts()).toBe(true);
    getMock.mockReturnValue({ value: "0" });
    expect(await getHideAmounts()).toBe(false);
    getMock.mockReturnValue(undefined);
    expect(await getHideAmounts()).toBe(false);
  });
});
