import { describe, expect, it } from "vitest";
import { computeCookedIngredients, rememberedFactor, type CookedIngredientNeed } from "./cooked-ingredients";

describe("computeCookedIngredients", () => {
  it("suggests the required quantity when the recipe unit matches the inventory item's unit", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "flour-1",
        name: "Flour",
        onHandQuantity: 5,
        onHandUnit: "cups",
        requiredQuantity: 2,
        requiredUnit: "cups",
      },
    ];

    expect(computeCookedIngredients(needs)).toEqual([
      {
        key: "flour-1",
        inventoryItemId: "flour-1",
        name: "Flour",
        unit: "cups",
        onHandQuantity: 5,
        suggestedQuantity: 2,
        requiredQuantity: 2,
        requiredUnit: "cups",
        unitMismatch: false,
      },
    ]);
  });

  it("suggests 0 and flags a mismatch when the recipe unit differs from the inventory item's unit", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "flour-1",
        name: "Flour",
        onHandQuantity: 500,
        onHandUnit: "g",
        requiredQuantity: 2,
        requiredUnit: "cups",
      },
    ];

    const result = computeCookedIngredients(needs);
    expect(result[0]?.suggestedQuantity).toBe(0);
    expect(result[0]?.unitMismatch).toBe(true);
    expect(result[0]?.requiredQuantity).toBe(2);
    expect(result[0]?.requiredUnit).toBe("cups");
  });

  it("treats units as matching case-insensitively and ignoring surrounding whitespace", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "milk-1",
        name: "Milk",
        onHandQuantity: 10,
        onHandUnit: " Liters ",
        requiredQuantity: 1,
        requiredUnit: "liters",
      },
    ];

    const result = computeCookedIngredients(needs);
    expect(result[0]?.suggestedQuantity).toBe(1);
    expect(result[0]?.unitMismatch).toBe(false);
  });

  it("sums required quantity for the same inventory item across multiple ingredient rows", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "egg-1",
        name: "Eggs",
        onHandQuantity: 12,
        onHandUnit: "pcs",
        requiredQuantity: 2,
        requiredUnit: "pcs",
      },
      {
        inventoryItemId: "egg-1",
        name: "Eggs",
        onHandQuantity: 12,
        onHandUnit: "pcs",
        requiredQuantity: 3,
        requiredUnit: "pcs",
      },
    ];

    expect(computeCookedIngredients(needs)).toEqual([
      {
        key: "egg-1",
        inventoryItemId: "egg-1",
        name: "Eggs",
        unit: "pcs",
        onHandQuantity: 12,
        suggestedQuantity: 5,
        requiredQuantity: 5,
        requiredUnit: "pcs",
        unitMismatch: false,
      },
    ]);
  });

  it("flags a mismatch for the whole item when only one of several rows disagrees on unit", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "butter-1",
        name: "Butter",
        onHandQuantity: 500,
        onHandUnit: "g",
        requiredQuantity: 100,
        requiredUnit: "g",
      },
      {
        inventoryItemId: "butter-1",
        name: "Butter",
        onHandQuantity: 500,
        onHandUnit: "g",
        requiredQuantity: 1,
        requiredUnit: "cup",
      },
    ];

    const result = computeCookedIngredients(needs);
    // The matching row still contributes its 100g; the mismatched cup row
    // doesn't, but does flip unitMismatch so the review dialog surfaces it.
    expect(result[0]?.suggestedQuantity).toBe(100);
    expect(result[0]?.unitMismatch).toBe(true);
    expect(result[0]?.requiredQuantity).toBe(101);
  });

  it("rounds the suggested and required quantities to 2 decimal places", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "sugar-1",
        name: "Sugar",
        onHandQuantity: 1,
        onHandUnit: "cups",
        requiredQuantity: 0.333,
        requiredUnit: "cups",
      },
    ];

    expect(computeCookedIngredients(needs)[0]?.suggestedQuantity).toBeCloseTo(0.33, 2);
  });

  it("sorts results by name", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "b",
        name: "Banana",
        onHandQuantity: 5,
        onHandUnit: "pcs",
        requiredQuantity: 1,
        requiredUnit: "pcs",
      },
      {
        inventoryItemId: "a",
        name: "Apple",
        onHandQuantity: 5,
        onHandUnit: "pcs",
        requiredQuantity: 1,
        requiredUnit: "pcs",
      },
    ];

    expect(computeCookedIngredients(needs).map((item) => item.name)).toEqual(["Apple", "Banana"]);
  });

  it("returns an empty list for no needs", () => {
    expect(computeCookedIngredients([])).toEqual([]);
  });

  it("converts the required quantity into the inventory item's unit when they're different but convertible", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "oil-1",
        name: "Olive oil",
        onHandQuantity: 1,
        onHandUnit: "l",
        requiredQuantity: 3,
        requiredUnit: "tbsp",
      },
    ];

    const result = computeCookedIngredients(needs);
    // 3 tbsp = 45ml = 0.045l, decremented from the 1l on hand.
    expect(result[0]?.suggestedQuantity).toBeCloseTo(0.05, 2);
    expect(result[0]?.unitMismatch).toBe(false);
  });

  it("still flags a mismatch when units are recognized but from different dimensions", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "flour-1",
        name: "Flour",
        onHandQuantity: 500,
        onHandUnit: "g",
        requiredQuantity: 2,
        requiredUnit: "cup",
      },
    ];

    const result = computeCookedIngredients(needs);
    expect(result[0]?.suggestedQuantity).toBe(0);
    expect(result[0]?.unitMismatch).toBe(true);
  });

  it("suggests the amount converted through the item's saved conversion (MATCH-3)", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "flour-1",
        name: "Flour",
        onHandQuantity: 2,
        onHandUnit: "pcs",
        requiredQuantity: 300,
        requiredUnit: "g",
        conversions: [{ fromUnit: "g", factor: 0.0005 }],
      },
    ];

    expect(computeCookedIngredients(needs)[0]).toMatchObject({
      unit: "pcs",
      suggestedQuantity: 0.15,
      requiredQuantity: 300,
      requiredUnit: "g",
      unitMismatch: false,
    });
  });

  it("still flags a unit the saved conversions don't reach (MATCH-3)", () => {
    const needs: CookedIngredientNeed[] = [
      {
        inventoryItemId: "flour-1",
        name: "Flour",
        onHandQuantity: 2,
        onHandUnit: "pcs",
        requiredQuantity: 3,
        requiredUnit: "dl",
        conversions: [{ fromUnit: "g", factor: 0.0005 }],
      },
    ];

    expect(computeCookedIngredients(needs)[0]).toMatchObject({ suggestedQuantity: 0, unitMismatch: true });
  });
});

