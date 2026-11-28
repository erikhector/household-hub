// Turns a freeform "brain dump" into structured rows — one item per line, or
// per comma within a line, so "2 cans tomatoes, milk, AA batteries x8" and
// three separate lines parse the same way. Deliberately simple: this only
// needs to save the common cases (a leading amount, a trailing "x8", or a
// trailing "count unit" like the Swedish grocery-app share/export text this
// also feeds — see ImportListDialog — tends to use: "Mjölk 1 l", "Ägg 12
// st") from being retyped in the review step, not parse every possible
// phrasing — anything it gets wrong is still editable there before anything
// is saved. The amount itself (numbers, fractions, ranges, unit words in
// both languages, "500g", "1 x 400g tin") is read by the tokenizer recipe
// import uses too (src/lib/quantity-parse.ts), so a line reads the same in
// both places.

import {
  isUnitWord as isAnyUnitWord,
  quantityForUnit,
  readLeadingNumber,
  readTrailingAmount,
  readUnit,
} from "@/lib/quantity-parse";

export type ParsedItem = { name: string; quantity: number; unit: string };

// Everything here reads the "shopping" vocabulary: unit words that also
// start a product name ("2 cup noodles", "1 pound cake", "1 tin foil") stay
// in the name. See RECIPE_ONLY_UNIT_WORDS in the tokenizer.
const VOCABULARY = "shopping";

/** Whether `word` is a unit word on a shopping list. Voice add imports
 * this from here; the vocabulary lives in the tokenizer. */
export function isUnitWord(word: string): boolean {
  return isAnyUnitWord(word, VOCABULARY);
}

// Strips a leading bullet/checkbox marker some apps' share text uses
// ("- Mjölk", "• Ägg", "[ ] Bröd", "☐ Smör", "✓ Ost") before the count/unit
// patterns below ever see the line.
const LEADING_MARKER = /^(?:[-*•]|\[\s?[xX]?\s?\]|[☐☑✓✔])\s*/;

const TRAILING_COUNT = /^(.+?)\s*(?:x|×)\s*(\d+(?:[.,]\d+)?)$/i;

/** A line as parseLine reads it: trimmed, with any bullet/checkbox removed. */
export function stripListMarker(raw: string): string {
  return raw.trim().replace(LEADING_MARKER, "").trim();
}

// "2 l mjölk", "500g minced beef", "½ l cream", "1 x 400g tin tomatoes".
// The list has no note field, so what the tokenizer would put in one (a
// pack size, a second "+ 1 tsk" measure) is dropped rather than left in
// the name: smart add creates a pantry item from the name when nothing
// matches, and "400g chopped tomatoes" would be a permanent wrong item.
function parseLeading(line: string): ParsedItem | null {
  const leading = readLeadingNumber(line, VOCABULARY);
  if (!leading?.rest) return null;
  const split = readUnit(leading.rest, leading.glued, VOCABULARY);
  if (!split) return null;
  const quantity = leading.raw ? quantityForUnit(leading.raw, leading.quantity, split.unit) : leading.quantity;
  return { name: split.name, quantity, unit: split.unit ?? "pcs" };
}

function parseLine(raw: string): ParsedItem | null {
  const line = stripListMarker(raw);
  if (!line) return null;

  const leading = parseLeading(line);
  if (leading) return leading;

  const trailing = line.match(TRAILING_COUNT);
  if (trailing) {
    const name = trailing[1].trim();
    const quantity = Number(trailing[2].replace(",", "."));
    if (name && Number.isFinite(quantity) && quantity > 0) {
      return { name, quantity, unit: "pcs" };
    }
  }

  const trailingUnit = readTrailingAmount(line, VOCABULARY);
  if (trailingUnit) return trailingUnit;

  return { name: line, quantity: 1, unit: "pcs" };
}

const DIGIT = /\d/;

function isDecimalComma(line: string, i: number): boolean {
  return DIGIT.test(line[i - 1] ?? "") && DIGIT.test(line[i + 1] ?? "");
}

/**
 * Index of every comma in `line` that separates items, i.e. one outside a
 * bracket pair: "tablets (lemon-free, 120 st), towels" has one, not two. A
 * bracket that is never closed doesn't count as open, so a stray "(" can't
 * swallow the rest of the line. A comma with a digit directly on both sides
 * is a decimal comma, not a separator (UX-200): Swedish writes "1,5 l
 * mjölk", which is one item that the count patterns above read as 1.5. A
 * list typed without spaces ("bröd,2 l mjölk") still splits, since the
 * comma has a letter on one side.
 */
export function topLevelCommaIndexes(line: string): number[] {
  const closes: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const indexes: number[] = [];
  const open: string[] = [];
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (closes[ch] && line.indexOf(closes[ch], i + 1) !== -1) open.push(closes[ch]);
    else if (open.length > 0 && ch === open[open.length - 1]) open.pop();
    else if (ch === "," && open.length === 0 && !isDecimalComma(line, i)) indexes.push(i);
  }
  return indexes;
}

function splitOnTopLevelCommas(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const i of topLevelCommaIndexes(line)) {
    parts.push(line.slice(start, i));
    start = i + 1;
  }
  parts.push(line.slice(start));
  return parts;
}

export function parsePastedList(input: string): ParsedItem[] {
  const items: ParsedItem[] = [];
  for (const line of input.split(/\n+/)) {
    for (const segment of splitOnTopLevelCommas(line)) {
      const parsed = parseLine(segment);
      if (parsed) items.push(parsed);
    }
  }
  return items;
}
