// GAP-100 — "Paste a recipe": a whole recipe as plain text (a message, an
// email, a PDF, a page that blocks the URL import, or Squirrel's own "Copy as
// text") split into the recipe form's fields. Pure, and run in the browser:
// nothing is fetched, sent or saved.
//
// The text is read by its headings, the ones the page heuristic knows, so a
// text without an ingredients heading is refused rather than guessed at.

import { isUnitWord } from "@/lib/quantity-parse";
import { normalizeSourceUrl, RECIPE_NOTES_MAX } from "@/lib/recipe-source";
import { INGREDIENTS_HEADING_RE, INSTRUCTIONS_HEADING_RE } from "./parse-heuristic";
import { parseIngredientLine } from "./parse-ingredient";
import type { ParsedIngredient, ParsedRecipe } from "./types";

/** Longer than any recipe the form can hold in practice; past it, it's a
 * whole page or document that was pasted. */
export const RECIPE_TEXT_MAX_LENGTH = 20_000;

// The save action's own caps (recipe-actions.ts). A method or notes over
// them are refused, not cut: a cut would lose the last steps unseen.
const NAME_MAX_LENGTH = 120;
const INSTRUCTIONS_MAX_LENGTH = 4000;
const MAX_INGREDIENT_ROWS = 100;
const UNIT_MAX_LENGTH = 20;
const MAX_SERVINGS = 1000;
// An ingredient's original line is saved up to this length, so nothing past
// it is read either.
const INGREDIENT_LINE_MAX_LENGTH = 300;
// A longer line is prose, never a heading.
const HEADING_MAX_LENGTH = 100;

type TextRecipe = ParsedRecipe & {
  /** Null when the text doesn't say, so the form keeps its own number. */
  servings: number | null;
  notes: string;
  sourceUrl: string | null;
};
type RecipeTextResult = { ok: true; recipe: TextRecipe } | { ok: false; error: "tooLong" | "noIngredients" };

// A list copied from a page or a notes app often keeps its bullets
// ("- 2 dl mjölk", "• 1 lök"), which would hide the leading quantity from
// the parser and end up in the name. Numbered steps ("1. ") are left alone:
// "1." could just as well be a quantity.
const BULLET_RE = /^\s*[-*•·–—▪◦▢□☐]\s*/;

export function stripBullet(line: string): string {
  return line.replace(BULLET_RE, "").trim();
}

// ---------------------------------------------------------------------------
// Grouped thousands
// ---------------------------------------------------------------------------
//
// Swedish writes 1500 as "1 500" (Intl, and so formatRecipeText, with a
// no-break space) and English writes 1250.5 as "1,250.5". The shared
// tokenizer reads the first as 1 of "500 g …" and stops at the dot of the
// second. They are rewritten here, before parseIngredientLine, and not in the
// tokenizer, because in smart add "2 400 g tins" style input is common and
// must keep its reading.

const GROUP_SPACE = "[ \\u00a0\\u202f]";
const GROUPED_SRC = `(?:[1-9]\\d{0,2}(?:${GROUP_SPACE}\\d{3})+(?:[.,]\\d+)?|[1-9]\\d{0,2}(?:,\\d{3})+\\.\\d+)(?!\\d|[.,/]\\d|${GROUP_SPACE}\\d)`;
const AMOUNT_SRC = `(?:${GROUPED_SRC}|\\d+(?:[.,]\\d+)?)`;
const GROUPED_RE = new RegExp(`^${GROUPED_SRC}$`);
// What may stand in front of the amount: a purpose ("Till såsen: ") and a
// hedge ("ca "), both of which parseIngredientLine takes off itself.
const LEADING_AMOUNT_RE = new RegExp(
  `^((?:(?:for|till)\\s[^\\d:]{1,60}:\\s*)?(?:(?:ca\\.?|c:a|cirka|ungefär|about|approx\\.?|approximately)\\s+)?)(${AMOUNT_SRC})(?:(\\s*[-–—]\\s*)(${AMOUNT_SRC}))?(\\s*)(.*)$`,
  "i",
);
// "Vetemjöl 1 500 g". The amount must follow a word, so the "3" in
// "Mjölk 3 1 500 ml" doesn't become part of it.
const TRAILING_AMOUNT_RE = new RegExp(`^(.*[\\p{L})%],?\\s+)(${GROUPED_SRC})(\\s*)(\\S+)$`, "u");

// "2 400 g tins" is two tins, not 2400 g: a container right after the
// measure (or one word later, "2 400 g small tins") makes the first number a
// count.
const PACK_WORDS = new Set(
  (
    "tin tins can cans bottle bottles bag bags box boxes pack packs packet packets package packages pkg carton cartons " +
    "jar jars tubs pouch pouches tube tubes block blocks burk burkar flaska flaskor påse påsar låda lådor ask askar " +
    "paket förp förpackning förpackningar tub tuber kartong kartonger"
  ).split(" "),
);
// "400 g-burkar" / "400 gramsburkar": a measure run together with what it
// measures, so also a pack size.
const PACK_COMPOUND_RE = /^(?:(?:[kmh]?g|[mcd]?l|oz)-|gram(?!s?(?:\s|$)))/i;

