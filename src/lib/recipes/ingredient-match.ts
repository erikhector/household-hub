// Pure recipe-ingredient → inventory-item matching (MATCH-1, design
// docs/archive/RECIPE_INGREDIENT_MATCHING.md §3.2). Saving a recipe used to
// find-or-create an InventoryItem for every ingredient name that didn't
// match exactly, so "3 eggs" quietly became a zero-stock "eggs" next to the
// household's "Egg". This decides, per row, how sure we are about which
// item the ingredient means, so RecipeFormDialog's "Match ingredients"
// step only asks about the rows it isn't sure of, and skips itself
// entirely when every row is confident.
//
// Nothing here writes anything. The save action gets an explicit decision
// per row (use existing / create new / don't track) and never creates an
// item without one (resolveIngredientDecisions in
// meal-planning/recipe-actions.ts). MATCH-2 adds the household's learned
// aliases (ItemAlias) and a tiny built-in list of names that default to
// "Don't track". Which item a name means is decided by the resolver every
// entry point shares (src/lib/item-resolve.ts); this layers the review's
// own parts on top: an earlier link, Don't track, staples and the picker.
//
// Dependency-free (bar the other pure helpers), so the preview action and
// the tests run it the same way.

import {
  findInventoryMatches,
  MATCH_PRESELECT_MIN_SCORE,
  normalizeItemName,
  type InventoryMatchCandidate,
} from "@/lib/item-matching";
import {
  createItemResolver,
  isConfidentResolution,
  isUntrackedStaple,
  type ItemResolution,
} from "@/lib/item-resolve";
import { canonicalUnit, classifyUnits, unitKind, type ItemUnitConversionLike, type UnitClass } from "@/lib/units";

export type IngredientMatchInput = {
  name: string;
  unit: string;
  /** The item this row was already linked to when an existing recipe was
   * opened for editing, carried through only while its name is unchanged. */
  linkedItemId?: string | null;
  /** The row was saved as "Don't track" and its name is unchanged (MATCH-2),
   * carried through the same way as `linkedItemId`. */
  untracked?: boolean;
};

/** A learned alias (ItemAlias, MATCH-2): `normalizedName` means that item,
 * or, with a null `inventoryItemId`, "never tracked". */
export type IngredientAlias = { normalizedName: string; inventoryItemId: string | null };

/** An inventory item to match against, with its saved unit conversions
 * (MATCH-3), so a row whose unit one of them covers is `known`, not
 * `unknown`. */
export type IngredientMatchItem = InventoryMatchCandidate & {
  unit: string;
  conversions?: readonly ItemUnitConversionLike[];
};

/**
 * - `confident`: linked before, an exact (normalized) name or a learned
 *   alias. Pre-accepted, but still one tap away in the review.
 * - `suggested`: a best guess (a plural/singular or size fold, any fuzzy
 *   score ≥ MATCH_PRESELECT_MIN_SCORE, or two items with the same name) is
 *   pre-selected, but the row is open. A fuzzy match is never confident,
 *   however high it scores (src/lib/item-resolve.ts).
 * - `none`: nothing close enough; the row defaults to "Create new".
 */
export type IngredientMatchStatus = "confident" | "suggested" | "none";

type IngredientMatchSource = "linked" | "exact" | "alias" | "staple" | "plural" | "fuzzy";

export type IngredientMatch = {
  rowIndex: number;
  status: IngredientMatchStatus;
  itemId: string | null;
  /** Defaults to "Don't track" (MATCH-2): saved that way before, an
   * untracked alias, or a built-in staple. `itemId` is null when set. */
  untracked: boolean;
  source: IngredientMatchSource | null;
  /** Best-first ids to list at the top of the row's picker. */
  candidateIds: string[];
  /** How the recipe unit relates to the matched item's unit (§3.3); null
   * when there's no match. */
  unitClass: UnitClass | null;
};

/**
 * The ingredient name without a trailing parenthesized part: "gul lök
 * (finhackad)" → "gul lök". An imported row's prep text goes to its own
 * `note` (MATCH-2), but a row typed by hand can still carry it in that
 * form, so matching, aliases and the default name for "Create new" all
 * ignore it.
 */
export function ingredientBaseName(name: string): string {
  const stripped = name.replace(/\s*\([^()]*\)\s*$/, "").trim();
  return stripped || name.trim();
}

// The plural fold lives with the shared resolver now; re-exported for the
// item catalog's duplicate finder (MATCH-7), which folds item names the
// same way.
export { foldedForms } from "@/lib/item-resolve";

// How many best-first candidates a row's picker lists above the rest.
const CANDIDATE_LIMIT = 5;

