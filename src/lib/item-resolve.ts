// Which InventoryItem a typed or imported name means: the one resolver every
// entry point uses (the smart add line, the "+" dialog and Home's "Add to
// list", paste/CSV import and list templates, recipe save and recipe file
// import, and the planner bridge and "Mark as cooked" fallbacks for an
// unlinked ingredient). Each of those used to match its own way (exact
// only, exact then fuzzy at 0.6, exact then alias then fuzzy at 0.8, …), so
// whether "eggs" counted against the pantry's "Egg" depended on where it
// was typed. Built from the recipe matcher (MATCH-1/2,
// src/lib/recipes/ingredient-match.ts), which already had every step; that
// matcher now layers its review-only parts (an earlier link, "Don't
// track", staples, the picker ranking) on top of this.
//
// The steps, surest first:
//
//   1. `exact`: the same name after normalizeItemName ("mjölk" = "Mjölk").
//   2. `alias`: the household's learned alias for the name (MATCH-5: "eggs"
//      once linked to Egg anywhere). An untracked alias (Don't track) isn't
//      a link and doesn't stop the steps below; the recipe matcher reads it
//      itself.
//   3. `fold`: the name folded onto an item without changing what it is.
//      First the one item whose name has the same words, give or take
//      size/strength tokens on one side (any word with a digit: "mjölk" →
//      "Mjölk 3%", "Milk 1L" → "Milk"; two different sizes don't fold:
//      "mjölk 1,5%" isn't "Mjölk 3%"); this runs before any similarity score because bigram overlap
//      can't tell a size suffix from a different word: "Mjöl" (flour)
//      scores higher against "mjölk" than "Mjölk 3%" does, and extra
//      *words* never count ("milk" must not become "Milk chocolate"). Then
//      a plural/singular fold on the last word ("eggs" ↔ "Egg", "tomater" ↔
//      "Tomat", foldedForms below).
//   4. `fuzzy`: the one item scoring at least RESOLVE_FUZZY_MIN_SCORE on
//      bigram similarity (typos: "tomatoe" → "Tomatoes").
//
// Steps 1–2 are confident: a caller links on them without asking. A fold
// or a fuzzy hit is only ever a suggestion, because a wrong link is worse
// than no link (stock then moves on the wrong item): the plural fold
// over-generates onto words that merely end that way ("cream" folds onto
// "Creamer", "butt" onto "Butter", "rices" onto "Rice"), and similarity
// alone can't tell "mjöl" (flour) from "Mjölk" (milk), which scores 0.86.
// A caller with UI to show it links the suggestion and says so ("Linked to
// Mjölk · Change"); one without (paste and file import, templates, the
// planner and cook fallbacks, a registered receipt) links only confident
// hits and leaves the rest unlinked. A size fold (`isSizeFold`, "mjölk" →
// "Mjölk 3%") is the one exception, in the smart add line and a registered
// receipt's unreviewed lines only: they linked those silently before this
// resolver existed, so they still do.
//
// Exact twins ("Milk" and "milk.") are not a tie: they're the same name,
// so whichever is picked is right, and treating them as no match made the
// smart add line create a third "milk" every time (and the next time a
// fourth), and left pasted rows unlinked that used to link. The pick is
// deterministic, the oldest item (the smallest id: a cuid starts with its
// creation time), so a household with twins always gets the same one and
// the duplicate finder (MATCH-7) can merge them.
//
// Two equally plausible items at any later step (two size variants, two
// fold hits, two fuzzy hits) is a tie: the resolution names the first and
// lists the others in `alternatives`, and is neither confident nor a
// suggestion. Callers treat it as no match, bar the recipe review, which
// shows the choice.
//
// Pure and dependency-free apart from the other pure matchers, so it runs
// in client dialogs and tests alike. Callers load the household's items
// and aliases once and resolve every row against one createItemResolver,
// never a query per row.

import { createAliasLookup, type ItemAliasLike } from "@/lib/item-alias";
import { itemNameSimilarity, normalizeItemName, type InventoryMatchCandidate } from "@/lib/item-matching";

type ResolveConfidence = "exact" | "alias" | "fold" | "fuzzy";

export type ItemResolution<T> = {
  item: T;
  confidence: ResolveConfidence;
  /** Name similarity in [0, 1]; 1 for an exact name or an alias. */
  score: number;
  /** Items exactly as plausible as `item` at the same step, so the pick is
   * a coin toss. Empty for a clean hit. */
  alternatives: T[];
  /** Which fold a `fold` hit was: the same words give or take size tokens,
   * or a plural/singular fold of the last word. */
  fold?: "size" | "plural";
};

// The one fuzzy bar for every entry point. The smart add line used it
// already (it was AUTO-2's household-memory bar, auto-category.ts); the
// import and "+" paths linked at 0.6, loose enough to link "Rice" to
// "Ricotta". Ordinary near-misses ("Tomatoes" vs "tomatoe") score above
// it, and plurals are caught by the fold step before this runs.
export const RESOLVE_FUZZY_MIN_SCORE = 0.8;

// English -s/-es and Swedish -ar/-or/-er/-na on the last word (the head
// noun), as in the substitutions table, compared on both sides: "eggs" and
// "egg" fold together, and so do "tomater" and "tomat". A stem has to keep
// at least three letters. A fold also over-generates onto words that
// merely end that way ("creamer" folds to "cream"), which is why the
// recipe review still shows a fold as a suggestion rather than
// pre-accepting it. The item catalog's duplicate finder (MATCH-7) folds
// item names the same way.
const PLURAL_ENDINGS = ["es", "s", "ar", "or", "er", "na"];
const MIN_STEM_LENGTH = 3;