/** Whether an amount followed by `rest` holds a grouped number to rewrite. */
function hasGroupedAmount(amounts: string[], rest: string): boolean {
  const grouped = amounts.filter((amount) => GROUPED_RE.test(amount));
  const spaced = grouped.filter((amount) => /\s/.test(amount));
  // "1,250.5" can't be anything else; only a space can also part a count
  // from a pack size.
  if (spaced.length === 0) return grouped.length > 0;
  if (PACK_COMPOUND_RE.test(rest)) return false;
  const [unit, ...next] = rest.toLowerCase().split(/\s+/, 3);
  // Only Squirrel's own copy (or a typesetter) writes a no-break space, so
  // there the number stands on its own ("1 500 hekto …", a household's own
  // unit). A plain space needs a unit after it to count.
  if (!isUnitWord(unit) && spaced.some((amount) => amount.includes(" "))) return false;
  return !next.some((word) => PACK_WORDS.has(word.replace(/[.,]$/, "")));
}

/** "1 250,5" and "1,250.5" → "1250.5"; anything not grouped as it is. */
function ungroup(amount: string): string {
  if (!GROUPED_RE.test(amount)) return amount;
  if (/\s/.test(amount)) return amount.replace(/\s/g, "").replace(",", ".");
  return amount.replace(/,/g, "");
}

function ungroupLine(line: string): string {
  const leading = line.match(LEADING_AMOUNT_RE);
  if (leading) {
    const [, prefix, low, dash, high, space, rest] = leading;
    if (!hasGroupedAmount(high ? [low, high] : [low], rest)) return line;
    // "2 200–250 g steaks" is two of 200–250 g: a range only ever goes up.
    if (high && Number(ungroup(low).replace(",", ".")) >= Number(ungroup(high).replace(",", "."))) return line;
    return `${prefix}${ungroup(low)}${high ? `${dash}${ungroup(high)}` : ""}${space}${rest}`;
  }
  const trailing = line.match(TRAILING_AMOUNT_RE);
  if (!trailing || !isUnitWord(trailing[4])) return line;
  return `${trailing[1]}${ungroup(trailing[2])}${trailing[3]}${trailing[4]}`;
}

// ---------------------------------------------------------------------------
// Ingredients
// ---------------------------------------------------------------------------

// Units Squirrel shows (dictionaries' `units`) that the shared tokenizer
// doesn't read, so a copied "2 kopp mjöl" would come back as 2 pcs of
// "kopp mjöl". Read as "cup" for the split, then given their own unit.
const DISPLAY_UNIT_RE = /^(\p{N}[^\p{L}]*)(kopp|koppar|fl\.? ?oz\.?|pints?|quarts?|gallons?)\s+(?=\S)/iu;

function displayUnit(word: string): string {
  const unit = word.toLowerCase();
  if (unit.startsWith("kopp")) return "cup";
  return unit.startsWith("fl") ? "fl oz" : unit.replace(/s$/, "");
}

