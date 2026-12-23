import { parseIngredientLine } from "@/lib/recipe-import/parse-ingredient";
import { newUid } from "@/lib/uid";

// Same caps as recipe-actions.ts's ingredient rawText/note (MATCH-2), and
// the form's own name/unit field lengths.
export const MAX_RAW_TEXT_LENGTH = 300;
export const MAX_NOTE_LENGTH = 200;
const MAX_NAME_LENGTH = 120;
const MAX_UNIT_LENGTH = 20;

// One ingredient row of RecipeFormDialog.
//
// `unitTouched` tracks whether the user has explicitly set the unit for a
// row, so picking an ingredient name can preselect its usual unit (from
// ingredientUnits) without ever overwriting a unit the user chose on
// purpose. Rows that already carry a real unit (loaded from a saved recipe,
// a URL import or pasted lines) start touched — flipping the name there
// swaps out the ingredient, not its already-deliberate unit.
//
// `linkedItemId`/`linkedName` (MATCH-1): the item a saved row is linked to
// and the name it had when the dialog opened. The link is carried to the
// matcher only while the name is still that name, so editing a recipe
// never re-matches a row the user didn't touch, and renaming one does.
// `untracked` (MATCH-2) is carried the same way for a "Don't track" row.
//
// `rawText`/`note` (MATCH-2): an imported row's original line and its prep
// note, saved with the row. The note is shown under the row; the original
// line is dropped once the row is edited, since it no longer describes it.
export type IngredientRow = {
  uid: string;
  name: string;
  quantity: string;
  unit: string;
  unitTouched: boolean;
  linkedItemId: string | null;
  untracked: boolean;
  linkedName: string;
  rawText: string;
  note: string;
};

export function blankRow(): IngredientRow {
  return {
    // newUid, not crypto.randomUUID(): the latter throws in insecure
    // contexts (plain-HTTP LAN testing) — see src/lib/uid.ts.
    uid: newUid(),
    name: "",
    quantity: "1",
    unit: "pcs",
    unitTouched: false,
    linkedItemId: null,
    untracked: false,
    linkedName: "",
    rawText: "",
    note: "",
  };
}

// A list copied from a page or a notes app often keeps its bullets
// ("- 2 dl mjölk", "• 1 lök"), which would hide the leading quantity from
// the parser and end up in the name. Numbered steps ("1. ") are left alone:
// "1." could just as well be a quantity.
const BULLET_RE = /^\s*[-*•·–—▪◦▢□☐]\s*/;

/**
 * "Paste ingredients": each non-empty line through the same parser the
 * importers use (so "salt och peppar" is two rows), as form rows. The
 * quantity is rounded to two decimals like parse.ts's toFormRow ("⅓ dl"
 * would otherwise show as 0.3333333333333333), and every field is clamped
 * to what the form and the save action accept, so one long line can't make
 * the whole save fail.
 */
export function rowsFromPastedText(text: string): IngredientRow[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(BULLET_RE, "").trim())
    .filter(Boolean)
    .flatMap((line) => parseIngredientLine(line))
    .filter((parsed) => parsed.name.trim())
    .map((parsed) => ({
      ...blankRow(),
      name: parsed.name.trim().slice(0, MAX_NAME_LENGTH),
      quantity: String(Math.round(parsed.quantity * 100) / 100),
      unit: (parsed.unit.trim() || "pcs").slice(0, MAX_UNIT_LENGTH),
      unitTouched: true,
      rawText: (parsed.rawText ?? "").slice(0, MAX_RAW_TEXT_LENGTH),
      note: (parsed.note ?? "").slice(0, MAX_NOTE_LENGTH),
    }));
}

/** A row with no name is a placeholder: Save skips it anyway. */
export const isPlaceholderRow = (row: IngredientRow) => !row.name.trim();

/**
 * Appends rows (pasted ones) after the rows already in the form. Empty
 * placeholder rows (the blank row a new recipe starts with, or one added
 * and never filled) are dropped instead of being left between real ones.
 * Adding nothing changes nothing.
 */
export function appendIngredientRows(current: IngredientRow[], added: IngredientRow[]): IngredientRow[] {
  if (added.length === 0) return current;
  return [...current.filter((row) => !isPlaceholderRow(row)), ...added];
}
