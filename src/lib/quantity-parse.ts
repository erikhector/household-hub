// The one quantity/unit tokenizer behind both freeform parsers: the
// shopping list's smart add and the inventory/shopping paste dialogs
// (inventory/parse-pasted-list.ts), and recipe import
// (recipe-import/parse-ingredient.ts). Before this they each had their own
// number pattern and unit list, so "500g minced beef" was a quantity to one
// and a product name to the other, and smart add created a pantry item
// called "500g minced beef". Both now read an amount the same way; what
// each does with the rest of the line (notes, brackets, salt-and-pepper)
// stays in its own module.
//
// Deliberately small: it reads the amount at the start of a line ("2 dl",
// "500g", "½", "2–3", "1 x 400g tin", "a pinch of") or at its end ("mjölk
// 2 l", "milk 2l") and leaves everything else alone. When it can't read an
// amount confidently it returns null, and the caller keeps the whole line
// as the name, which the user can still fix before anything is saved.

// Every unit word either parser strips into `unit`, English and Swedish.
// Spellings are kept as written (lowercased): canonicalUnit() in
// src/lib/units.ts is what makes "msk" and "tbsp" compare equal later.
const UNIT_WORDS = new Set([
  // Counts and packaging
  "pcs",
  "pc",
  "piece",
  "pieces",
  "can",
  "cans",
  "tin",
  "tins",
  "bottle",
  "bottles",
  "bag",
  "bags",
  "box",
  "boxes",
  "pack",
  "packs",
  "packet",
  "packets",
  "package",
  "packages",
  "pkg",
  "carton",
  "cartons",
  "roll",
  "rolls",
  "jar",
  "jars",
  "bunch",
  "bunches",
  "head",
  "heads",
  "stalk",
  "stalks",
  "stick",
  "sticks",
  "clove",
  "cloves",
  "slice",
  "slices",
  "cube",
  "cubes",
  "sprig",
  "sprigs",
  "handful",
  "handfuls",
  "pinch",
  "pinches",
  "dash",
  "dashes",
  // Weight
  "mg",
  "g",
  "gram",
  "grams",
  "hg",
  "kg",
  "kilo",
  "kilogram",
  "kilograms",
  "oz",
  "ounce",
  "ounces",
  "lb",
  "lbs",
  "pound",
  "pounds",
  // Volume
  "ml",
  "milliliter",
  "milliliters",
  "millilitre",
  "millilitres",
  "cl",
  "dl",
  "l",
  "liter",
  "liters",
  "litre",
  "litres",
  "cup",
  "cups",
  "tbsp",
  "tablespoon",
  "tablespoons",
  "tsp",
  "teaspoon",
  "teaspoons",
  // Swedish (ICA's shared lists and recipe JSON-LD among them)
  "st",
  "styck",
  "msk",
  "tsk",
  "krm",
  "förp",
  "förpackning",
  "förpackningar",
  "paket",
  "port",
  "ask",
  "askar",
  "burk",
  "burkar",
  "påse",
  "påsar",
  "flaska",
  "flaskor",
  "låda",
  "lådor",
  "rulle",
  "rullar",
  "bunt",
  "buntar",
  "knippe",
  "knippen",
  "klyfta",
  "klyftor",
  "skiva",
  "skivor",
  "tärning",
  "tärningar",
  "kruka",
  "krukor",
  "kvist",
  "kvistar",
  "näve",
  "nävar",
  "nypa",
  "nypor",
]);

// "tbsp." and "st." are the same unit; a stray comma ("1 msk, socker") too.
function unitKey(word: string): string {
  return word.toLowerCase().replace(/[.,]$/, "");
}

/** Whether `word` is a unit word ("dl", "msk", "cans", "tbsp.") — voice
 * add (normalizeVoiceTranscript) uses it to know a spoken number belongs
 * to a unit even when the number isn't first in the item. */
export function isUnitWord(word: string): boolean {
  return UNIT_WORDS.has(unitKey(word));
}

// Unicode vulgar fractions as recipe sites and phones write them ("½ tsk
// salt", "1½ dl mjölk"). Anything outside this map is left alone, so the
// line falls back to the whole-text name rather than a wrong number.
const UNICODE_FRACTIONS: Record<string, number> = {
  "½": 1 / 2,
  "⅓": 1 / 3,
  "⅔": 2 / 3,
  "¼": 1 / 4,
  "¾": 3 / 4,
  "⅕": 1 / 5,
  "⅙": 1 / 6,
  "⅚": 5 / 6,
  "⅛": 1 / 8,
  "⅜": 3 / 8,
  "⅝": 5 / 8,
  "⅞": 7 / 8,
};
const FRACTION_CHARS = Object.keys(UNICODE_FRACTIONS).join("");
const UNICODE_QUANTITY_RE = new RegExp(`^(\\d*)\\s*([${FRACTION_CHARS}])$`);

