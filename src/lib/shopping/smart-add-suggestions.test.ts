import { describe, expect, it } from "vitest";
import {
  createSmartAddMatcher,
  parseSmartAddInput,
  rankSmartAddSuggestions,
  rowsForSuggestion,
  smartAddSuggestionAmount,
  splitSmartAddInput,
  type SmartAddCandidate,
} from "./smart-add-suggestions";

function candidate(overrides: Partial<SmartAddCandidate> & { id: string; name: string }): SmartAddCandidate {
  return { unit: "pcs", stockStatus: "in", lastPurchasedAt: null, lastQuantity: null, lastUnit: null, ...overrides };
}

const names = (items: SmartAddCandidate[]) => items.map((item) => item.name);

describe("rankSmartAddSuggestions", () => {
  it("suggests nothing for an empty or punctuation-only query", () => {
    const candidates = [candidate({ id: "1", name: "Milk" })];
    expect(rankSmartAddSuggestions("", candidates)).toEqual([]);
    expect(rankSmartAddSuggestions("  !", candidates)).toEqual([]);
  });

  it("only returns names containing the query, case-insensitively", () => {
    const candidates = [
      candidate({ id: "1", name: "Mjölk" }),
      candidate({ id: "2", name: "Bröd" }),
      candidate({ id: "3", name: "Havremjölk" }),
    ];
    expect(names(rankSmartAddSuggestions("MJÖLK", candidates))).toEqual(["Mjölk", "Havremjölk"]);
  });

  it("ranks low/out-of-stock first, then previously bought by recency, then the rest", () => {
    const candidates = [
      candidate({ id: "other", name: "Milk powder" }),
      candidate({ id: "old", name: "Milk chocolate", lastPurchasedAt: 1_000 }),
      candidate({ id: "recent", name: "Milk (lactose free)", lastPurchasedAt: 5_000 }),
      candidate({ id: "low", name: "Milk 1L", stockStatus: "low" }),
      candidate({ id: "out", name: "Milk 3%", stockStatus: "out", lastPurchasedAt: 2_000 }),
    ];
    expect(rankSmartAddSuggestions("milk", candidates).map((c) => c.id)).toEqual([
      "out",
      "low",
      "recent",
      "old",
      "other",
    ]);
  });

  it("prefers a name that starts with the query over a later word over mid-word, within a tier", () => {
    const candidates = [
      candidate({ id: "mid", name: "Havremjölk", lastPurchasedAt: 9_000 }),
      candidate({ id: "word", name: "Laktosfri mjölk", lastPurchasedAt: 5_000 }),
      candidate({ id: "start", name: "Mjölk", lastPurchasedAt: 1_000 }),
    ];
    expect(rankSmartAddSuggestions("mjölk", candidates).map((c) => c.id)).toEqual(["start", "word", "mid"]);
  });

  it("puts an exact name first, whatever its stock or history", () => {
    const candidates = [
      candidate({ id: "milk", name: "Mjölk 3%", stockStatus: "out" }),
      candidate({ id: "flour", name: "Mjöl" }),
    ];
    expect(rankSmartAddSuggestions("mjöl", candidates).map((c) => c.id)).toEqual(["flour", "milk"]);
  });

  it("never lets match quality lift an item above a higher tier", () => {
    const candidates = [
      candidate({ id: "prefix-in-stock", name: "Mjölk 3%" }),
      candidate({ id: "mid-word-low", name: "Havremjölk", stockStatus: "low" }),
    ];
    expect(rankSmartAddSuggestions("mjölk", candidates).map((c) => c.id)).toEqual([
      "mid-word-low",
      "prefix-in-stock",
    ]);
  });

  it("drops excluded ids (already pending on the list) and caps at the limit", () => {
    const candidates = Array.from({ length: 10 }, (_, i) => candidate({ id: `${i}`, name: `Apple ${i}` }));
    const result = rankSmartAddSuggestions("apple", candidates, { limit: 3, excludeIds: new Set(["0"]) });
    expect(result.map((c) => c.id)).toEqual(["1", "2", "3"]);
  });
});

