import { describe, expect, it } from "vitest";
import { amountFontSize } from "./amount-font-size";

const SIZE = { min: "1rem", max: "2.25rem" };

describe("amountFontSize", () => {
  it("shares the container's width between the amount's characters, within the bounds", () => {
    expect(amountFontSize("+12 345,00", SIZE)).toBe("clamp(1rem, calc(100cqi / 5.50), 2.25rem)");
  });

  it("gives a longer amount less room per character", () => {
    expect(amountFontSize("−112 345,00 kr", SIZE)).toBe("clamp(1rem, calc(100cqi / 7.70), 2.25rem)");
  });
});
