// Tests the shared item resolver (src/lib/item-resolve.ts) every entry
// point uses to decide which InventoryItem a typed or imported name means.
// Pure — no mocks needed.
import { describe, expect, it } from "vitest";
import {
  createItemResolver,
  isConfidentResolution,
  isSuggestedResolution,
  isUntrackedStaple,
  RESOLVE_FUZZY_MIN_SCORE,
} from "@/lib/item-resolve";

const pantry = [
  { id: "egg", name: "Egg" },
  { id: "flour", name: "Mjöl" },
  { id: "milk3", name: "Mjölk 3%" },
  { id: "oat", name: "Havremjölk" },
  { id: "tomat", name: "Tomat" },
  { id: "tomatoes", name: "Tomatoes" },
  { id: "bread", name: "Sourdough bread" },
  { id: "choc", name: "Milk chocolate" },
];

const aliases = [
  { normalizedName: "ägg", inventoryItemId: "egg" },
  { normalizedName: "salt", inventoryItemId: null },
  { normalizedName: "saffran", inventoryItemId: "gone" },
];

describe("createItemResolver", () => {
  const resolve = createItemResolver(pantry, aliases);

  it.each([
    // name, item, confidence
    ["Egg", "egg", "exact"],
    ["  EGG. ", "egg", "exact"],
    ["eggs", "egg", "fold"],
    ["Ägg", "egg", "alias"],
    ["tomater", "tomat", "fold"],
    ["mjölk", "milk3", "fold"],
    ["Egg 12-pack", "egg", "fold"],
    ["tomatoe", "tomatoes", "fold"],
    ["Sourdough bred", "bread", "fuzzy"],
  ] as const)("resolves %j to %s (%s)", (name, itemId, confidence) => {
    expect(resolve(name)).toMatchObject({ item: { id: itemId }, confidence, alternatives: [] });
  });

  it.each(["Batteries", "milk", "salt", "saffran", "  "])("resolves %j to nothing", (name) => {
    // "milk" must not become "Milk chocolate" (an extra word isn't a size),
    // an untracked alias isn't a link, and an alias to a deleted item is
    // ignored.
    expect(resolve(name)).toBeNull();
  });

  it("doesn't fold one size onto another", () => {
    expect(isConfidentResolution(resolve("mjölk 1,5%"))).toBe(false);
  });

  it("scores exact and alias hits 1 and a fuzzy hit by its similarity", () => {
    expect(resolve("egg")?.score).toBe(1);
    expect(resolve("Ägg")?.score).toBe(1);
    const fuzzy = resolve("Sourdough bred")!;
    expect(fuzzy.score).toBeGreaterThanOrEqual(RESOLVE_FUZZY_MIN_SCORE);
    expect(fuzzy.score).toBeLessThan(1);
  });

  it("lets an exact name win over an alias", () => {
    const withAlias = createItemResolver(pantry, [{ normalizedName: "mjöl", inventoryItemId: "oat" }]);
    expect(withAlias("mjöl")).toMatchObject({ item: { id: "flour" }, confidence: "exact" });
  });

  // A8: a fold over-generates ("cream" → Creamer), so like a fuzzy hit it's
  // only a suggestion; exact names and aliases are the confident links.
  it("treats exact and alias hits as links and a lone fold or fuzzy hit as a suggestion", () => {
    for (const name of ["Egg", "Ägg"]) {
      expect(isConfidentResolution(resolve(name))).toBe(true);
      expect(isSuggestedResolution(resolve(name))).toBe(false);
    }
    for (const name of ["eggs", "mjölk"]) {
      expect(isConfidentResolution(resolve(name))).toBe(false);
      expect(isSuggestedResolution(resolve(name))).toBe(true);
    }
    expect(resolve("eggs")).toMatchObject({ confidence: "fold", fold: "plural" });
    expect(resolve("mjölk")).toMatchObject({ confidence: "fold", fold: "size" });
    const creamer = createItemResolver([
      { id: "creamer", name: "Creamer" },
      { id: "butter", name: "Butter" },
      { id: "rice", name: "Rice" },
    ]);
    for (const name of ["cream", "butt", "rices"]) {
      expect(isConfidentResolution(creamer(name))).toBe(false);
    }
    expect(isConfidentResolution(resolve("Sourdough bred"))).toBe(false);
    expect(isSuggestedResolution(resolve("Sourdough bred"))).toBe(true);
    expect(isConfidentResolution(resolve("Batteries"))).toBe(false);
    expect(isSuggestedResolution(resolve("Batteries"))).toBe(false);
  });

  it("never silently links mjöl (flour) to Mjölk (milk)", () => {
    // The known case: with only Mjölk in the pantry, bigram similarity puts
    // "mjöl" at 0.86. It may only ever be a suggestion the UI shows.
    const onlyMilk = createItemResolver([{ id: "milk", name: "Mjölk" }]);
    const hit = onlyMilk("mjöl");
    expect(hit).toMatchObject({ item: { id: "milk" }, confidence: "fuzzy" });
    expect(isConfidentResolution(hit)).toBe(false);
    // And with both in the pantry, each name finds its own item; "mjölk"
    // converges on the size variant rather than on the higher-scoring Mjöl.
    expect(resolve("mjöl")).toMatchObject({ item: { id: "flour" }, confidence: "exact" });
    expect(resolve("mjölk")).toMatchObject({ item: { id: "milk3" }, confidence: "fold" });
  });

  // A2: exact twins are the same name, so a tie there made smart add create
  // yet another duplicate every time. The oldest (smallest cuid) wins.
  it("picks the oldest of exact twins, confidently, whatever order they come in", () => {
    const twins = createItemResolver([
      { id: "cb", name: "milk." },
      { id: "ca", name: "Milk" },
    ]);
    expect(twins("milk")).toMatchObject({ item: { id: "ca" }, confidence: "exact", alternatives: [] });
    expect(isConfidentResolution(twins("milk"))).toBe(true);
  });

  it("reports a tie instead of picking past the exact step", () => {
    const sizes = createItemResolver([
      { id: "a", name: "Mjölk 3%" },
      { id: "b", name: "Mjölk 0,5%" },
    ]);
    expect(isConfidentResolution(sizes("mjölk"))).toBe(false);
    expect(isSuggestedResolution(sizes("mjölk"))).toBe(false);

    const fuzzyPair = createItemResolver([
      { id: "a", name: "Sourdough bread" },
      { id: "b", name: "Sourdough breads" },
    ]);
    // "breadx" folds onto neither, and both score the same.
    expect(isSuggestedResolution(fuzzyPair("Sourdough breadx"))).toBe(false);
  });
});

describe("isUntrackedStaple", () => {
  it("knows only the bare words for water and ice", () => {
    for (const name of ["vatten", "Water.", "is", "ICE"]) expect(isUntrackedStaple(name)).toBe(true);
    expect(isUntrackedStaple("kallt vatten")).toBe(false);
    expect(isUntrackedStaple("Egg")).toBe(false);
  });

  it("doesn't stop the resolver linking a staple the household keeps", () => {
    expect(createItemResolver([{ id: "water", name: "Vatten" }])("vatten")).toMatchObject({
      item: { id: "water" },
      confidence: "exact",
    });
  });
});
