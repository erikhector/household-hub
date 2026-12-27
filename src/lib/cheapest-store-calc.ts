// Pure aggregation logic for Cost analyzer's "cheapest store" insight
// (GAP-6) — see REQUIREMENTS.md's "Cost analyzer" subsection under
// Budgeting. Kept dependency-free (no Prisma import) so it's unit-testable
// with plain fixtures; src/lib/budget/load-price-insights.ts feeds it the
// same `priceHistoryRows` query it already runs for the rest of the analyzer,
// as unit prices (GAP-106, unit-price-calc.ts):
// two packs for 30 at one store is a better price than one for 20 at another.
//
// `PriceHistory.store` has existed in the schema since AUTO-9's groundwork,
// but nothing ever wrote it until GAP-6 threaded an optional store name
// through receipt scan/register (src/app/dashboard/shopping-list/receipt-actions.ts). So most rows still have a
// null `store` — this only ever surfaces an item once *it* has at least two
// rows with a *distinct, non-null* store, the same "enough data to mean
// something" bar MIN_PRICE_POINTS_FOR_TREND sets for the trend cards above.
// Rows that can't be put on a per-unit footing don't count towards it.

import type { ItemUnitPrices } from "@/lib/unit-price-calc";

export type StoreComparison = {
  id: string;
  name: string;
  cheapestStore: string;
  // For one `unit`, not for whatever amount was bought there.
  cheapestPrice: number;
  unit: string;
  // How many distinct stores this item has been priced at — shown as "vs N
  // other store(s)" so the household knows there's more behind the headline
  // number, without listing every store's price (see cost-analyzer.tsx's
  // doc comment for why this stays a one-line-per-item list rather than a
  // full per-store breakdown).
  storeCount: number;
};

type LastStorePrice = { store: string; price: number; date: Date };

// Shared by both calculators in this module: an item's *last recorded* unit
// price at every distinct store, keyed by the case/whitespace-folded store
// name. Factored out of computeCheapestStoreComparisons (GAP-34) so the
// basket comparison can never drift from the per-item one on what "that
// store's price" means.
function lastPricePerStore(item: ItemUnitPrices): Map<string, LastStorePrice> {
  const perStore = new Map<string, LastStorePrice>();
  // Oldest first, so the last one written per store is its newest.
  for (const { price, date, store: recordedStore } of item.points) {
    const store = recordedStore?.trim();
    if (store) perStore.set(store.toLocaleLowerCase(), { store, price, date });
  }
  return perStore;
}

/** An item's last recorded unit price at every store, cheapest first. Two
 * stores at the same price keep the order they were first bought at. */
export function lastStorePrices(item: ItemUnitPrices): LastStorePrice[] {
  return [...lastPricePerStore(item).values()].sort((a, b) => a.price - b.price);
}

/**
 * For each item, finds the *last recorded* unit price at every distinct store
 * it's been bought at (not the lowest price ever seen — "last time" is the
 * ICA-app-style comparison this is modeled on: what would I pay *today* at
 * each store, going by the most recent data point), then picks the
 * cheapest of those. Items with fewer than two distinct non-null stores on
 * record are left out entirely — there's nothing to compare yet.
 *
 * Store names are free text typed per receipt/correction, so they're grouped
 * case- and whitespace-insensitively — "ICA" one week and "ica " the next
 * is one store, not a two-store comparison against itself. The name shown
 * is whichever spelling that store's most recent row used.
 */
export function computeCheapestStoreComparisons(items: ItemUnitPrices[]): StoreComparison[] {
  const comparisons: StoreComparison[] = [];
  for (const item of items) {
    const stores = lastStorePrices(item);
    if (stores.length < 2) continue;

    comparisons.push({
      id: item.id,
      name: item.name,
      cheapestStore: stores[0].store,
      cheapestPrice: stores[0].price,
      unit: item.unit,
      storeCount: stores.length,
    });
  }

  return comparisons.sort((a, b) => a.name.localeCompare(b.name));
}

type BasketStoreTotal = {
  store: string;
  // What the `pricedCount` basket items this store has a price for would cost
  // there — *only* those items. When pricedCount is below
  // BasketComparison.itemCount this is a partial total and the UI must say
  // so ("N of M items priced"); it is never a whole-basket figure.
  total: number;
  pricedCount: number;
};