describe("parseSmartAddInput", () => {
  it("turns the brief's example into three rows, leaving the unit out where none was typed", () => {
    expect(parseSmartAddInput("2 l mjölk, bröd, 6 ägg")).toEqual([
      { name: "mjölk", quantity: 2, unit: "l" },
      { name: "bröd", quantity: 1 },
      { name: "ägg", quantity: 6 },
    ]);
  });

  it("returns nothing for blank input", () => {
    expect(parseSmartAddInput(" , ")).toEqual([]);
  });
});

describe("brackets (UX-88)", () => {
  it("adds two rows with the brackets intact", () => {
    expect(parseSmartAddInput("dishwasher tablets (lemon-free, 120 st), paper towels")).toEqual([
      { name: "dishwasher tablets (lemon-free, 120 st)", quantity: 1 },
      { name: "paper towels", quantity: 1 },
    ]);
  });

  it("doesn't cut the autocomplete segment at a comma inside brackets", () => {
    expect(splitSmartAddInput("bröd, tablets (lemon-free, 120 st)")).toEqual({
      head: "bröd",
      current: { name: "tablets (lemon-free, 120 st)", quantity: 1, unit: "pcs" },
    });
  });
});

describe("splitSmartAddInput", () => {
  it("autocompletes only the segment after the last comma, with its count/unit parsed off", () => {
    expect(splitSmartAddInput("bröd, 2 l mj")).toEqual({
      head: "bröd",
      current: { name: "mj", quantity: 2, unit: "l" },
    });
  });

  it("doesn't cut the current segment at a decimal comma (UX-200)", () => {
    expect(splitSmartAddInput("bröd, 1,5 l mj")).toEqual({
      head: "bröd",
      current: { name: "mj", quantity: 1.5, unit: "l" },
    });
  });

  it("has no current segment right after a comma", () => {
    expect(splitSmartAddInput("bröd, ")).toEqual({ head: "bröd", current: null });
  });
});

describe("rowsForSuggestion", () => {
  const milk = candidate({ id: "inv-milk", name: "Mjölk", unit: "l" });

  it("links the picked item, in its usual unit when none was typed", () => {
    expect(rowsForSuggestion("mjö", milk)).toEqual([
      { name: "Mjölk", quantity: 1, unit: "l", inventoryItemId: "inv-milk" },
    ]);
  });

  it("keeps a typed count/unit and every finished item before it", () => {
    expect(rowsForSuggestion("bröd, 6 ägg, 2 dl mj", milk)).toEqual([
      { name: "bröd", quantity: 1 },
      { name: "ägg", quantity: 6 },
      { name: "Mjölk", quantity: 2, unit: "dl", inventoryItemId: "inv-milk" },
    ]);
  });

  // GAP-83: the amount last bought, when nothing is typed in front.
  const eggs = candidate({ id: "inv-eggs", name: "Ägg", unit: "pcs", lastQuantity: 12, lastUnit: "pcs" });

  it("uses the quantity last bought when nothing is typed in front", () => {
    expect(rowsForSuggestion("bröd, äg", eggs)).toEqual([
      { name: "bröd", quantity: 1 },
      { name: "Ägg", quantity: 12, unit: "pcs", inventoryItemId: "inv-eggs" },
    ]);
    expect(smartAddSuggestionAmount("äg", eggs)).toEqual({ quantity: 12, unit: "pcs" });
  });

  it("lets a typed count or unit win over the last quantity, an explicit 1 included", () => {
    expect(rowsForSuggestion("6 äg", eggs)).toEqual([
      { name: "Ägg", quantity: 6, unit: "pcs", inventoryItemId: "inv-eggs" },
    ]);
    expect(rowsForSuggestion("1 äg", eggs)).toEqual([
      { name: "Ägg", quantity: 1, unit: "pcs", inventoryItemId: "inv-eggs" },
    ]);
    expect(rowsForSuggestion("2 förp äg", eggs)).toEqual([
      { name: "Ägg", quantity: 2, unit: "förp", inventoryItemId: "inv-eggs" },
    ]);
  });

  it("falls back to 1 when the last purchase was in another unit than the usual one", () => {
    const milkInDl = candidate({ id: "inv-milk", name: "Mjölk", unit: "l", lastQuantity: 5, lastUnit: "dl" });
    expect(rowsForSuggestion("mj", milkInDl)).toEqual([
      { name: "Mjölk", quantity: 1, unit: "l", inventoryItemId: "inv-milk" },
    ]);
  });

  it("treats a leading list marker as nothing typed", () => {
    expect(rowsForSuggestion("- äg", eggs)).toEqual([
      { name: "Ägg", quantity: 12, unit: "pcs", inventoryItemId: "inv-eggs" },
    ]);
  });
});

