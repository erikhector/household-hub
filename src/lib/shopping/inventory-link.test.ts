// Tests createInventoryLinker (src/lib/shopping/inventory-link.ts), the
// name → InventoryItem linker shared by importShoppingListItemsAction,
// GAP-4's createListFromTemplateAction and the recipe → list bridge. Pure —
// no mocks needed.
import { describe, expect, it } from "vitest";
import { createInventoryLinker } from "@/lib/shopping/inventory-link";

const milk = { id: "milk", name: "Milk" };
const oatMilk = { id: "oat", name: "Oat milk" };
const bread = { id: "bread", name: "Sourdough bread" };

describe("createInventoryLinker", () => {
  it("links an exact name case- and whitespace-insensitively", () => {
    const link = createInventoryLinker([milk, oatMilk, bread]);
    expect(link("  MILK ")).toBe(milk);
  });

  // A8: with no UI to show it, a fold is a guess like a fuzzy hit: the
  // plural fold would link "cream" to Creamer with nobody seeing it.
  it("leaves a plural or size fold unlinked rather than guessing", () => {
    const egg = { id: "egg", name: "Egg" };
    const milk1l = { id: "milk1l", name: "Milk 1L" };
    const creamer = { id: "creamer", name: "Creamer" };
    const link = createInventoryLinker([egg, milk1l, bread, creamer]);
    expect(link("eggs")).toBeNull();
    expect(link("milk")).toBeNull();
    expect(link("cream")).toBeNull();
    // An alias learned once ("eggs" → Egg) is what links it from then on.
    expect(createInventoryLinker([egg], [{ normalizedName: "eggs", inventoryItemId: "egg" }])("eggs")).toBe(egg);
  });

  it("leaves a fuzzy-only match unlinked rather than guessing", () => {
    // "Sourdough bred" would be a suggestion where a UI can show it; with
    // nobody watching an import row, it stays "needs mapping".
    const link = createInventoryLinker([milk, bread]);
    expect(link("Sourdough bred")).toBeNull();
    // The known flour/milk case.
    expect(createInventoryLinker([{ id: "mjolk", name: "Mjölk" }])("mjöl")).toBeNull();
  });

  it("leaves a row unlinked when nothing is close enough", () => {
    const link = createInventoryLinker([milk, bread]);
    expect(link("Batteries")).toBeNull();
  });

  it("leaves a row unlinked when two candidates both match", () => {
    const link = createInventoryLinker([
      { id: "a", name: "Tomatoes 400g" },
      { id: "b", name: "Tomatoes 500g" },
    ]);
    expect(link("Tomatoes")).toBeNull();
  });

  it("returns null over an empty inventory", () => {
    expect(createInventoryLinker([])("Milk")).toBeNull();
  });

  describe("learned aliases (MATCH-5)", () => {
    const egg = { id: "egg", name: "Egg" };
    const benedictMix = { id: "mix", name: "Eggs benedict mix" };

    it("links a name through the household's alias", () => {
      const link = createInventoryLinker([milk, egg], [{ normalizedName: "ägg", inventoryItemId: egg.id }]);
      expect(link("Ägg")).toBe(egg);
    });

    it("prefers an exact name over an alias", () => {
      const eggs = { id: "eggs", name: "Eggs" };
      const link = createInventoryLinker([egg, eggs], [{ normalizedName: "eggs", inventoryItemId: egg.id }]);
      expect(link("eggs")).toBe(eggs);
    });

    it("links through the alias where the name alone links nothing", () => {
      expect(createInventoryLinker([egg, benedictMix])("Eggs bene")).toBeNull();
      const link = createInventoryLinker([egg, benedictMix], [{ normalizedName: "eggs bene", inventoryItemId: egg.id }]);
      expect(link("Eggs bene")).toBe(egg);
    });

    it("doesn't link through an untracked alias, and still tries the other steps", () => {
      const waters = { id: "water", name: "Waters" };
      expect(createInventoryLinker([milk], [{ normalizedName: "water", inventoryItemId: null }])("water")).toBeNull();
      const exactWater = { id: "water", name: "Water" };
      const link = createInventoryLinker([exactWater, waters], [{ normalizedName: "water", inventoryItemId: null }]);
      expect(link("water")?.id).toBe(exactWater.id);
    });

    it("ignores an alias whose item isn't in the inventory", () => {
      const link = createInventoryLinker([milk], [{ normalizedName: "eggs", inventoryItemId: "gone" }]);
      expect(link("eggs")).toBeNull();
    });
  });
});