function matchOne(
  row: IngredientMatchInput,
  rowIndex: number,
  items: IngredientMatchItem[],
  itemsById: Map<string, IngredientMatchItem>,
  resolve: (name: string) => ItemResolution<IngredientMatchItem> | null,
  aliases: Map<string, string | null>,
): IngredientMatch {
  const result = (
    status: IngredientMatchStatus,
    item: IngredientMatchItem | null,
    source: IngredientMatchSource | null,
    candidateIds: string[],
    untracked = false,
  ): IngredientMatch => ({
    rowIndex,
    status,
    itemId: item?.id ?? null,
    untracked,
    source,
    candidateIds,
    unitClass: item ? classifyUnits(row.unit, item.unit, item.conversions) : null,
  });

  const linked = row.linkedItemId ? itemsById.get(row.linkedItemId) : undefined;
  if (linked) return result("confident", linked, "linked", [linked.id]);
  if (row.untracked) return result("confident", null, "linked", [], true);

  const baseName = ingredientBaseName(row.name);
  const normalized = normalizeItemName(baseName);
  // The picker's ranking reaches lower than anything the resolver links
  // on: a loose guess (Rice → Ricotta) is still worth listing first.
  const fuzzy = findInventoryMatches(baseName, items, {
    limit: CANDIDATE_LIMIT,
    minScore: MATCH_PRESELECT_MIN_SCORE,
  });
  const fuzzyIds = fuzzy.map((match) => match.id);
  // The resolver's hits go first in the picker, then the fuzzy ranking.
  const withFirst = (ids: string[]) => [...new Set([...ids, ...fuzzyIds])].slice(0, CANDIDATE_LIMIT);

  // The shared resolver (src/lib/item-resolve.ts) decides which item the
  // name means; the rest of this maps its answer onto the review's
  // statuses.
  const resolved = resolve(baseName);
  const hitIds = resolved ? [resolved.item.id, ...resolved.alternatives.map((item) => item.id)] : [];

  // Two items with the same name ("Mjölk" and "mjölk."): which one is a
  // genuine choice, so pre-select the first and leave it open.
  if (resolved?.confidence === "exact") {
    const status = isConfidentResolution(resolved) ? "confident" : "suggested";
    return result(status, resolved.item, "exact", withFirst(hitIds));
  }

  // A learned alias is the household's own earlier answer, so it's as good
  // as an exact name, and an untracked one defaults the row to Don't track.
  // The resolver skips untracked aliases (they link nothing elsewhere), so
  // that one is read here. An alias whose item has since gone is ignored
  // (the cascade normally removes it first).
  if (aliases.get(normalized) === null) return result("confident", null, "alias", fuzzyIds, true);
  if (resolved?.confidence === "alias") return result("confident", resolved.item, "alias", withFirst(hitIds));

  // A staple is only a default: the row stays open, so the first recipe
  // with water in it asks once, and that answer is learned as an alias.
  if (isUntrackedStaple(normalized)) return result("suggested", null, "staple", fuzzyIds, true);

  // A fold links on its own where nothing is shown (the planner bridge,
  // file import), but here the review is on screen anyway, and a fold can
  // only look like a plural (cream → creamer), so it's a pre-selected
  // guess (UX-90).
  if (resolved?.confidence === "fold") return result("suggested", resolved.item, "plural", withFirst(hitIds));

  // A fuzzy hit is never confident. Below the resolver's bar the picker's
  // best guess is still pre-selected, as a suggestion.
  if (resolved) return result("suggested", resolved.item, "fuzzy", withFirst(hitIds));
  const [best] = fuzzy;
  if (!best) return result("none", null, null, []);
  return result("suggested", itemsById.get(best.id)!, "fuzzy", fuzzyIds);
}

/** Matches every recipe row against the household's inventory and learned
 * aliases, in order. */
export function matchIngredientRows(
  rows: IngredientMatchInput[],
  items: IngredientMatchItem[],
  aliases: IngredientAlias[] = [],
): IngredientMatch[] {
  const aliasMap = new Map(aliases.map((alias) => [alias.normalizedName, alias.inventoryItemId]));
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const resolve = createItemResolver(items, aliases);
  return rows.map((row, index) => matchOne(row, index, items, itemsById, resolve, aliasMap));
}

/**
 * Whether a row has to be shown in the review step. A confident name match
 * isn't enough on its own: the unit must also reconcile (the same unit, the
 * generic table, or one of the item's saved conversions), or cooking will
 * hit a unit mismatch every time. The exception is a row that was already
 * linked when the recipe was opened for editing — the user matched it
 * before and chose then how to handle its unit ("Decide when cooking" is a
 * valid answer), so asking again on every edit would only nag.
 */
export function ingredientNeedsReview(match: IngredientMatch): boolean {
  if (match.status !== "confident") return true;
  return match.unitClass === "unknown" && match.source !== "linked";
}

/**
 * What the "Match ingredients" step starts a row on (UX-90). A suggestion
 * is a guess, and one tap on "Create recipe" must never save a guess as a
 * link: a loose fuzzy hit (Rice → Ricotta, Cream → Breadcrumbs) or a
 * plural fold that only looks like one (cream → creamer) would otherwise
 * feed the missing list and "Mark as cooked" with the wrong item. So only
 * a confident match, or a name that exactly equals more than one item
 * (which of the twins is the open question), starts on "Use existing"; a
 * weaker suggestion starts on "Create new" and needs a tap to accept.
 * `selectedId` still carries the suggestion, so that tap lands on the
 * item the matcher guessed instead of an empty picker.
 */
export function defaultReviewChoice(match: IngredientMatch): {
  mode: "existing" | "new" | "untracked";
  selectedId: string;
} {
  const selectedId = match.itemId ?? "";
  if (match.untracked) return { mode: "untracked", selectedId };
  if (!match.itemId) return { mode: "new", selectedId };
  const trusted = match.status === "confident" || match.source === "exact";
  return { mode: trusted ? "existing" : "new", selectedId };
}

/**
 * The unit a new inventory item starts with when it's created from a
 * recipe row (design §3.3). Pantries count things differently from how
 * recipes measure them: a count unit stays as it is (canonicalized), any
 * other volume becomes litres and any weight grams, and spoon measures
 * become pieces, because you buy a jar of spice, not 3 tsp of it. An
 * unrecognized unit also falls back to pieces. Always editable.
 */
export function defaultNewItemUnit(recipeUnit: string): string {
  switch (unitKind(recipeUnit)) {
    case "count":
      return canonicalUnit(recipeUnit);
    case "volume":
      return "l";
    case "weight":
      return "g";
    default:
      return "pcs";
  }
}
