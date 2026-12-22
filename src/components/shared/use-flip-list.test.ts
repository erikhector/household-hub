import { describe, expect, it } from "vitest";
import { renderedScale, translateOffset } from "./use-flip-list";

describe("renderedScale", () => {
  it("is the ratio of the drawn width to the laid-out one", () => {
    // The page behind an open sheet on a phone (sheet-indent.tsx).
    expect(renderedScale(357.2, 380)).toBeCloseTo(0.94, 5);
    expect(renderedScale(760, 380)).toBe(2);
  });

  it("is 1 when nothing above the list is transformed", () => {
    expect(renderedScale(380, 380)).toBe(1);
  });

  it("reads a rounding difference between the two widths as no scale", () => {
    // getBoundingClientRect is exact, the computed width has three decimals.
    expect(renderedScale(380.015625, 380.016)).toBe(1);
  });

  it("still sees the last of the sheet's ease back as a scale (MAINT-116)", () => {
    // 0.99934 of a 380 px list: 0.66 px off for a row 1,000 px down.
    expect(renderedScale(379.75, 380)).toBeCloseTo(0.99934, 5);
  });

  it("is 1 when a width is missing, so nothing is divided by zero or NaN", () => {
    expect(renderedScale(0, 380)).toBe(1);
    expect(renderedScale(380, 0)).toBe(1);
    expect(renderedScale(380, Number.NaN)).toBe(1);
  });
});

describe("translateOffset (UX-218)", () => {
  it("reads both axes of a glide caught mid-flight", () => {
    expect(translateOffset("4.5px -52.25px")).toEqual({ x: 4.5, y: -52.25 });
  });

  it("reads a computed value that leaves out a zero y", () => {
    expect(translateOffset("4px")).toEqual({ x: 4, y: 0 });
  });

  it("is no offset for a row at rest", () => {
    expect(translateOffset("none")).toEqual({ x: 0, y: 0 });
  });
});