// "1,000" / "12,500": a non-zero lead of 1–3 digits, then groups of exactly
// three. Read as thousands, not as a Swedish decimal, because an amount
// with three decimals ("1,500 kg") is far rarer than an English "1,000 g",
// and reading that as 1 g would be silently wrong. A leading zero ("0,125
// l") stays a decimal.
const THOUSANDS_SRC = "[1-9]\\d{0,2}(?:,\\d{3})+(?![\\d,])";
const THOUSANDS_RE = new RegExp(`^${THOUSANDS_SRC}$`);

// One quantity: "1½" / "1 ½", "1 1/2", "1/2", "1,000", "1.5" / "1,5", "3",
// or a bare "½". Order matters: the longer forms must be tried before a
// plain integer so "1 1/2" isn't read as "1" followed by the name "1/2 cup
// …". A comma only counts with digits after it, so a note comma ("1,
// finhackad") never becomes part of the number.
export const NUMBER_SRC = `(?:\\d+\\s*[${FRACTION_CHARS}]|\\d+\\s+\\d+/\\d+|\\d+/\\d+|${THOUSANDS_SRC}|\\d+(?:[.,]\\d+)?|[${FRACTION_CHARS}])`;

/** The value of one NUMBER_SRC match ("1½" → 1.5, "1,5" → 1.5, "1,000" →
 * 1000), or null if it isn't a finite number. */
