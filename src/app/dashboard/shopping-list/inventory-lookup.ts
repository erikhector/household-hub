// MAINT-3: inventory-matching helpers the item and receipt actions share.
// A plain server module on purpose: they take a household id, so they must
// not live in a "use server" file, where every export is a client-callable
// endpoint (see src/lib/use-server-exports.test.ts).

import { prisma } from "@/lib/prisma";
import { findInventoryMatches } from "@/lib/item-matching";
import { createItemResolver } from "@/lib/item-resolve";
import type { InventoryItem } from "@/generated/prisma/client";

/**
 * Which existing item a name typed into the "+" dialog (or Home's "Add to
 * list") means, through the resolver every entry point shares
 * (src/lib/item-resolve.ts): exact name, learned alias, size/plural fold,
 * then a lone fuzzy hit as a suggestion. One read of the household's items
 * and aliases; never creates. The caller decides what to do with a
 * suggestion (link it and say so) or a tie (leave the row unlinked).
 */
export async function resolveInventoryItem(householdId: string, name: string) {
  const [items, aliases] = await Promise.all([
    prisma.inventoryItem.findMany({ where: { householdId } }),
    prisma.itemAlias.findMany({
      where: { householdId },
      select: { normalizedName: true, inventoryItemId: true },
    }),
  ]);
  return createItemResolver(items, aliases)(name);
}

/**
 * Case-insensitive exact-name lookup only — never creates. Used by the
 * receipt register path to auto-link a scanned line when it obviously
 * already matches something in inventory.
 */
export async function findExactInventoryItem(householdId: string, name: string) {
  return prisma.inventoryItem.findFirst({
    where: { householdId, name: { equals: name, mode: "insensitive" } },
  });
}

// The receipt register path's own fuzzy bar, tuned for OCR'd lines. Every
// typed or imported name goes through the shared resolver instead
// (item-resolve.ts, RESOLVE_FUZZY_MIN_SCORE).
const RECEIPT_FUZZY_MATCH_MIN_SCORE = 0.6;

/**
 * Fuzzy fallback for findExactInventoryItem, used only when there's no exact
 * match: auto-links a receipt line to an existing inventory item when
 * exactly one candidate scores above RECEIPT_FUZZY_MATCH_MIN_SCORE. With
 * two candidates both scoring above it, guessing wrong is worse than leaving
 * the item unlinked, so that case is left alone too.
 *
 * A batch caller (registerReceiptAction) passes the household's items as
 * `preloaded` so N unmatched lines cost one table read, not N.
 */
export async function findFuzzyInventoryItem(householdId: string, name: string, preloaded?: InventoryItem[]) {
  const candidates = preloaded ?? (await prisma.inventoryItem.findMany({ where: { householdId } }));
  const matches = findInventoryMatches(name, candidates, { minScore: RECEIPT_FUZZY_MATCH_MIN_SCORE, limit: 2 });
  return matches.length === 1 ? matches[0] : null;
}
