// GAP-106: what one unit of an item cost, purchase by purchase — the figures
// behind Insights' "Price trends", "Cheapest store" and "Your list, store by
// store". Pure (no Prisma import), like cheapest-store-calc.ts next to it.
//
// A PriceHistory row's `price` is what the whole purchased line cost, so
// comparing two of them compares how much was bought as much as what it
// cost: one milk for 15 and later two for 30 read as "+100%". The price-jump
// alert (price-spike.ts) already divides by the line's quantity and links to
// these cards, so its rules for which rows count and how units convert are
// imported rather than repeated: the two can't disagree about them.

import { isValid, quantityIn, type PricePoint } from "@/lib/price-spike";
import { canonicalUnit } from "@/lib/units";

export type PurchaseRow = PricePoint & {
  inventoryItemId: string;
  itemName: string;
  store: string | null;
};

type UnitPricePoint = {
  // For one of the item's `unit`, in the base currency.
  price: number;
  // How much that purchase was, in the same unit.
  quantity: number;
  store: string | null;
  date: Date;
};

export type ItemUnitPrices = {
  id: string;
  name: string;
  unit: string;
  // Oldest first, never empty.
  points: UnitPricePoint[];
};

// Per gram or millilitre almost every grocery price rounds to 0.06, so those
// two are shown the way a shelf label does it.
const SHELF_UNIT: Record<string, string> = { g: "kg", ml: "l" };

/**
 * Each item's purchases as prices for one and the same unit: the one on its
 * newest usable row, since that's how the household buys it now. A row
 * without a quantity or unit, or whose unit doesn't convert into that one
 * (a "pcs" row on an item now bought by the kilo), says nothing comparable
 * and is left out; an item with no usable row is left out altogether.
 *
 * Rows may come in any order. Of two with the same date, the later one in
 * the input counts as newer.
 */
export function unitPricesByItem(rows: PurchaseRow[]): ItemUnitPrices[] {
  const rowsByItem = Map.groupBy(rows, (row) => row.inventoryItemId);

  return [...rowsByItem].flatMap(([id, itemRows]) => {
    const usable = itemRows
      .flatMap((row) => (isValid(row) ? [row] : []))
      .sort((a, b) => a.date.getTime() - b.date.getTime());
    const newest = usable.at(-1);
    if (!newest) return [];

    const unit = SHELF_UNIT[canonicalUnit(newest.unit)] ?? newest.unit;
    const points = usable.flatMap((row) => {
      const quantity = quantityIn(row, unit);
      if (quantity == null) return [];
      return [{ price: row.price / quantity, quantity, store: row.store, date: row.date }];
    });
    return [{ id, name: newest.itemName, unit, points }];
  });
}

// An item needs at least this many comparable prices before its trend is
// considered meaningful enough to show — see REQUIREMENTS.md's "Cost
// analyzer" subsection.
const MIN_PRICE_POINTS_FOR_TREND = 3;

export type ItemPriceTrend = ItemUnitPrices & {
  // First to latest unit price, to the one decimal it's shown with.
  changePercent: number;
};

/** The items with enough comparable purchases for a trend, most purchases first. */
export function computeItemPriceTrends(items: ItemUnitPrices[]): ItemPriceTrend[] {
  return items
    .filter((item) => item.points.length >= MIN_PRICE_POINTS_FOR_TREND)
    .map((item) => {
      const first = item.points[0].price;
      const last = item.points[item.points.length - 1].price;
      // Rounded here, not only when formatted: dividing leaves differences in
      // the 15th decimal, and an unchanged price must not be coloured as a rise.
      const changePercent = Math.round(((last - first) / first) * 1000) / 10;
      return { ...item, changePercent };
    })
    .sort((a, b) => b.points.length - a.points.length);
}