export function parseQuantity(raw: string): number | null {
  const unicode = raw.match(UNICODE_QUANTITY_RE);
  if (unicode) {
    const whole = unicode[1] ? Number(unicode[1]) : 0;
    return whole + UNICODE_FRACTIONS[unicode[2]];
  }
  if (raw.includes(" ")) {
    // Mixed number, e.g. "1 1/2"
    const [whole, frac] = raw.split(" ");
    const [n, d] = frac.split("/").map(Number);
    if (!d) return null;
    const wholeNum = Number(whole);
    if (!Number.isFinite(wholeNum) || !Number.isFinite(n)) return null;
    return wholeNum + n / d;
  }
  if (raw.includes("/")) {
    const [n, d] = raw.split("/").map(Number);
    if (!d || !Number.isFinite(n)) return null;
    return n / d;
  }
  if (THOUSANDS_RE.test(raw)) return Number(raw.replace(/,/g, ""));
  // Swedish writes decimals with a comma ("1,5 dl").
  const n = Number(raw.replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

// An optional approximation word ("ca 500 g", "about 2 cups", "ungefär 1
// dl"): the amount is used as-is and the hedge is dropped. Then the
// quantity, an optional range upper bound ("2-3", "2–3", "2 - 3"), and the
// rest, with no space required so a unit glued to the number ("500g",
// "2dl") still lands at the start of the rest.
const LEADING_NUMBER_RE = new RegExp(
  `^(?:(?:ca\\.?|c:a|cirka|ungefär|about|approx\\.?|approximately)\\s+)?(${NUMBER_SRC})(?:\\s*[-–—]\\s*(${NUMBER_SRC}))?(\\s*)(.*)$`,
  "i",
);
// "a pinch of salt", "en nypa salt", "one can tomatoes": an article stands
// for 1, but only in front of a unit word, so "a lot of" or "en gul lök"
// stay plain text.
const LEADING_ARTICLE_RE = /^(?:an?|one|en|ett)\s+(\S+)\s+(.+)$/i;

type LeadingNumber = {
  /** The amount to use: a range's upper bound — better one left over than
   * one short. */
  quantity: number;
  /** The range as written, "2–3", or null when it wasn't one. */
  range: string | null;
  /** Everything after the amount (unit and name), trimmed. */
  rest: string;
  /** No space between the number and the rest ("500g", "7up"). */
  glued: boolean;
};

/**
 * Reads the amount at the start of `text` (whitespace already collapsed):
 * a number, unicode fraction, decimal comma, range or an article before a
 * unit word. Null when the line doesn't start with one, or the number
 * isn't a positive amount.
 */
export function readLeadingNumber(text: string): LeadingNumber | null {
  const match = text.match(LEADING_NUMBER_RE);
  if (!match) {
    const article = text.match(LEADING_ARTICLE_RE);
    if (article && isUnitWord(article[1])) {
      return { quantity: 1, range: null, rest: text.replace(/^\S+\s+/, ""), glued: false };
    }
    return null;
  }
  const [, lowRaw, highRaw, space, rest] = match;
  const low = parseQuantity(lowRaw);
  const high = highRaw ? parseQuantity(highRaw) : null;
  if (low === null || low <= 0) return null;
  if (highRaw && (high === null || high <= 0)) return null;
  return {
    quantity: high !== null ? Math.max(low, high) : low,
    range: highRaw ? `${lowRaw}–${highRaw}` : null,
    rest: rest.trim(),
    glued: space === "" && rest !== "",
  };
}

function takeUnitWord(text: string): { unit: string; rest: string } | null {
  const first = text.match(/^\S+/)?.[0];
  if (!first || !isUnitWord(first)) return null;
  return { unit: unitKey(first), rest: text.slice(first.length).trim() };
}

const MULTIPLIER_RE = /^[x×](?:\s+|(?=\d))/i;
const NUMBER_AT_START_RE = new RegExp(`^${NUMBER_SRC}`);
const COMBO_RE = new RegExp(`^(?:\\+|plus)\\s*${NUMBER_SRC}\\s*(\\S+)\\s+(.+)$`, "i");

type UnitSplit = {
  /** The unit word, lowercased; null when none was written. */
  unit: string | null;
  /** What's left: the thing itself (and any prep text the caller splits). */
  name: string;
  /** Parts of the amount that aren't the quantity: a pack size ("400g" in
   * "1 x 400g tin"), a second measure ("+ 1 tsk" in "1 msk + 1 tsk"). */
  notes: string[];
};

/**
 * Splits what follows a leading number into unit and name:
 *
 *   - "x 400g tin chopped tomatoes" (after "1"): a multiplier, the pack
 *     size goes to `notes`, the unit after it is the unit;
 *   - "msk + 1 tsk socker": the first measure is the unit, the added one
 *     goes to `notes`;
 *   - "cups of flour", "pinch of salt": the "of" is dropped.
 *
 * Null when the number was glued to a word that isn't a unit ("7up",
 * "2percent"): that's a name with a digit in it, not an amount. A unit
 * word on its own ("2 cans") is the name, not a unit, as both parsers
 * always did.
 */
export function readUnit(rest: string, glued: boolean): UnitSplit | null {
  const notes: string[] = [];
  let text = rest;
  let isGlued = glued;

  const multiplier = text.match(MULTIPLIER_RE);
  if (multiplier) {
    const after = text.slice(multiplier[0].length);
    const pack = after.match(NUMBER_AT_START_RE);
    const packUnit = pack ? takeUnitWord(after.slice(pack[0].length).trimStart()) : null;
    if (pack && packUnit?.rest) {
      notes.push(after.slice(0, after.length - packUnit.rest.length).trim());
      text = packUnit.rest;
      isGlued = false;
    } else if (!pack && after) {
      text = after;
      isGlued = false;
    }
  }

  const unitWord = takeUnitWord(text);
  if (!unitWord || !unitWord.rest) {
    if (isGlued) return null;
    return { unit: null, name: text, notes };
  }

  let name = unitWord.rest;
  const combo = name.match(COMBO_RE);
  if (combo && isUnitWord(combo[1])) {
    notes.push(name.slice(0, name.length - combo[2].length).trim());
    name = combo[2];
  }
  if (/^of\s+\S/i.test(name)) name = name.replace(/^of\s+/i, "");
  return { unit: unitWord.unit, name, notes };
}

// "Mjölk 1 l", "milk 2l", "Ägg 12 st", "Mjöl, 300 g": a name, then an
// amount and a unit word at the very end (the Swedish grocery-app
// share/export style). The unit is required, so "Milk 2percent" and "ägg
// 6" stay plain names.
const TRAILING_AMOUNT_RE = new RegExp(`^(.+?)[\\s,]+(${NUMBER_SRC})\\s*([^\\s\\d,]+)$`, "i");

/** Reads a trailing "amount unit" off `text`, or null if it doesn't end in one. */
export function readTrailingAmount(text: string): { name: string; quantity: number; unit: string } | null {
  const match = text.match(TRAILING_AMOUNT_RE);
  if (!match) return null;
  const name = match[1].trim();
  const quantity = parseQuantity(match[2]);
  if (!/\p{L}/u.test(name) || quantity === null || quantity <= 0 || !isUnitWord(match[3])) return null;
  return { name, quantity, unit: unitKey(match[3]) };
}