export type BasketComparison = {
  // How many pending list items qualified (priced at ≥2 distinct stores) —
  // the "M" in every store's "N of M items priced".
  itemCount: number;
  // Ranked most items priced first, then cheapest — see
  // computeBasketStoreComparison's doc comment for why coverage comes first.
  stores: BasketStoreTotal[];
};

// Fewer qualifying items than this and there's no "basket" to speak of —
// a single item is already covered, better, by the per-item "Cheapest
// store" list right above it.
const MIN_BASKET_ITEMS = 2;

/**
 * GAP-34: the whole-basket counterpart to computeCheapestStoreComparisons —
 * what would the household's *current* shopping (the pending, i.e.
 * unchecked, items on its ACTIVE lists) cost at each store, going by each
 * item's last recorded price there. Returns null when fewer than
 * MIN_BASKET_ITEMS items qualify, so the caller shows an empty state
 * instead of a one-item "basket".
 *
 * Which items count: only those priced at ≥2 distinct stores — the same
 * bar GAP-6 sets per item. An item priced at just one store can't tell two
 * stores apart, it would only add one more gap to every other store's
 * coverage. `pendingItemIds` is de-duplicated, so an item that's on two
 * active lists is in the basket once (you'd buy it once). List rows with no
 * linked inventory item never get here — they have no price history.
 *
 * Coverage — the honest-comparison problem: not every store has a price
 * for every item. Two options were weighed:
 *
 *  - rank stores on only the items they *all* have in common. Exact when
 *    it works, but the intersection shrinks with every store added: one
 *    rarely visited store with a single recorded price would collapse the
 *    whole comparison to that one item (or to nothing), hiding everything
 *    the household does know about the stores it actually uses.
 *  - (chosen) give every store its own total over the items it *does*
 *    have a price for, and always report that coverage alongside it as
 *    "N of M items priced". Nothing known is thrown away, and a total is
 *    never shown as more complete than it is.
 *
 * Ranking then orders by coverage first (most items priced wins) and only
 * lets totals decide between stores with the *same* coverage. That's what
 * stops a partial total from outranking a complete one merely because it's
 * missing items — a store that only looks cheaper because it has no price
 * for the expensive coffee can't come out on top. Equal coverage and total
 * fall back to store name, for a stable order.
 *
 * Amounts (GAP-106): an item is priced for the same amount at every store,
 * the one on its newest usable purchase, wherever that was. Summing the
 * recorded line prices instead made a store look dear for having sold the
 * household two packs. The amount is deliberately not the list row's:
 * those are often a default "1" or in a unit no receipt uses, while the last
 * purchase is by definition in a unit the prices convert to. The card says
 * which amount it is.
 */
export function computeBasketStoreComparison(
  items: ItemUnitPrices[],
  pendingItemIds: Iterable<string>,
): BasketComparison | null {
  const pending = new Set(pendingItemIds);
  const qualifying = items
    .filter((item) => pending.has(item.id))
    .map((item) => ({
      amount: item.points[item.points.length - 1].quantity,
      perStore: lastPricePerStore(item),
    }))
    .filter(({ perStore }) => perStore.size >= 2);
  if (qualifying.length < MIN_BASKET_ITEMS) return null;

  // Keyed by the folded store name, same as per item; the spelling shown is
  // the most recent one that store was recorded under across the basket.
  const byStore = new Map<string, BasketStoreTotal & { date: Date }>();
  for (const { amount, perStore } of qualifying) {
    for (const [storeKey, { store, price, date }] of perStore) {
      const cost = price * amount;
      const existing = byStore.get(storeKey);
      if (!existing) {
        byStore.set(storeKey, { store, total: cost, pricedCount: 1, date });
        continue;
      }
      existing.total += cost;
      existing.pricedCount += 1;
      if (date >= existing.date) {
        existing.store = store;
        existing.date = date;
      }
    }
  }

  const stores = [...byStore.values()]
    .map(({ store, total, pricedCount }) => ({ store, total, pricedCount }))
    .sort(
      (a, b) =>
        b.pricedCount - a.pricedCount || a.total - b.total || a.store.localeCompare(b.store),
    );

  return { itemCount: qualifying.length, stores };
}
