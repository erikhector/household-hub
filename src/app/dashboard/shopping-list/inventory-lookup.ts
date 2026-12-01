// MAINT-3: inventory-matching helpers the item and receipt actions share.
// A plain server module on purpose: they take a household id, so they must
// not live in a "use server" file, where every export is a client-callable
// endpoint (see src/lib/use-server-exports.test.ts).

import { prisma } from "@/lib/prisma";
import { createItemResolver } from "@/lib/item-resolve";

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
 * "+" dialog's "add as new item" path so a name that already exists links
 * to it instead of creating a duplicate. (Register receipt does the same
 * match in memory from one read per receipt, PERF-38.)
 */
export async function findExactInventoryItem(householdId: string, name: string) {
  return prisma.inventoryItem.findFirst({
    where: { householdId, name: { equals: name, mode: "insensitive" } },
  });
}
