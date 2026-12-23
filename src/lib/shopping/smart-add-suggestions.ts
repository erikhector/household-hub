// Pure half of the shopping list's smart add line (AUTO-1, see
// src/components/shopping/smart-add-bar.tsx): which inventory items to
// suggest as the user types, in what order, and how the typed text becomes
// the rows smartAddShoppingListItemsAction commits. Dependency-free apart
// from the shared parser, normalizer and item resolver, so it runs in the client bar and is
// unit-tested without a DOM — and so voice input (AUTO-12) feeds
// its transcript through exactly the same parse → rows path.

import { parsePastedList, stripListMarker, topLevelCommaIndexes, type ParsedItem } from "@/lib/inventory/parse-pasted-list";
import type { ItemAliasLike } from "@/lib/item-alias";
import { normalizeItemName, type InventoryMatchCandidate } from "@/lib/item-matching";
import { createItemResolver, isConfidentResolution, isSizeFold, isSuggestedResolution } from "@/lib/item-resolve";
import type { StockStatus } from "@/lib/stock-status";

export type SmartAddCandidate = {
  id: string;
  name: string;
  unit: string;
  stockStatus: StockStatus;
  /** When this item was last bought off any of the household's lists (ms
   * since epoch), or null if it never has been. */
  lastPurchasedAt: number | null;
  /** The quantity and unit of that newest purchased row (GAP-83), so
   * picking the suggestion can add what the household usually buys ("12
   * pcs" of eggs) instead of 1. Null when it was never bought. */
  lastQuantity: number | null;
  lastUnit: string | null;
};

// The three tiers from the AUTO-1 brief, in the order they're shown: what
// the household is actually short of first (the likeliest reason to be
// typing it), then its regular buys, then the rest of the pantry.
function tier(candidate: SmartAddCandidate): number {
  if (candidate.stockStatus !== "in") return 0;
  if (candidate.lastPurchasedAt !== null) return 1;
  return 2;
}

// -1 = the name *is* the query, 0 = the whole name starts with it, 1 = some
// later word does,
// 2 = it's somewhere mid-word ("mjölk" inside "havremjölk" — Swedish
// compounds put the head noun last, so this is worth keeping), null = no
// match at all.
function matchQuality(normalizedName: string, query: string): number | null {
  if (normalizedName === query) return -1;
  if (normalizedName.startsWith(query)) return 0;
  if (normalizedName.includes(` ${query}`)) return 1;
  if (normalizedName.includes(query)) return 2;
  return null;
}

/**
 * Ranks the candidates whose name contains `query` (case-, accent-form- and
 * punctuation-insensitive, via normalizeItemName). An item whose name is
 * exactly the query always comes first — it's what's being typed, whatever
 * its stock. The rest go low/out-of-stock items first, then previously
 * bought items, then everything else. Within a tier a
 * name that starts with the query beats one that only contains it (typing
 * "mjöl" is likelier to mean Mjöl than Havremjölk, however recently the oat
 * milk was bought), then the more recently bought wins, then the name.
 * Candidates in `excludeIds` (already pending on this list) are dropped —
 * suggesting them would only lead to the "already on the list" hint. An
 * empty query suggests nothing: the dropdown only opens once the user has
 * started typing.
 */