export function foldedForms(normalized: string): Set<string> {
  const forms = new Set([normalized]);
  const lastSpace = normalized.lastIndexOf(" ");
  const head = normalized.slice(0, lastSpace + 1);
  const last = normalized.slice(lastSpace + 1);
  for (const ending of PLURAL_ENDINGS) {
    if (last.endsWith(ending) && last.length - ending.length >= MIN_STEM_LENGTH) {
      forms.add(head + last.slice(0, -ending.length));
    }
  }
  return forms;
}

function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const value of a) if (b.has(value)) return true;
  return false;
}

// A name's words split into size/strength tokens (any word with a digit:
// "1l", "3", "500g") and the rest.
function sizeSplit(words: readonly string[]): { words: Set<string>; sizes: string[] } {
  return { words: new Set(words.filter((word) => !/\d/.test(word))), sizes: words.filter((word) => /\d/.test(word)) };
}

function sameWords(a: Set<string>, b: Set<string>): boolean {
  return a.size > 0 && a.size === b.size && [...a].every((word) => b.has(word));
}

// Decision 1 in the recipe matching design (§7): only water and ice default
// to "Don't track" in a recipe. Compared on the normalized name, so
// "Vatten" and "water." count; "kallt vatten" doesn't. The resolver itself
// never links or skips on this; the recipe review reads it.
const UNTRACKED_STAPLES = new Set(["water", "vatten", "ice", "is"]);

export function isUntrackedStaple(name: string): boolean {
  return UNTRACKED_STAPLES.has(normalizeItemName(name));
}

/** A confident hit (an exact name or a learned alias): link it without
 * asking. */
export function isConfidentResolution(resolution: ItemResolution<unknown> | null): boolean {
  return (
    !!resolution &&
    (resolution.confidence === "exact" || resolution.confidence === "alias") &&
    resolution.alternatives.length === 0
  );
}

/** A single size fold ("Whole milk 1l" → "Whole milk", "mjölk" → "Mjölk
 * 3%"): the same words, give or take a size. It doesn't over-generate the
 * way a plural fold does, so the two callers that linked it silently
 * before this resolver existed (the smart add line, a registered receipt's
 * unreviewed lines) still do; everywhere else it's a suggestion. */
export function isSizeFold(resolution: ItemResolution<unknown> | null): boolean {
  return !!resolution && resolution.fold === "size" && resolution.alternatives.length === 0;
}

/** A single fold or fuzzy hit: link it only where the UI then says so, with
 * a way to change it. */
export function isSuggestedResolution(resolution: ItemResolution<unknown> | null): boolean {
  return (
    !!resolution &&
    (resolution.confidence === "fold" || resolution.confidence === "fuzzy") &&
    resolution.alternatives.length === 0
  );
}

/**
 * Builds a name → resolution function over one household's items and
 * learned aliases. Normalizes every item once, so a batch of rows costs one
 * pass per row and no queries.
 */
export function createItemResolver<T extends InventoryMatchCandidate>(
  items: readonly T[],
  aliases: readonly ItemAliasLike[] = [],
): (name: string) => ItemResolution<T> | null {
  const indexed = items.map((item) => {
    const normalized = normalizeItemName(item.name);
    return { item, normalized, words: normalized.split(" "), forms: foldedForms(normalized) };
  });
  const byId = new Map(items.map((item) => [item.id, item]));
  const aliasItemId = createAliasLookup(aliases);

  const hit = (
    found: T[],
    confidence: ResolveConfidence,
    score: (item: T) => number,
  ): ItemResolution<T> => ({ item: found[0], confidence, score: score(found[0]), alternatives: found.slice(1) });

  return (name) => {
    const normalized = normalizeItemName(name);
    if (!normalized) return null;
    const similarity = (item: T) => itemNameSimilarity(name, item.name);

    const exact = indexed.filter((entry) => entry.normalized === normalized).map((entry) => entry.item);
    if (exact.length > 0) {
      const oldest = exact.reduce((a, b) => (b.id < a.id ? b : a));
      return { item: oldest, confidence: "exact", score: 1, alternatives: [] };
    }

    const aliased = byId.get(aliasItemId(name) ?? "");
    if (aliased) return hit([aliased], "alias", () => 1);

    const typed = sizeSplit(normalized.split(" "));
    const bySize = indexed
      .filter(({ words }) => {
        const other = sizeSplit(words);
        return (
          sameWords(typed.words, other.words) && (typed.sizes.length === 0 || other.sizes.length === 0)
        );
      })
      .map((entry) => entry.item);
    if (bySize.length > 0) return { ...hit(bySize, "fold", similarity), fold: "size" };

    const typedForms = foldedForms(normalized);
    const byFold = indexed.filter((entry) => intersects(typedForms, entry.forms)).map((entry) => entry.item);
    if (byFold.length > 0) return { ...hit(byFold, "fold", similarity), fold: "plural" };

    const fuzzy = items
      .map((item) => ({ item, score: similarity(item) }))
      .filter((entry) => entry.score >= RESOLVE_FUZZY_MIN_SCORE)
      .sort((a, b) => b.score - a.score);
    return fuzzy.length > 0 ? hit(fuzzy.map((entry) => entry.item), "fuzzy", similarity) : null;
  };
}
