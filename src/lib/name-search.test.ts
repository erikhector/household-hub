import { describe, expect, it } from "vitest";
import { nameMatchesSearch } from "@/lib/name-search";

describe("nameMatchesSearch", () => {
  it("finds part of a name, ignoring case and outer spaces", () => {
    expect(nameMatchesSearch("Köttfärs", " KÖTT ")).toBe(true);
    expect(nameMatchesSearch("Köttfärs", "köttbullar")).toBe(false);
  });

  it("ignores the name's accents when the typed text has none", () => {
    expect(nameMatchesSearch("Köttfärs", "kottfars")).toBe(true);
    expect(nameMatchesSearch("KÖTTFÄRS", "Kottfars")).toBe(true);
    expect(nameMatchesSearch("Crème fraiche", "creme")).toBe(true);
    expect(nameMatchesSearch("Lök", "lok")).toBe(true);
  });

  it("keeps the accents the person did type", () => {
    expect(nameMatchesSearch("Fårfärs", "får")).toBe(true);
    expect(nameMatchesSearch("Farinsocker", "får")).toBe(false);
    expect(nameMatchesSearch("Creme", "crème")).toBe(false);
  });

  it("treats a decomposed letter as the composed one, on either side", () => {
    const decomposed = "Köttfa\u0308rs";
    expect(nameMatchesSearch(decomposed, "f\u00e4rs")).toBe(true);
    expect(nameMatchesSearch("K\u00f6ttf\u00e4rs", "fa\u0308rs")).toBe(true);
    expect(nameMatchesSearch(decomposed, "kottfars")).toBe(true);
    // Still an accent, so it doesn't fall back to the plain letter.
    expect(nameMatchesSearch("Farsrulle", "fa\u0308rs")).toBe(false);
  });

  it("matches everything on a blank query", () => {
    expect(nameMatchesSearch("Köttfärs", "  ")).toBe(true);
  });
});
