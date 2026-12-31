import { describe, expect, it } from "vitest";
import {
  appendIngredientRows,
  blankRow,
  isPlaceholderRow,
  MAX_NOTE_LENGTH,
  rowsFromPastedText,
  type IngredientRow,
} from "./recipe-ingredient-rows";

const fields = (rows: IngredientRow[]) =>
  rows.map(({ name, quantity, unit, note, unitTouched }) => ({ name, quantity, unit, note, unitTouched }));

describe("rowsFromPastedText", () => {
  it("turns each non-empty line into a row, skipping blank lines", () => {
    const rows = rowsFromPastedText("2 dl mjölk\n\n   \n3 eggs\r\n", "en");
    expect(fields(rows)).toEqual([
      { name: "mjölk", quantity: "2", unit: "dl", note: "", unitTouched: true },
      { name: "eggs", quantity: "3", unit: "pcs", note: "", unitTouched: true },
    ]);
  });

  it("keeps the original line and gives every row its own uid", () => {
    const rows = rowsFromPastedText("2 dl mjölk\n2 dl mjölk", "en");
    expect(rows[0].rawText).toBe("2 dl mjölk");
    expect(rows[0].uid).not.toBe(rows[1].uid);
    expect(rows[0].linkedItemId).toBeNull();
  });

  it("splits the prep note off the name", () => {
    const [row] = rowsFromPastedText("1 gul lök, finhackad", "en");
    expect(row.name).toBe("gul lök");
    expect(row.note).toBe("finhackad");
  });

  it("rounds the quantity to two decimals", () => {
    const [row] = rowsFromPastedText("1/3 dl grädde", "en");
    expect(row.quantity).toBe("0.33");
  });

  it("writes the quantity in the viewer's decimal mark (UX-239)", () => {
    expect(rowsFromPastedText("1/3 dl grädde\n2,5 dl mjölk", "sv").map((row) => row.quantity)).toEqual(["0,33", "2,5"]);
    expect(rowsFromPastedText("2,5 dl mjölk", "en")[0].quantity).toBe("2.5");
  });

  it("strips list bullets so the quantity is still read", () => {
    expect(fields(rowsFromPastedText("- 2 dl mjölk\n• 1 lök\n* salt", "en"))).toEqual([
      { name: "mjölk", quantity: "2", unit: "dl", note: "", unitTouched: true },
      { name: "lök", quantity: "1", unit: "pcs", note: "", unitTouched: true },
      { name: "salt", quantity: "1", unit: "pcs", note: "", unitTouched: true },
    ]);
  });

  it("makes two rows of salt and pepper, like the importers", () => {
    expect(rowsFromPastedText("salt och peppar", "en").map((row) => row.name)).toEqual(["salt", "peppar"]);
  });

  it("clamps fields to what the save accepts", () => {
    const [row] = rowsFromPastedText(`1 lök, ${"x".repeat(400)}`, "en");
    expect(row.note.length).toBe(MAX_NOTE_LENGTH);
    expect(row.rawText.length).toBe(300);
    const [long] = rowsFromPastedText("y".repeat(200), "en");
    expect(long.name.length).toBe(120);
  });

  it("returns nothing for empty text", () => {
    expect(rowsFromPastedText("", "en")).toEqual([]);
    expect(rowsFromPastedText(" \n - \n", "en")).toEqual([]);
  });
});

describe("appendIngredientRows", () => {
  const named = (name: string): IngredientRow => ({ ...blankRow(), name });

  it("replaces the blank starting row instead of keeping it", () => {
    const pasted = [named("mjölk"), named("lök")];
    expect(appendIngredientRows([blankRow()], pasted)).toEqual(pasted);
  });

  it("appends after filled rows and drops empty placeholders between them", () => {
    const first = named("mjöl");
    const pasted = [named("mjölk")];
    const result = appendIngredientRows([first, blankRow(), { ...blankRow(), name: "   " }], pasted);
    expect(result).toEqual([first, ...pasted]);
  });

  it("changes nothing when nothing was pasted", () => {
    const current = [blankRow()];
    expect(appendIngredientRows(current, [])).toBe(current);
  });

  it("treats a row with no name as a placeholder", () => {
    expect(isPlaceholderRow({ ...blankRow(), quantity: "3" })).toBe(true);
    expect(isPlaceholderRow(named("salt"))).toBe(false);
  });
});
