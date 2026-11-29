import {
  NUMBER_SRC,
  parseQuantity,
  quantityForUnit,
  readLeadingNumber,
  readTrailingAmount,
  readUnit,
} from "@/lib/quantity-parse";
import type { ParsedIngredient } from "./types";

// ---------------------------------------------------------------------------
// Ingredient-string splitting
// ---------------------------------------------------------------------------
//
// The amount (numbers, fractions, ranges, the unit vocabulary in both
// languages, "500g", "1 x 400g tin", "1 msk + 1 tsk", "a pinch of") is read
// by the tokenizer shared with the shopping list's smart add
// (src/lib/quantity-parse.ts). What's here is recipe-specific: notes,
// prep words, "juice of", section headers and salt-and-pepper.

// Preparation words that sites put in front of the ingredient ("finhackad
// gul lök", "finely chopped onion") and that are moved to the note. Kept to
// words that never name a product you buy: "krossade tomater", "riven ost",
// "skivad mandel", "hackade tomater", "crushed red pepper", "minced garlic"
// and "chopped tomatoes" are all packaged goods, and stripping them would
// link to the wrong item (fresh tomatoes, cheese, the vegetable). Anything
// else stays in the name; a prep note after a comma or in parentheses is
// still split off.
const PREP_ADJECTIVES = new Set(["finhackad", "finhackade", "grovhackad", "grovhackade", "pressad", "pressade"]);
// Two-word forms: a degree adverb makes it plain this is preparation, even
// though the bare participle ("chopped tomatoes", "hackade tomater") can be
// a product.
const PREP_ADVERBS = new Set(["fint", "grovt", "finely", "roughly", "coarsely"]);
const PREP_ADVERB_TARGETS = new Set(["hackad", "hackade", "chopped"]);
// Size words go to the note the same way: "1 large onion" is an onion, and
// "large onion" would never link to the pantry's "Onion".
const SIZE_WORDS = new Set([
  "large",
  "small",
  "medium",
  "big",
  "stor",
  "stora",
  "storlek",
  "liten",
  "litet",
  "lilla",
  "små",
  "medelstor",
  "medelstora",
]);

function takeLeadingPrep(name: string): { name: string; prep: string | null } {
  const words = name.split(" ");
  let i = 0;
  while (i < words.length) {
    const word = words[i].toLowerCase();
    if (PREP_ADJECTIVES.has(word) || SIZE_WORDS.has(word)) i += 1;
    else if (PREP_ADVERBS.has(word) && PREP_ADVERB_TARGETS.has(words[i + 1]?.toLowerCase() ?? "")) i += 2;
    else break;
  }
  // Never strip the whole name ("finhackad" alone is still what the line says).
  if (i === 0 || i >= words.length) return { name, prep: null };
  return { name: words.slice(i).join(" "), prep: words.slice(0, i).join(" ") };
}

// Pulls every "(…)" out of the text, returning what's left (whitespace
// collapsed) and the non-empty insides in order.
function takeParentheses(text: string): { text: string; notes: string[] } {
  const notes: string[] = [];
  const rest = text.replace(/\(([^()]*)\)/g, (_, inner: string) => {
    if (inner.trim()) notes.push(inner.trim());
    return " ";
  });
  return { text: rest.replace(/\s+/g, " ").trim(), notes };
}

/**
 * Split the name part of an ingredient line into the thing itself and a
 * preparation note: everything inside parentheses, everything after the
 * first comma, and a leading prep-adjective list all go to the note
 * ("gul lök, finhackad" → "gul lök" + "finhackad"). If that would leave no
 * name, the text is kept whole.
 */
function splitNote(text: string): { name: string; notes: string[] } {
  const parens = takeParentheses(text);
  const notes = [...parens.notes];
  let name = parens.text;
  const comma = name.indexOf(",");
  if (comma !== -1) {
    const after = name.slice(comma + 1).trim();
    if (after) notes.push(after);
    name = name.slice(0, comma).trim();
  }
  const prep = takeLeadingPrep(name);
  if (prep.prep) {
    notes.unshift(prep.prep);
    name = prep.name;
  }
  if (!name) return { name: text, notes: [] };
  return { name, notes };
}

