import { describe, expect, it } from "vitest";
import { defaultLineEstimate, isPlaceholderAmount, itemLineEstimate, unitPriceOf } from "./unit-price";

describe("isPlaceholderAmount", () => {
  it("flags at most one gram or millilitre, in any weight or volume unit", () => {
    expect(isPlaceholderAmount(1, "gram")).toBe(true);
    expect(isPlaceholderAmount(1, "g")).toBe(true);
    expect(isPlaceholderAmount(1, "ml")).toBe(true);
    expect(isPlaceholderAmount(0.001, "kg")).toBe(true);
  });

  it("passes a real weighed amount and any count", () => {
    expect(isPlaceholderAmount(500, "gram")).toBe(false);
    expect(isPlaceholderAmount(1, "kg")).toBe(false);
    expect(isPlaceholderAmount(1, "l")).toBe(false);
    expect(isPlaceholderAmount(1, "pcs")).toBe(false);
    expect(isPlaceholderAmount(1, "förpackning")).toBe(false);
  });
});

describe("unitPriceOf", () => {
  it("divides the line price by the quantity it was paid for", () => {
    expect(unitPriceOf(45, 3)).toBe(15);
    expect(unitPriceOf(24, 1)).toBe(24);
  });

  it("keeps enough precision to scale back up to the cent", () => {
    expect(defaultLineEstimate(unitPriceOf(10, 3), 3)).toBe(10);
  });

  it("round-trips large quantities (g/ml rows) to the original line price", () => {
    expect(defaultLineEstimate(unitPriceOf(17.35, 700), 700)).toBe(17.35);
    expect(defaultLineEstimate(unitPriceOf(12.99, 1500), 1500)).toBe(12.99);
  });

  it("returns the price untouched for an unusable quantity", () => {
    expect(unitPriceOf(45, 0)).toBe(45);
    expect(unitPriceOf(45, Number.NaN)).toBe(45);
  });
});

describe("defaultLineEstimate", () => {
  it("scales the unit price by the row quantity", () => {
    expect(defaultLineEstimate(15, 1)).toBe(15);
    expect(defaultLineEstimate(15, 2)).toBe(30);
    expect(defaultLineEstimate(1.25, 0.5)).toBe(0.63);
  });

  it("is undefined without a known price", () => {
    expect(defaultLineEstimate(null, 2)).toBeUndefined();
    expect(defaultLineEstimate(undefined, 2)).toBeUndefined();
  });
});

describe("itemLineEstimate (per one of the item's unit)", () => {
  it("converts the row's quantity into the item's unit before scaling", () => {
    // 60 per kg, a "500 g" row: 30, not 60 × 500.
    expect(itemLineEstimate(60, 500, "g", { unit: "kg" })).toBe(30);
    expect(itemLineEstimate(0.06, 2, "kg", { unit: "g" })).toBe(120);
  });

  it("is defaultLineEstimate when the row is in the item's unit (or has none)", () => {
    expect(itemLineEstimate(15, 3, "pcs", { unit: "pcs" })).toBe(45);
    expect(itemLineEstimate(15, 3, "", { unit: "pcs" })).toBe(45);
  });

  it("uses the item's saved conversions", () => {
    expect(itemLineEstimate(0.05, 2, "pack", { unit: "g" }, [{ fromUnit: "pack", factor: 500 }])).toBe(50);
  });

  it("gives no estimate for a unit that doesn't convert, or no price", () => {
    expect(itemLineEstimate(0.05, 1, "pack", { unit: "g" })).toBeUndefined();
    expect(itemLineEstimate(null, 1, "pcs", { unit: "pcs" })).toBeUndefined();
  });
});