describe("computeCookedIngredients: rememberUnit", () => {
  const need = (requiredQuantity: number, requiredUnit: string, onHandUnit = "pcs"): CookedIngredientNeed => ({
    inventoryItemId: "garlic",
    name: "Garlic",
    onHandQuantity: 5,
    onHandUnit,
    requiredQuantity,
    requiredUnit,
  });

  it("offers to remember the recipe unit when nothing converted and it's one unit", () => {
    const [row] = computeCookedIngredients([need(1, "msk"), need(2, "msk")]);

    expect(row).toMatchObject({ unitMismatch: true, requiredQuantity: 3, rememberUnit: "msk" });
  });

  it("doesn't when the row mixes units or part of it converted", () => {
    expect(computeCookedIngredients([need(1, "msk"), need(1, "clove")])[0].rememberUnit).toBeUndefined();
    expect(computeCookedIngredients([need(1, "msk"), need(2, "pcs")])[0].rememberUnit).toBeUndefined();
  });

  it("doesn't for a converting row, or a unit no conversion can be saved for", () => {
    expect(computeCookedIngredients([need(2, "pcs")])[0].rememberUnit).toBeUndefined();
    expect(computeCookedIngredients([need(2, "", "g")])[0].rememberUnit).toBeUndefined();
  });
});

describe("rememberedFactor", () => {
  it("is the typed amount per one recipe unit", () => {
    expect(rememberedFactor("6", 3)).toBe(2);
    expect(rememberedFactor("0,5", 2)).toBe(0.25);
  });

  it("is null for a blank, zero or out-of-range amount", () => {
    expect(rememberedFactor("", 3)).toBeNull();
    expect(rememberedFactor("0", 3)).toBeNull();
    expect(rememberedFactor("abc", 3)).toBeNull();
    expect(rememberedFactor("5", 0)).toBeNull();
    expect(rememberedFactor("1e12", 1)).toBeNull();
  });
});
