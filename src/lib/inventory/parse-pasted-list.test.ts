import { describe, expect, it } from "vitest";
import { isUnitWord, parsePastedList } from "@/lib/inventory/parse-pasted-list";

describe("parsePastedList", () => {
  it("doesn't split on commas inside brackets (UX-88)", () => {
    expect(parsePastedList("dishwasher tablets (lemon-free, 120 st), paper towels")).toEqual([
      { name: "dishwasher tablets (lemon-free, 120 st)", quantity: 1, unit: "pcs" },
      { name: "paper towels", quantity: 1, unit: "pcs" },
    ]);
    expect(parsePastedList("2 l milk [oat, barista], bread")).toEqual([
      { name: "milk [oat, barista]", quantity: 2, unit: "l" },
      { name: "bread", quantity: 1, unit: "pcs" },
    ]);
  });

  it("keeps a decimal comma inside one row (UX-200)", () => {
    expect(parsePastedList("1,5 l mjölk, bröd")).toEqual([
      { name: "mjölk", quantity: 1.5, unit: "l" },
      { name: "bröd", quantity: 1, unit: "pcs" },
    ]);
    expect(parsePastedList("mjölk 1,5 l")).toEqual([{ name: "mjölk", quantity: 1.5, unit: "l" }]);
    // "liter" is a unit word in the shared vocabulary (recipe import knew
    // it before smart add did).
    expect(parsePastedList("havredryck 1,5 liter")).toEqual([{ name: "havredryck", quantity: 1.5, unit: "liter" }]);
    // Only a comma with a digit directly on both sides is a decimal: a space
    // on either side still separates items.
    expect(parsePastedList("ägg 6, 2 l mjölk")).toEqual([
      { name: "ägg 6", quantity: 1, unit: "pcs" },
      { name: "mjölk", quantity: 2, unit: "l" },
    ]);
    expect(parsePastedList("bröd,2 l mjölk")).toEqual([
      { name: "bröd", quantity: 1, unit: "pcs" },
      { name: "mjölk", quantity: 2, unit: "l" },
    ]);
  });

  it("treats an unclosed bracket as plain text", () => {
    expect(parsePastedList("milk (oat, bread")).toEqual([
      { name: "milk (oat", quantity: 1, unit: "pcs" },
      { name: "bread", quantity: 1, unit: "pcs" },
    ]);
  });

  it("splits on newlines and commas", () => {
    expect(parsePastedList("Milk, Bread\nEggs")).toEqual([
      { name: "Milk", quantity: 1, unit: "pcs" },
      { name: "Bread", quantity: 1, unit: "pcs" },
      { name: "Eggs", quantity: 1, unit: "pcs" },
    ]);
  });

  it("picks up a leading count with a recognized unit word", () => {
    expect(parsePastedList("2 cans tomatoes")).toEqual([{ name: "tomatoes", quantity: 2, unit: "cans" }]);
  });

  it("picks up a leading count with no unit word as a plain quantity", () => {
    expect(parsePastedList("3 apples")).toEqual([{ name: "apples", quantity: 3, unit: "pcs" }]);
  });

  it("picks up a trailing 'x count'", () => {
    expect(parsePastedList("AA batteries x8")).toEqual([{ name: "AA batteries", quantity: 8, unit: "pcs" }]);
  });

  it("picks up a trailing 'count unit' (the Swedish grocery-app export style)", () => {
    expect(parsePastedList("Mjölk 1 l\nÄgg 12 st\nSmör 500 g")).toEqual([
      { name: "Mjölk", quantity: 1, unit: "l" },
      { name: "Ägg", quantity: 12, unit: "st" },
      { name: "Smör", quantity: 500, unit: "g" },
    ]);
  });

  it("doesn't mistake a trailing unrecognized word for a unit", () => {
    expect(parsePastedList("Milk 2percent")).toEqual([{ name: "Milk 2percent", quantity: 1, unit: "pcs" }]);
  });

  it("strips leading bullet and checkbox markers before parsing", () => {
    expect(parsePastedList("- Milk\n• Eggs 12 st\n[ ] Bread\n[x] Butter\n☐ Cheese\n✓ Yogurt")).toEqual([
      { name: "Milk", quantity: 1, unit: "pcs" },
      { name: "Eggs", quantity: 12, unit: "st" },
      { name: "Bread", quantity: 1, unit: "pcs" },
      { name: "Butter", quantity: 1, unit: "pcs" },
      { name: "Cheese", quantity: 1, unit: "pcs" },
      { name: "Yogurt", quantity: 1, unit: "pcs" },
    ]);
  });

  // What people type into smart add or paste, in both languages. These go
  // through the same tokenizer as recipe import, so each line reads the
  // same in both places (before, "500g minced beef" became a pantry item
  // with that name).
  it.each<[string, { name: string; quantity: number; unit: string }]>([
    // English
    ["500g minced beef", { name: "minced beef", quantity: 500, unit: "g" }],
    ["½ l cream", { name: "cream", quantity: 0.5, unit: "l" }],
    ["milk 2l", { name: "milk", quantity: 2, unit: "l" }],
    ["1 x 400g tin chopped tomatoes", { name: "chopped tomatoes", quantity: 1, unit: "tin" }],
    ["2x milk", { name: "milk", quantity: 2, unit: "pcs" }],
    ["2-3 lemons", { name: "lemons", quantity: 3, unit: "pcs" }],
    ["a bag of apples", { name: "apples", quantity: 1, unit: "bag" }],
    ["1,000 g flour", { name: "flour", quantity: 1000, unit: "g" }],
    ["7up", { name: "7up", quantity: 1, unit: "pcs" }],
    // Swedish
    ["2 msk olja", { name: "olja", quantity: 2, unit: "msk" }],
    ["1,5dl grädde", { name: "grädde", quantity: 1.5, unit: "dl" }],
    ["mjölk 2 l", { name: "mjölk", quantity: 2, unit: "l" }],
    ["1½ kg potatis", { name: "potatis", quantity: 1.5, unit: "kg" }],
    ["1 msk + 1 tsk socker", { name: "socker", quantity: 1, unit: "msk" }],
    ["ca 500 g köttfärs", { name: "köttfärs", quantity: 500, unit: "g" }],
    ["en påse äpplen", { name: "äpplen", quantity: 1, unit: "påse" }],
    ["2 tärningar buljong", { name: "buljong", quantity: 2, unit: "tärningar" }],
  ])("reads %s", (raw, expected) => {
    expect(parsePastedList(raw)).toEqual([expected]);
  });

  // Review of #1858: unit words that also start a product name stay in the
  // name on the shopping list (recipe import still reads them as units).
  it.each<[string, { name: string; quantity: number; unit: string }]>([
    ["2 port wine", { name: "port wine", quantity: 2, unit: "pcs" }],
    ["1 pound cake", { name: "pound cake", quantity: 1, unit: "pcs" }],
    ["2 cup noodles", { name: "cup noodles", quantity: 2, unit: "pcs" }],
    ["1 tin foil", { name: "tin foil", quantity: 1, unit: "pcs" }],
    ["1 stick blender", { name: "stick blender", quantity: 1, unit: "pcs" }],
    ["1 head torch", { name: "head torch", quantity: 1, unit: "pcs" }],
    ["1 dash cam", { name: "dash cam", quantity: 1, unit: "pcs" }],
    ["2 cube steaks", { name: "cube steaks", quantity: 2, unit: "pcs" }],
    ["1 slice toaster", { name: "slice toaster", quantity: 1, unit: "pcs" }],
    ["cup noodles 2 cups", { name: "cup noodles 2 cups", quantity: 1, unit: "pcs" }],
    // Unambiguous after a pack size, and the shared units still read.
    ["2 x 400g tins tomatoes", { name: "tomatoes", quantity: 2, unit: "tins" }],
    ["2 cans tomatoes", { name: "tomatoes", quantity: 2, unit: "cans" }],
  ])("keeps the product word in %s", (raw, expected) => {
    expect(parsePastedList(raw)).toEqual([expected]);
  });

  it("tells voice add the shopping vocabulary", () => {
    expect(isUnitWord("dl")).toBe(true);
    expect(isUnitWord("cup")).toBe(false);
  });

  // Review of #1858: a single thousands group before a large metric unit is
  // a Swedish decimal comma; grams, millilitres and counts stay thousands.
  it.each<[string, { name: string; quantity: number; unit: string }]>([
    ["1,500 kg potatis", { name: "potatis", quantity: 1.5, unit: "kg" }],
    ["1,500kg potatis", { name: "potatis", quantity: 1.5, unit: "kg" }],
    ["potatis 1,500 kg", { name: "potatis", quantity: 1.5, unit: "kg" }],
    ["1,250 l mjölk", { name: "mjölk", quantity: 1.25, unit: "l" }],
    ["1,000 g flour", { name: "flour", quantity: 1000, unit: "g" }],
    ["1,500 ml water", { name: "water", quantity: 1500, unit: "ml" }],
    ["1,000,000 kg sand", { name: "sand", quantity: 1_000_000, unit: "kg" }],
    ["1,200 batteries", { name: "batteries", quantity: 1200, unit: "pcs" }],
  ])("reads the comma in %s by its unit", (raw, expected) => {
    expect(parsePastedList(raw)).toEqual([expected]);
  });

  it("ignores blank lines and blank comma segments", () => {
    expect(parsePastedList("Milk\n\n, ,\nEggs")).toEqual([
      { name: "Milk", quantity: 1, unit: "pcs" },
      { name: "Eggs", quantity: 1, unit: "pcs" },
    ]);
  });
});