export function rankSmartAddSuggestions(
  query: string,
  candidates: SmartAddCandidate[],
  { limit = 6, excludeIds }: { limit?: number; excludeIds?: ReadonlySet<string> } = {},
): SmartAddCandidate[] {
  const normalizedQuery = normalizeItemName(query);
  if (!normalizedQuery) return [];

  return candidates
    .filter((candidate) => !excludeIds?.has(candidate.id))
    .map((candidate) => ({ candidate, quality: matchQuality(normalizeItemName(candidate.name), normalizedQuery) }))
    .filter((entry): entry is { candidate: SmartAddCandidate; quality: number } => entry.quality !== null)
    .sort(
      (a, b) =>
        Number(b.quality === -1) - Number(a.quality === -1) ||
        tier(a.candidate) - tier(b.candidate) ||
        a.quality - b.quality ||
        (b.candidate.lastPurchasedAt ?? 0) - (a.candidate.lastPurchasedAt ?? 0) ||
        a.candidate.name.localeCompare(b.candidate.name),
    )
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

/**
 * One row for smartAddShoppingListItemsAction. `unit` is left out when the
 * user didn't type one, so the server can use the linked item's usual unit
 * ("mjölk" → litres, if that's how the pantry counts milk) instead of
 * parsePastedList's "pcs" default. `inventoryItemId` is set only when the
 * row came from picking a suggestion.
 */
export type SmartAddRow = { name: string; quantity: number; unit?: string; inventoryItemId?: string };

// parsePastedList falls back to "pcs" when no unit word was found, so "pcs"
// here means "no unit typed" (an explicit "2 pcs milk" is indistinguishable,
// and treating it as the item's usual unit is harmless).
function toRow(item: ParsedItem): SmartAddRow {
  return item.unit === "pcs"
    ? { name: item.name, quantity: item.quantity }
    : { name: item.name, quantity: item.quantity, unit: item.unit };
}

/** "2 l mjölk, bröd, 6 ägg" → three rows, through the shared parser. */
export function parseSmartAddInput(input: string): SmartAddRow[] {
  return parsePastedList(input).map(toRow);
}

/**
 * Splits the input at its last comma/newline: everything before it is
 * already-finished items, and the segment being typed is what the dropdown
 * should autocomplete. The segment is parsed too, so "2 l mj" suggests for
 * "mj" and picking a suggestion keeps the "2 l".
 */
export function splitSmartAddInput(input: string): { head: string; current: ParsedItem | null } {
  const { head, segment } = cutAtCurrentSegment(input);
  return { head, current: parsePastedList(segment)[0] ?? null };
}

function cutAtCurrentSegment(input: string): { head: string; segment: string } {
  const lastNewline = input.lastIndexOf("\n");
  const lastComma = topLevelCommaIndexes(input.slice(lastNewline + 1)).pop();
  const cut = lastComma === undefined ? lastNewline : lastNewline + 1 + lastComma;
  return { head: cut === -1 ? "" : input.slice(0, cut), segment: input.slice(cut + 1) };
}

/**
 * The amount picking `suggestion` while typing `input` adds, most specific
 * first:
 *
 *   1. whatever count/unit was typed in front of it ("2 dl mj"), an
 *      explicit "1" included: the user said how many;
 *   2. else the amount last bought (GAP-83: a household that always buys
 *      12 eggs shouldn't retype "12" every trip), but only while that row's
 *      unit is still the item's usual unit. "3 l" of something now counted
 *      in pcs would be the wrong amount, not just a different one;
 *   3. else 1 of its usual unit.
 *
 * The bar shows this on each suggestion before it's picked, so nothing is
 * added silently, and the added row stays editable.
 */
export function smartAddSuggestionAmount(
  input: string,
  suggestion: SmartAddCandidate,
): { quantity: number; unit: string } {
  const { segment } = cutAtCurrentSegment(input);
  const current = parsePastedList(segment)[0];
  // parseLine's no-count fallback keeps the whole (marker-stripped) line as
  // the name, so a name that differs from it means a count was parsed off.
  if (current && current.name !== stripListMarker(segment)) {
    const typed = toRow(current);
    return { quantity: typed.quantity, unit: typed.unit ?? suggestion.unit };
  }
  if (suggestion.lastQuantity !== null && suggestion.lastUnit === suggestion.unit) {
    return { quantity: suggestion.lastQuantity, unit: suggestion.unit };
  }
  return { quantity: 1, unit: suggestion.unit };
}

/**
 * The rows for picking `suggestion` while typing `input`: every finished
 * item before the current segment, plus the suggestion itself linked by id,
 * in the amount smartAddSuggestionAmount shows on it.
 */
export function rowsForSuggestion(input: string, suggestion: SmartAddCandidate): SmartAddRow[] {
  const { head } = cutAtCurrentSegment(input);
  return [
    ...parseSmartAddInput(head),
    { name: suggestion.name, ...smartAddSuggestionAmount(input, suggestion), inventoryItemId: suggestion.id },
  ];
}

/**
 * Builds the smart add line's name → item matcher over the household's
 * items and learned aliases, through the resolver every entry point shares
 * (src/lib/item-resolve.ts): an exact name, a learned alias or a size fold
 * ("mjölk" → "Mjölk 3%") link silently; a plural fold ("eggs" → "Egg", but
 * also "cream" → "Creamer") or a lone fuzzy hit links as a guess.
 *
 * The smart add line never leaves a row unlinked, so it differs from the
 * other callers only in what a miss does: null creates a new item, and so
 * does a tie between two plausible items, since guessing between them is
 * worse than a duplicate the catalog's duplicate finder can merge. A guess
 * is linked but marked `guessed`, so the bar's toast says "Linked mjöl
 * to Mjölk, a best guess" with a Change button rather than linking
 * silently: similarity alone can't tell flour from milk.
 */
export function createSmartAddMatcher<T extends InventoryMatchCandidate>(
  candidates: readonly T[],
  aliases: readonly ItemAliasLike[] = [],
): (name: string) => { item: T; guessed: boolean } | null {
  const resolve = createItemResolver(candidates, aliases);
  return (name) => {
    const resolution = resolve(name);
    if (!resolution) return null;
    // A size fold ("mjölk" → "Mjölk 3%") links silently, as the smart add
    // line always did; a plural fold or a fuzzy hit is a guess.
    if (isConfidentResolution(resolution)) return { item: resolution.item, guessed: false };
    if (isSizeFold(resolution)) return { item: resolution.item, guessed: false };
    if (isSuggestedResolution(resolution)) return { item: resolution.item, guessed: true };
    return null;
  };
}
