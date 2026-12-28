import { prisma } from "@/lib/prisma";
import { addMonths, getMonthEnd, getMonthStart, toMonthKey } from "@/lib/budget-date-utils";
import {
  computeBasketStoreComparison,
  computeCheapestStoreComparisons,
} from "@/lib/cheapest-store-calc";
import { computeExpiredWaste } from "@/lib/inventory/expired-waste";
import { computeStockValue } from "@/lib/inventory/stock-value";
import { computeItemPriceTrends, unitPricesByItem } from "@/lib/unit-price-calc";

// GAP-107: the reads and figures behind Insights' price and pantry cards,
// moved out of dashboard/budget/page.tsx (CostAnalyzerSection) so the page and
// the assistant's get_price_insights tool can't give different answers.

// Cap the monthly spending chart to the most recent N months so it stays
// readable once a household has years of price history.
const MAX_SPENDING_MONTHS = 12;
// PERF-12: how far back the cost analyzer reads PriceHistory — the current
// month plus the 11 before it, which is exactly the spending chart's span.
const PRICE_HISTORY_WINDOW_MONTHS = MAX_SPENDING_MONTHS;

/**
 * `householdId` comes from requireHousehold(), or is the household the page's
 * read-only view (`?household=`) resolved, which isn't the active one: that's
 * why this takes it rather than asking the session. Never from the client.
 */
export async function loadPriceInsights(householdId: string, now: Date) {
  // `store` (GAP-6) is optional and mostly null on older rows — it's only
  // ever set when the household typed one in on a receipt scan/register
  // (see applyReceiptScanAction/registerReceiptAction).
  //
  // GAP-17: alongside it, items whose expiry date fell in this or last
  // month and has already passed — the only rows computeExpiredWaste can
  // ever count. Same household scope, read together with the prices since
  // it's one small read on InventoryItem.
  //
  // GAP-33: and every item currently in stock, for the "on hand now" value
  // shown next to it — two columns per row, same scope again.
  //
  // GAP-34: and the inventory ids of every unchecked row on the household's
  // ACTIVE lists — the "basket" the whole-list store comparison prices.
  // Only the ids: the prices come from priceHistoryRows, already fetched.
  const thisMonthStart = getMonthStart(now);
  const lastMonthStart = addMonths(thisMonthStart, -1);
  const priceHistoryWindowStart = addMonths(thisMonthStart, -(PRICE_HISTORY_WINDOW_MONTHS - 1));
  const [priceHistoryRows, expiredCandidates, inStockItems, pendingListItems] = await Promise.all([
    // PERF-12: only the trailing PRICE_HISTORY_WINDOW_MONTHS, not every
    // purchase since the household started. Every figure below is "recent"
    // by definition (the spending bars show 12 months, a trend is first →
    // latest price, a store comparison the last price per store), so older
    // rows only made this query, and the JS passes over it, grow forever.
    prisma.priceHistory.findMany({
      where: { inventoryItem: { householdId }, date: { gte: priceHistoryWindowStart } },
      include: { inventoryItem: { select: { id: true, name: true } } },
      // The id settles which of two lines on one receipt is the newer, so
      // the unit and amount taken from it don't change between renders.
      orderBy: [{ date: "asc" }, { id: "asc" }],
    }),
    prisma.inventoryItem.findMany({
      where: { householdId, expiresAt: { gte: lastMonthStart, lt: now } },
      select: {
        id: true,
        name: true,
        quantity: true,
        expiresAt: true,
        expiresAtEstimated: true,
        lastKnownPrice: true,
        updatedAt: true,
      },
    }),
    prisma.inventoryItem.findMany({
      where: { householdId, quantity: { gt: 0 } },
      select: { quantity: true, lastKnownPrice: true },
    }),
    prisma.shoppingListItem.findMany({
      where: {
        purchased: false,
        inventoryItemId: { not: null },
        shoppingList: { householdId, status: "ACTIVE" },
      },
      select: { inventoryItemId: true },
    }),
  ]);
  // This month is the recap itself, last month one line of context — no
  // further back, since the snapshot it's derived from decays (a restock
  // re-estimates the date; see expired-waste.ts's doc comment).
  const expiredThisMonth = computeExpiredWaste(expiredCandidates, thisMonthStart, getMonthEnd(now), now);
  const expiredLastMonth = computeExpiredWaste(expiredCandidates, lastMonthStart, thisMonthStart, now);
  const stockValue = computeStockValue(inStockItems);

  // What was spent, so this one sums the line prices as they are; every
  // figure after it compares prices and goes per unit (GAP-106).
  const monthlyTotals = new Map<string, number>();
  for (const row of priceHistoryRows) {
    const key = toMonthKey(row.date);
    monthlyTotals.set(key, (monthlyTotals.get(key) ?? 0) + row.price);
  }
  const monthlySpending = [...monthlyTotals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-MAX_SPENDING_MONTHS)
    .map(([month, total]) => ({ month, total }));

  const unitPrices = unitPricesByItem(
    priceHistoryRows.map((row) => ({
      inventoryItemId: row.inventoryItemId,
      itemName: row.inventoryItem.name,
      price: row.price,
      quantity: row.quantity,
      unit: row.unit,
      store: row.store,
      date: row.date,
    })),
  );
  const itemTrends = computeItemPriceTrends(unitPrices);
  // GAP-6: which store was cheapest "last time" for an item bought at ≥2
  // distinct stores — independent of the trend's own minimum above, since
  // two rows at two different stores is already a meaningful comparison
  // even if it isn't (yet) enough purchase history for a trend line. See
  // computeCheapestStoreComparisons's doc comment for the "last recorded
  // price per store, not lowest ever" rule this follows.
  const storeComparisons = computeCheapestStoreComparisons(unitPrices);
  // GAP-34: the same prices, summed per store over what's on the list right
  // now. null (→ empty state) under MIN_BASKET_ITEMS qualifying items.
  const basketComparison = computeBasketStoreComparison(
    unitPrices,
    pendingListItems.flatMap((item) => (item.inventoryItemId ? [item.inventoryItemId] : [])),
  );

  return {
    monthlySpending,
    // Every item's comparable purchases, which the trends and store figures
    // below are worked out from.
    unitPrices,
    itemTrends,
    storeComparisons,
    basketComparison,
    expiredThisMonth,
    expiredLastMonth,
    stockValue,
  };
}