function parseIngredient(line: string): ParsedIngredient[] {
  const rawText = line.slice(0, INGREDIENT_LINE_MAX_LENGTH);
  const ungrouped = ungroupLine(rawText);
  const special = ungrouped.match(DISPLAY_UNIT_RE);
  const readable = special ? `${special[1]}cup ${ungrouped.slice(special[0].length)}` : ungrouped;
  return parseIngredientLine(readable)
    .map((row) => ({
      ...row,
      name: row.name.trim().slice(0, NAME_MAX_LENGTH),
      // Two decimals, as the URL import's toFormRow: "⅓ dl" would otherwise
      // show as 0.3333333333333333.
      quantity: Math.round(row.quantity * 100) / 100,
      unit: (special && row.unit === "cup" ? displayUnit(special[2]) : row.unit).slice(0, UNIT_MAX_LENGTH),
      rawText: rawText.replace(/\s+/g, " "),
    }))
    .filter((row) => row.name);
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

type Section = "ingredients" | "instructions" | "notes";

const NOTES_HEADING_RE = /^(?:notes?|anteckning(?:ar)?|tips)$/i;

function headingOf(line: string): Section | null {
  if (line.length > HEADING_MAX_LENGTH) return null;
  const text = plainTitle(line).replace(/\s*:$/, "");
  if (INGREDIENTS_HEADING_RE.test(text)) return "ingredients";
  if (INSTRUCTIONS_HEADING_RE.test(text)) return "instructions";
  return NOTES_HEADING_RE.test(text) ? "notes" : null;
}

/** Without the marks chat apps and Markdown put around a title
 * ("*Ingredients:*", "## Method"). */
function plainTitle(line: string): string {
  return line.replace(/^[#*_\s]+/, "").replace(/[*_\s]+$/, "");
}

// "4 portions" / "4 portioner" (formatRecipeText's own line), "Serves 4",
// "Servings: 4–6" (the first number, like the file import).
const SERVINGS_WORD = "(?:portion(?:s|er)?|servings?|people|persons?|personer)";
const SERVINGS_COUNT_SRC = `(\\d{1,4})(?:\\s*[-–]\\s*\\d{1,4})?\\s*${SERVINGS_WORD}`;
const SERVINGS_LABEL_SRC = "(?:serves|servings?|portions?|portioner|antal portioner)\\s*:?\\s*(\\d{1,4})(?:\\s*[-–]\\s*\\d{1,4})?";
const SERVINGS_LINE_RE = new RegExp(`^(?:${SERVINGS_COUNT_SRC}|${SERVINGS_LABEL_SRC}(?:\\s+${SERVINGS_WORD})?)\\.?$`, "i");
// The same inside an ingredients heading: "Ingredienser (4 portioner)",
// or "Ingredients for 4".
const SERVINGS_IN_HEADING_RE = new RegExp(
  `\\b(?:${SERVINGS_COUNT_SRC}|${SERVINGS_LABEL_SRC}|(?:for|för)\\s+(\\d{1,4})$)`,
  "i",
);

function readServings(line: string, re: RegExp): number | null {
  if (line.length > HEADING_MAX_LENGTH) return null;
  const match = plainTitle(line).match(re);
  const count = Number(match?.[1] ?? match?.[2] ?? match?.[3]);
  return count >= 1 && count <= MAX_SERVINGS ? count : null;
}

// "1. ", "2) ", "Step 3:", or a number alone on its line, as a PDF's step
// numbers often paste. "1.5 dl" and "10 minutes" are not step numbers.
const STEP_NUMBER_RE = /^(?:(?:step|steg)\s*\d{1,3}(?:\s*[.):–-]\s*|$)|\d{1,3}(?:[.)](?:\s+|(?=\p{L})|$)|$))/iu;

function stepText(line: string): string {
  // One mark only: a step whose own text starts with a number or a dash
  // keeps it when it comes back from "Copy as text".
  return STEP_NUMBER_RE.test(line) ? line.replace(STEP_NUMBER_RE, "").trim() : stripBullet(line);
}

const SOURCE_LINE_RE = /^(?:source|källa)\s*:\s*(\S+)$/i;
const HAS_TEXT_RE = /[\p{L}\p{N}]/u;

/**
 * Splits a pasted recipe into the form's fields: the first line is the name,
 * then each section under its heading. Refuses a text with no ingredients
 * under an ingredients heading, and one with more than a recipe can hold, so
 * the form is only ever filled in from something recipe-shaped. Other text
 * above the first heading (an introduction, cooking times) is left out, as
 * in the other imports.
 */
export function parseRecipeText(text: string): RecipeTextResult {
  if (text.length > RECIPE_TEXT_MAX_LENGTH) return { ok: false, error: "tooLong" };
  const lines = text
    .replace(/[\u200b\u2060\ufeff]/g, "")
    .split(/\r\n|[\n\r\v\f\u2028\u2029]/)
    .map((line) => line.trim());

  // The last one, where formatRecipeText puts it: an earlier one can be part
  // of the notes.
  let sourceUrl: string | null = null;
  for (let i = lines.length - 1; i >= 0 && !sourceUrl; i--) {
    sourceUrl = normalizeSourceUrl(lines[i].match(SOURCE_LINE_RE)?.[1]);
    if (sourceUrl) lines.splice(i, 1);
  }

  let name = "";
  let servings: number | null = null;
  const ingredients: ParsedIngredient[] = [];
  const steps: string[] = [];
  const notes: string[] = [];
  let section: Section | null = null;
  const seen = new Set<Section>();

  for (const line of lines) {
    const heading = headingOf(line);
    // The notes are free text and come last in Squirrel's own copy, so there
    // a heading only counts if its section hasn't been read yet.
    if (heading && !(section === "notes" && seen.has(heading))) {
      if (heading === "ingredients") servings ??= readServings(line, SERVINGS_IN_HEADING_RE);
      section = heading;
      seen.add(heading);
      continue;
    }
    if (section === "notes") {
      notes.push(line);
      continue;
    }
    if (!HAS_TEXT_RE.test(line)) continue;
    if (section === "instructions") {
      const step = stepText(line);
      if (step) steps.push(step);
      continue;
    }
    const count = readServings(line, SERVINGS_LINE_RE);
    if (count !== null) {
      servings ??= count;
    } else if (section === "ingredients") {
      ingredients.push(...parseIngredient(stripBullet(line)));
    } else if (/^https?:\/\/\S+$/i.test(line)) {
      // A shared page's address above the recipe is its source, not its name.
      sourceUrl ??= normalizeSourceUrl(line);
    } else {
      name ||= plainTitle(line).slice(0, NAME_MAX_LENGTH).trim();
    }
  }

  if (ingredients.length === 0) return { ok: false, error: "noIngredients" };
  const instructions = steps.join("\n");
  const noteText = notes.join("\n").trim();
  if (
    ingredients.length > MAX_INGREDIENT_ROWS ||
    instructions.length > INSTRUCTIONS_MAX_LENGTH ||
    noteText.length > RECIPE_NOTES_MAX
  ) {
    return { ok: false, error: "tooLong" };
  }
  return { ok: true, recipe: { name, servings, instructions, ingredients, notes: noteText, sourceUrl } };
}
