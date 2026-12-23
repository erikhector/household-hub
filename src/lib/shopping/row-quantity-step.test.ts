import { describe, expect, it } from "vitest";
import { applyRowQuantityChange } from "./row-quantity-step";

describe("applyRowQuantityChange", () => {
  it("adds a step either way", () => {
    expect(applyRowQuantityChange(2, { by: 1 })).toBe(3);
    expect(applyRowQuantityChange(500, { by: 50 })).toBe(550);
    expect(applyRowQuantityChange(1.5, { by: -0.25 })).toBe(1.25);
  });

  it("takes a picked amount as it is", () => {
    expect(applyRowQuantityChange(7, { to: 200 })).toBe(200);
  });

  it("rounds away float drift to 2 decimals", () => {
    expect(applyRowQuantityChange(0.1, { by: 0.25 })).toBe(0.35);
    expect(applyRowQuantityChange(0.7, { by: -0.25 })).toBe(0.45);
    expect(applyRowQuantityChange(0, { to: 0.333 })).toBe(0.33);
  });

  it("lets the caller see a step that would leave nothing to buy", () => {
    expect(applyRowQuantityChange(1, { by: -1 })).toBe(0);
    expect(applyRowQuantityChange(30, { by: -50 })).toBeLessThan(0);
  });
});
