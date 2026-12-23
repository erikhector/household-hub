import { describe, expect, it } from "vitest";
import {
  isUnitWord,
  parseQuantity,
  quantityForUnit,
  readLeadingNumber,
  readTrailingAmount,
  readUnit,
} from "@/lib/quantity-parse";

describe("parseQuantity", () => {
  it.each([
    ["3", 3],
    ["1.5", 1.5],
    ["1,5", 1.5],
    ["1/2", 0.5],
    ["1 1/2", 1.5],
    ["½", 0.5],
    ["1½", 1.5],
    ["1 ½", 1.5],
    ["1,000", 1000],
    ["0,125", 0.125],
  ])("%s → %d", (raw, value) => {
    expect(parseQuantity(raw)).toBe(value);
  });

  it("rejects a zero denominator", () => {
    expect(parseQuantity("1/0")).toBeNull();
  });
});

describe("isUnitWord", () => {
  it("knows both languages, any case, with a trailing period", () => {
    for (const word of ["dl", "MSK", "tbsp.", "st.", "cans", "tärning", "knippe", "nypa", "tin", "paket", "hg"]) {
      expect(isUnitWord(word)).toBe(true);
    }
    expect(isUnitWord("milk")).toBe(false);
  });
});

describe("isUnitWord vocabularies", () => {
  it("leaves recipe-only words out of the shopping vocabulary", () => {
    for (const word of ["port", "pound", "cups", "tin", "stick", "head", "dash", "cube", "slice", "pinch"]) {
      expect(isUnitWord(word)).toBe(true);
      expect(isUnitWord(word, "shopping")).toBe(false);
    }
    expect(isUnitWord("kg", "shopping")).toBe(true);
  });
});

describe("quantityForUnit", () => {
  it.each<[string, number, string | null, number]>([
    ["1,500", 1500, "kg", 1.5],
    ["1,500", 1500, "dl", 1.5],
    ["1,500", 1500, "g", 1500],
    ["1,500", 1500, null, 1500],
    ["1,000,000", 1_000_000, "kg", 1_000_000],
    ["2", 2, "kg", 2],
  ])("%s %s → %d", (raw, quantity, unit, expected) => {
    expect(quantityForUnit(raw, quantity, unit)).toBe(expected);
  });
});

describe("readLeadingNumber", () => {
  it("reads a number with its rest", () => {
    expect(readLeadingNumber("2 dl grädde")).toEqual({ quantity: 2, range: null, rest: "dl grädde", glued: false, raw: "2" });
  });

  it("marks a unit glued to the number", () => {
    expect(readLeadingNumber("500g smör")).toEqual({ quantity: 500, range: null, rest: "g smör", glued: true, raw: "500" });
  });

  it("takes a range's upper bound and keeps the range", () => {
    expect(readLeadingNumber("2–3 msk olja")).toMatchObject({ quantity: 3, range: "2–3", rest: "msk olja" });
  });

  it("drops an approximation word", () => {
    expect(readLeadingNumber("ungefär 1 kg potatis")).toMatchObject({ quantity: 1, rest: "kg potatis" });
  });

  it("reads an article as 1 only before a unit word", () => {
    expect(readLeadingNumber("a pinch of salt")).toEqual({ quantity: 1, range: null, rest: "pinch of salt", glued: false });
    expect(readLeadingNumber("en nypa salt")).toMatchObject({ quantity: 1, rest: "nypa salt" });
    expect(readLeadingNumber("a lot of love")).toBeNull();
  });

  it("returns null without a positive amount up front", () => {
    expect(readLeadingNumber("salt")).toBeNull();
    expect(readLeadingNumber("0 eggs")).toBeNull();
  });
});

describe("readUnit", () => {
  it("splits a unit word off the name", () => {
    expect(readUnit("msk olja", false)).toEqual({ unit: "msk", name: "olja", notes: [] });
  });

  it("leaves a name without a unit alone", () => {
    expect(readUnit("eggs", false)).toEqual({ unit: null, name: "eggs", notes: [] });
  });

  it("treats a unit word on its own as the name", () => {
    expect(readUnit("cans", false)).toEqual({ unit: null, name: "cans", notes: [] });
  });

  it("rejects a number glued to a word that isn't a unit", () => {
    expect(readUnit("up", true)).toBeNull();
    expect(readUnit("percent milk", true)).toBeNull();
  });

  it("reads a multiplier with a pack size", () => {
    expect(readUnit("x 400g tin chopped tomatoes", false)).toEqual({
      unit: "tin",
      name: "chopped tomatoes",
      notes: ["400g"],
    });
    expect(readUnit("x milk", false)).toEqual({ unit: null, name: "milk", notes: [] });
  });

  it("keeps the first of two added measures", () => {
    expect(readUnit("msk + 1 tsk socker", false)).toEqual({ unit: "msk", name: "socker", notes: ["+ 1 tsk"] });
  });

  it("drops 'of' after a unit", () => {
    expect(readUnit("cups of flour", false)).toEqual({ unit: "cups", name: "flour", notes: [] });
  });
});

describe("readTrailingAmount", () => {
  it.each([
    ["milk 2l", { name: "milk", quantity: 2, unit: "l" }],
    ["mjölk 1,5 l", { name: "mjölk", quantity: 1.5, unit: "l" }],
    ["Ägg 12 st", { name: "Ägg", quantity: 12, unit: "st" }],
    ["Mjöl, 300 g", { name: "Mjöl", quantity: 300, unit: "g" }],
  ])("%s", (raw, expected) => {
    expect(readTrailingAmount(raw)).toEqual(expected);
  });

  it("needs a unit word", () => {
    expect(readTrailingAmount("Milk 2percent")).toBeNull();
    expect(readTrailingAmount("ägg 6")).toBeNull();
  });
});
