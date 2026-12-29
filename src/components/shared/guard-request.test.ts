import { describe, expect, it, vi } from "vitest";

const { isRouterSignal } = vi.hoisted(() => ({
  isRouterSignal: (error: unknown) => error instanceof Error && error.message === "NEXT_REDIRECT",
}));

vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => {
    if (isRouterSignal(error)) throw error;
  },
}));

import { guardRequest } from "./guard-request";

type Result = { error?: string; added?: number };

describe("guardRequest", () => {
  it("passes the answer through, the action's own error included", async () => {
    await expect(guardRequest<Result>(async () => ({ added: 2 }), { error: "Dropped" })).resolves.toEqual({ added: 2 });
    await expect(guardRequest<Result>(async () => ({ error: "Not found" }), { error: "Dropped" })).resolves.toEqual({
      error: "Not found",
    });
  });

  it("answers the fallback when the request never arrives", async () => {
    await expect(
      guardRequest<Result>(async () => {
        throw new TypeError("Failed to fetch");
      }, { error: "Dropped" }),
    ).resolves.toEqual({ error: "Dropped" });
  });

  it("re-throws Next's redirect signal, so an expired session still lands on login", async () => {
    await expect(
      guardRequest<Result>(async () => {
        throw new Error("NEXT_REDIRECT");
      }, { error: "Dropped" }),
    ).rejects.toThrow("NEXT_REDIRECT");
  });
});
