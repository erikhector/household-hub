import { describe, expect, it } from "vitest";
import {
  listCreatedItemFields,
  listCreatedItemName,
  listCreatedItemThreshold,
} from "@/lib/shopping/list-created-item";

describe("listCreatedItemName", () => {
  it("capitalises the first letter and keeps the rest as typed", () => {
    expect(listCreatedItemName("bananas")).toBe("Bananas");
    expect(listCreatedItemName("milk 3%")).toBe("Milk 3%");
    expect(listCreatedItemName("äpple")).toBe("Äpple");
    expect(listCreatedItemName("oat iDrink")).toBe("Oat iDrink");
    expect(listCreatedItemName("Bread")).toBe("Bread");
    expect(listCreatedItemName("  kiwi ")).toBe("Kiwi");
    expect(listCreatedItemName("2-pack batteries")).toBe("2-pack batteries");
    expect(listCreatedItemName("")).toBe("");
  });
});

describe("listCreatedItemThreshold", () => {
  it("starts a count at 1, warn-when-gone, whatever the amount on the row", () => {
    expect(listCreatedItemThreshold(12, "pcs")).toBe(1);
    expect(listCreatedItemThreshold(1, "st")).toBe(1);
    expect(listCreatedItemThreshold(3, "förp")).toBe(1);
  });

  it("starts a weight or volume at half the row's amount, so the purchase itself reads in stock", () => {
    expect(listCreatedItemThreshold(500, "g")).toBe(250);
    expect(listCreatedItemThreshold(1, "l")).toBe(0.5);
    expect(listCreatedItemThreshold(2, "kg")).toBe(1);
    expect(listCreatedItemThreshold(3, "dl")).toBe(1.5);
    expect(listCreatedItemThreshold(0.25, "kg")).toBe(0.13);
  });

  it("falls back to the schema default of 1 for an unknown unit, and is never 0", () => {
    expect(listCreatedItemThreshold(4, "portion")).toBe(1);
    expect(listCreatedItemThreshold(0.001, "kg")).toBe(1);
  });
});

describe("listCreatedItemFields", () => {
  it("carries the row's unit (pcs when blank) with a capitalised name and a non-zero threshold", () => {
    expect(listCreatedItemFields({ name: "flour", quantity: 2, unit: "kg" })).toEqual({
      name: "Flour",
      unit: "kg",
      lowStockThreshold: 1,
    });
    expect(listCreatedItemFields({ name: "eggs", quantity: 6, unit: "" })).toEqual({
      name: "Eggs",
      unit: "pcs",
      lowStockThreshold: 1,
    });
  });
});
