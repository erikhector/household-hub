import { beforeEach, describe, expect, it, vi } from "vitest";

const { isRouterSignal, clearOfflineShoppingData, clearSharedReceipt } = vi.hoisted(() => ({
  isRouterSignal: (error: unknown) => error instanceof Error && error.message === "NEXT_REDIRECT",
  clearOfflineShoppingData: vi.fn(async () => {}),
  clearSharedReceipt: vi.fn(async () => {}),
}));

vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => {
    if (isRouterSignal(error)) throw error;
  },
}));
vi.mock("@/lib/shopping/offline-cache", () => ({ clearOfflineShoppingData }));
vi.mock("@/lib/shopping/shared-receipt", () => ({ clearSharedReceipt }));

import { clearingOnSignOut } from "./sign-out-cleanup";

beforeEach(() => vi.clearAllMocks());

describe("clearingOnSignOut", () => {
  it("clears the device when the action signs out, and passes its redirect on", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    const action = clearingOnSignOut(async () => {
      throw redirect;
    });
    await expect(action()).rejects.toBe(redirect);
    expect(clearOfflineShoppingData).toHaveBeenCalledOnce();
    expect(clearSharedReceipt).toHaveBeenCalledOnce();
  });

  it("keeps everything when the action answers, as for a wrong password", async () => {
    const inner = vi.fn(async (_state: object, _formData: FormData) => ({ error: "Wrong password" }));
    const formData = new FormData();
    await expect(clearingOnSignOut(inner)({}, formData)).resolves.toEqual({ error: "Wrong password" });
    expect(inner).toHaveBeenCalledWith({}, formData);
    expect(clearOfflineShoppingData).not.toHaveBeenCalled();
    expect(clearSharedReceipt).not.toHaveBeenCalled();
  });

  it("keeps everything when the request never arrives", async () => {
    const dropped = new TypeError("Failed to fetch");
    const action = clearingOnSignOut(async () => {
      throw dropped;
    });
    await expect(action()).rejects.toBe(dropped);
    expect(clearOfflineShoppingData).not.toHaveBeenCalled();
    expect(clearSharedReceipt).not.toHaveBeenCalled();
  });
});
