import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));

import { saveShelfRestock } from "./shelf-restock";

const milk = { name: "Milk", matchedItemId: "milk" };
const rice: { name: string; matchedItemId?: string } = { name: "Rice" };
const dropped = async (): Promise<never> => {
  throw new TypeError("Failed to fetch");
};

describe("saveShelfRestock", () => {
  it("updates the matched rows, creates the rest and leaves nothing to retry", async () => {
    const update = vi.fn(async () => ({ updated: 1, autoAdded: [] }));
    const create = vi.fn(async () => ({ added: 1 }));
    await expect(saveShelfRestock([milk, rice], { update, create }, "Dropped")).resolves.toEqual({
      error: undefined,
      updated: 1,
      added: 1,
      autoAdded: [],
      pending: [],
    });
    expect(update).toHaveBeenCalledWith([milk]);
    expect(create).toHaveBeenCalledWith([rice]);
  });

  it("sends nothing for a half with no rows", async () => {
    const update = vi.fn(async () => ({ updated: 1 }));
    const create = vi.fn(async () => ({ added: 1 }));
    await saveShelfRestock([rice], { update, create }, "Dropped");
    expect(update).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("keeps every row when both requests are dropped", async () => {
    const result = await saveShelfRestock([milk, rice], { update: dropped, create: dropped }, "Dropped");
    expect(result).toMatchObject({ error: "Dropped", updated: 0, added: 0, pending: [milk, rice] });
  });

  it("keeps only the rows of the request that was dropped", async () => {
    const created = await saveShelfRestock([milk, rice], { update: dropped, create: async () => ({ added: 1 }) }, "Dropped");
    expect(created).toMatchObject({ error: "Dropped", added: 1, pending: [milk] });

    const updated = await saveShelfRestock([milk, rice], { update: async () => ({ updated: 1 }), create: dropped }, "Dropped");
    expect(updated).toMatchObject({ error: "Dropped", updated: 1, pending: [rice] });
  });

  it("treats a refusal the same way, with its own message", async () => {
    const result = await saveShelfRestock(
      [milk, rice],
      { update: async () => ({ updated: 1 }), create: async () => ({ error: "Too many items" }) },
      "Dropped",
    );
    expect(result).toMatchObject({ error: "Too many items", updated: 1, pending: [rice] });
  });
});