describe("createSmartAddMatcher", () => {
  const items = [
    { id: "flour", name: "Mjöl" },
    { id: "milk", name: "Mjölk 3%" },
    { id: "oat", name: "Havremjölk" },
    { id: "tomatoes", name: "Tomatoes" },
    { id: "choc", name: "Milk chocolate" },
    { id: "bread", name: "Sourdough bread" },
  ];
  const match = (name: string, candidates = items) => createSmartAddMatcher(candidates)(name)?.item.id ?? null;

  it("prefers an exact (normalized) name", () => {
    expect(match("MJÖL")).toBe("flour");
  });

  it("links a learned alias after the exact name (MATCH-5)", () => {
    const aliases = [
      { normalizedName: "mellanmjölk", inventoryItemId: "milk" },
      { normalizedName: "mjöl", inventoryItemId: "oat" },
      { normalizedName: "mjölk", inventoryItemId: null },
    ];
    const withAliases = (name: string) => createSmartAddMatcher(items, aliases)(name)?.item.id ?? null;
    expect(withAliases("Mellanmjölk")).toBe("milk");
    expect(withAliases("mjöl")).toBe("flour");
    // An untracked alias links nothing and leaves the other steps to it.
    expect(withAliases("mjölk")).toBe("milk");
  });

  it("converges a bare name on the one item that only adds a size/strength", () => {
    // Bigram overlap alone would pick Mjöl (0.86) over Mjölk 3% (0.8).
    expect(createSmartAddMatcher(items)("mjölk")).toEqual({ item: items[1], guessed: false });
  });

  it("doesn't treat an extra word as a size", () => {
    expect(match("milk")).toBeNull();
  });

  it("creates rather than guesses when two items only add a size", () => {
    expect(match("mjölk", [...items, { id: "milk-light", name: "Mjölk 0,5%" }])).toBeNull();
  });

  // A8: a plural fold over-generates ("cream" → Creamer), so it's a visible
  // guess; a size fold links silently, as smart add always did.
  it("links a plural fold only as a visible guess, and a size fold silently", () => {
    expect(createSmartAddMatcher(items)("tomatoe")).toEqual({ item: items[3], guessed: true });
    const creamer = [{ id: "creamer", name: "Creamer" }];
    expect(createSmartAddMatcher(creamer)("cream")).toEqual({ item: creamer[0], guessed: true });
    const milk3 = [{ id: "milk3", name: "Mjölk 3%" }];
    expect(createSmartAddMatcher(milk3)("mjölk")).toEqual({ item: milk3[0], guessed: false });
  });

  it("links a lone fuzzy hit only as a visible guess", () => {
    expect(createSmartAddMatcher(items)("Sourdough bred")).toEqual({ item: items[5], guessed: true });
    // The known case: "mjöl" with only Mjölk in the pantry is a guess the
    // bar shows ("Linked mjöl to Mjölk, a best guess · Change").
    const onlyMilk = [{ id: "mjolk", name: "Mjölk" }];
    expect(createSmartAddMatcher(onlyMilk)("mjöl")).toEqual({ item: onlyMilk[0], guessed: true });
    expect(match("kaffe")).toBeNull();
  });

  it("matches nothing for a blank name", () => {
    expect(match("  ")).toBeNull();
  });
});