function withNote(ingredient: ParsedIngredient, notes: string[]): ParsedIngredient {
  return notes.length > 0 ? { ...ingredient, note: notes.join(", ") } : ingredient;
}

// "Juice of 1 lemon", "zest and juice of ½ lime", "saften av 1 citron",
// "rivet skal av 1 apelsin": the fruit is what you buy, so it's the name and
// the part used goes to the note.
const PART_SRC = "(?:finely |rivet |grated )?(?:zest|juice|rind|skal(?:et)?|saft(?:en)?)";
const PART_OF_RE = new RegExp(
  `^(${PART_SRC}(?:\\s+(?:and|och|&)\\s+${PART_SRC})?)\\s+(?:of|av|från)\\s+(${NUMBER_SRC}|an?|one|en|ett)\\s+(.+)$`,
  "i",
);

function whole(trimmed: string, rawText: string): ParsedIngredient {
  const { name, notes } = splitNote(trimmed);
  return withNote({ name, quantity: 1, unit: "pcs", rawText }, notes);
}

/**
 * Best-effort split of a schema.org `recipeIngredient` string (e.g.
 * "2 cups flour", "1 1/2 tbsp olive oil", "1,5 dl mjölk", "2-3
 * vitlöksklyftor", "1 gul lök, finhackad", "milk 2l") into
 * quantity/unit/name plus a preparation `note`. `rawText` keeps the
 * original line. Falls back to putting the whole string in `name` with
 * quantity 1 whenever it can't confidently split — never guesses wrong.
 * This parses exactly one ingredient; use `parseIngredientLine` for lines
 * that can hold two ("salt och peppar") or none (a section header).
 */
export function parseIngredientString(raw: string): ParsedIngredient {
  const rawText = raw.trim().replace(/\s+/g, " ");
  if (!rawText) return { name: "", quantity: 1, unit: "pcs" };
  // U+2044 FRACTION SLASH ("1⁄2") reads as an ordinary slash.
  const trimmed = rawText.replace(/⁄/g, "/");

  const part = trimmed.match(PART_OF_RE);
  if (part) {
    const quantity = parseQuantity(part[2]) ?? 1;
    const { name, notes } = splitNote(part[3]);
    if (quantity > 0) return withNote({ name, quantity, unit: "pcs", rawText }, [part[1].toLowerCase(), ...notes]);
  }

  const leading = readLeadingNumber(trimmed);
  if (!leading) {
    // No amount up front: maybe one at the end ("milk 2l", "mjölk 2 l").
    const { text, notes: parenNotes } = takeParentheses(trimmed);
    const trailing = readTrailingAmount(text);
    if (!trailing) return whole(trimmed, rawText);
    const { name, notes } = splitNote(trailing.name);
    return withNote({ name, quantity: trailing.quantity, unit: trailing.unit, rawText }, [...parenNotes, ...notes]);
  }

  // Parentheses come out before the unit check, so a pack size between the
  // number and the unit ("1 (400 g) burk tomater") doesn't hide the unit.
  const { text: rest, notes: parenNotes } = takeParentheses(leading.rest);
  if (!rest) return whole(trimmed, rawText);
  const split = readUnit(rest, leading.glued && !leading.rest.startsWith("("));
  if (!split) return whole(trimmed, rawText);

  // A range ("2-3 vitlöksklyftor") buys the upper bound (the tokenizer's
  // quantity) and keeps the range itself in the note.
  const rangeNote = leading.range ? [leading.range] : [];
  const { name, notes } = splitNote(split.name);
  const quantity = leading.raw ? quantityForUnit(leading.raw, leading.quantity, split.unit) : leading.quantity;
  return withNote({ name, quantity, unit: split.unit ?? "pcs", rawText }, [
    ...rangeNote,
    ...parenNotes,
    ...split.notes,
    ...notes,
  ]);
}

