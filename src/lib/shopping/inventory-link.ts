import type { ItemAliasLike } from "@/lib/item-alias";
import type { InventoryMatchCandidate } from "@/lib/item-matching";
import { createItemResolver, isConfidentResolution } from "@/lib/item-resolve";

/**
 * Builds a name → InventoryItem linker over one household-wide inventory
 * fetch, for flows that link many rows at once with nobody watching each
 * row (a pasted list, a template expanding into a new list, the recipe →
 * list bridge) and so shouldn't run a query per row.
 *
 * It links only what the shared resolver (src/lib/item-resolve.ts) is
 * confident about: the exact name or the household's learned alias
 * (MATCH-5: "eggs" linked to Egg once in a recipe links the next pasted
 * "eggs" too). A size/plural fold (which would also link "cream" to
 * Creamer), a fuzzy-only hit, a tie between two items, or nothing at all
 * leaves the row unlinked
 * ("needs mapping"): with no UI to say "linked to Mjölk", a guess here
 * would move stock on the wrong item without anyone seeing it. Never
 * creates.
 */
export function createInventoryLinker<T extends InventoryMatchCandidate>(
  inventoryItems: T[],
  aliases: readonly ItemAliasLike[] = [],
) {
  const resolve = createItemResolver(inventoryItems, aliases);
  return (name: string): T | null => {
    const resolution = resolve(name);
    return resolution && isConfidentResolution(resolution) ? resolution.item : null;
  };
}
