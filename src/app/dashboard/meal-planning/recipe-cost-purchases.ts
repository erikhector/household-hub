import { prisma } from "@/lib/prisma";
import type { RecipeCostPurchase } from "./recipe-cost";

// The purchased, priced lines unitPriceFromLastPurchase searches for the one
// that set each item's lastKnownPrice, keyed by inventory item id,
// newest-first. Apart from recipe-cost.ts so that stays Prisma-free.
//
// PERF-43: one row per different quantity, unit and price, not per purchase.
// Completed lists are kept, so the lines grow with every shop, but most
// repeat an earlier one exactly. Leaving the repeats out can't change a
// cost: the search stops at the first line that matches and reads nothing
// but those three fields, so the first match is the same whether its older
// copies are there or not, as long as each group sits where its newest line
// did (_max.createdAt). Not capped by count or date instead: createdAt isn't
// purchase order, so a cap could drop the very line that set the price.
export async function getRecipeCostPurchases(
  householdId: string,
  inventoryItemIds: string[],
): Promise<Map<string, RecipeCostPurchase[]>> {
  const purchasesByItemId = new Map<string, RecipeCostPurchase[]>();
  if (inventoryItemIds.length === 0) return purchasesByItemId;

  const lines = await prisma.shoppingListItem.groupBy({
    by: ["inventoryItemId", "quantity", "unit", "estimatedPrice"],
    where: {
      shoppingList: { householdId },
      inventoryItemId: { in: inventoryItemIds },
      purchased: true,
      estimatedPrice: { not: null },
    },
    orderBy: { _max: { createdAt: "desc" } },
  });
  for (const line of lines) {
    // The where rules both out; the column types don't know that.
    if (line.inventoryItemId === null || line.estimatedPrice === null) continue;
    const list = purchasesByItemId.get(line.inventoryItemId) ?? [];
    list.push({ quantity: line.quantity, unit: line.unit, price: line.estimatedPrice });
    purchasesByItemId.set(line.inventoryItemId, list);
  }
  return purchasesByItemId;
}