// "Salt och peppar" / "salt and pepper" / "salt, peppar" is two things in
// the pantry, so it becomes two rows. Only this fixed pair: a general "X och
// Y" split would break real names like "sweet and sour sauce".
const SALT_SRC = "salt|flingsalt|havssalt|sea salt";
const PEPPER_SRC = "(?:svart|vit)?peppar|(?:black |white )?pepper";
const SALT_AND_PEPPER_RE = new RegExp(`^(${SALT_SRC})\\s+(?:och|and|&)\\s+(${PEPPER_SRC})$`, "i");
const SALT_RE = new RegExp(`^(?:${SALT_SRC})$`, "i");
const PEPPER_RE = new RegExp(`^(?:${PEPPER_SRC})$`, "i");

// Sites put sub-headings in the ingredient list itself ("Sås:", "Till
// servering:", "For the sauce", "For the dressing:"). Only a line with
// nothing after its colon, or a "For …" / "Till …" too short to name
// anything to buy, is a heading: "For the X" or "For the X Y" (the article
// makes it a heading), or "For X" / "Till X" with a single word. Anything
// longer carries the ingredient after the purpose ("Till servering: ris",
// "For frying oil", "Till stekning smör"), which `splitPurpose` keeps.
// Never when an amount starts the line: "2 dl grädde:" is still cream.
const HEADER_COLON_RE = /:$/;
const HEADER_PHRASE_RE = /^(?:(?:for|till)\s+[^\d\s:]+|for\s+the\s+[^\d\s:]+(?:\s+[^\d\s:]+)?)$/i;

function isSectionHeader(line: string): boolean {
  if (!line || readLeadingNumber(line)) return false;
  return HEADER_COLON_RE.test(line) || HEADER_PHRASE_RE.test(line);
}

// "Till servering: ris", "For the sauce: 2 dl cream" (up to four words
// before the colon), or "For frying oil", "Till stekning smör", "for
// garnish parsley" (one purpose word, then the ingredient): the purpose
// goes to the note and the rest is parsed as the ingredient line.
const PURPOSE_COLON_RE = /^((?:for|till)(?:\s+[^\d\s:]+){1,4}):\s*(.+)$/i;
const PURPOSE_WORD_RE = /^((?:for|till)\s+(?!the\s)[^\d\s:]+)\s+(.+)$/i;

function splitPurpose(line: string): { purpose: string; rest: string } | null {
  const match = line.match(PURPOSE_COLON_RE) ?? line.match(PURPOSE_WORD_RE);
  return match ? { purpose: match[1].toLowerCase(), rest: match[2] } : null;
}

/**
 * Parse one ingredient line into zero or more rows: `parseIngredientString`,
 * plus splitting "salt och peppar" into a salt row and a pepper row (both
 * keep the line's quantity, unit, note and `rawText`), no row at all for a
 * section header ("Sås:", "For the sauce"), and a purpose prefix ("Till
 * servering: ris", "For frying oil") moved to the note. Every caller flatMaps
 * lines, so a header simply drops out of the list.
 */
export function parseIngredientLine(raw: string): ParsedIngredient[] {
  const line = raw.trim().replace(/\s+/g, " ");
  if (isSectionHeader(line)) return [];
  const purpose = splitPurpose(line);
  if (purpose) {
    return parseIngredientLine(purpose.rest).map((ingredient) => ({
      ...ingredient,
      note: ingredient.note ? `${purpose.purpose}, ${ingredient.note}` : purpose.purpose,
      rawText: line,
    }));
  }
  const parsed = parseIngredientString(raw);
  const pair = parsed.name.match(SALT_AND_PEPPER_RE);
  if (pair) {
    return [
      { ...parsed, name: pair[1] },
      { ...parsed, name: pair[2] },
    ];
  }
  // "Salt, peppar": the comma split already made "peppar" the start of the
  // note, so take it back out as the second row.
  if (SALT_RE.test(parsed.name) && parsed.note) {
    const [first, ...others] = parsed.note.split(", ");
    if (PEPPER_RE.test(first)) {
      const salt = withNote({ name: parsed.name, quantity: parsed.quantity, unit: parsed.unit, rawText: parsed.rawText }, others);
      return [salt, { ...salt, name: first }];
    }
  }
  return [parsed];
}
