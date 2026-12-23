// BUG-3: `InventoryItem.lastKnownPrice` is the price of ONE of the item's
// own unit (one carton for an item counted in pcs, one kg for an item
// counted in kg), while a line's `estimatedPrice`
// is what the whole line costs (completeShoppingListAction sums it without
// multiplying by quantity). Two small conversions keep the two honest:
// every writer of lastKnownPrice divides the line price by the quantity it
// was paid for, converted into the item's unit, and every create path that
// defaults a new row's estimate multiplies it back by that row's quantity,
// converted the same way (itemLineEstimate). Without them a receipt line
// "3 x Milk 45,00" would make next week's "Milk x1" cost 45 instead of 15.
//
// Pure and Prisma-free so both directions are unit-tested in one place.

import { round2 } from "@/lib/math";
import { convertForItem, convertQuantity, type ItemUnitConversionLike } from "@/lib/units";

/** True for a weighed or measured amount of at most one gram or millilitre:
 * "1 g" of mince, "1 ml" of milk. Nobody buys that; it is the placeholder a
 * row gets when it's added by name alone (1 of the item's unit, and the
 * item counts in g). Dividing the price of the pack by it made 89 kr for a
 * pack of mince "89 kr per gram", and the next "500 g" row cost 44 500 kr.
 * So such a line never sets a per-unit price: the price is worked out
 * against the amount that came home instead, or not learned at all. Counts
 * ("1 pcs", "1 pack") are real amounts and pass. */
export function isPlaceholderAmount(quantity: number, unit: string): boolean {
  const amount = convertQuantity(quantity, unit, "g") ?? convertQuantity(quantity, unit, "ml");
  return amount !== null && amount <= 1;
}

/** The price of one unit of a line's quantity: `linePrice` ÷ `quantity`.
 * Deliberately not rounded: `lastKnownPrice` is a Float, and any fixed
 * number of decimals loses cents once the quantity is large (17.35 for
 * 700 g at 4 decimals is 0.0248, which scales back to 17.36). Full
 * precision scales back up to the line price; `defaultLineEstimate` rounds
 * the result to the cent. A missing or non-positive quantity can't divide,
 * so the price is taken as-is. */
export function unitPriceOf(linePrice: number, quantity: number): number {
  if (!Number.isFinite(quantity) || quantity <= 0) return linePrice;
  return linePrice / quantity;
}

/** A new row's default estimate from the item's last known unit price:
 * `unitPrice` × the row's quantity, to the cent. `null`/`undefined` pass
 * through as `undefined` (no estimate), which is what Prisma's create wants
 * for "leave the column null". */
export function defaultLineEstimate(unitPrice: number | null | undefined, quantity: number): number | undefined {
  if (unitPrice == null) return undefined;
  if (!Number.isFinite(quantity) || quantity <= 0) return unitPrice;
  return round2(unitPrice * quantity);
}

/** A new row's default estimate when the row may be in another unit than
 * the item: lastKnownPrice is per one of the *item's* unit (put-away.ts,
 * receipt-actions.ts), so the row's quantity is converted into the item's
 * unit first (convertForItem: the same unit, the generic table, then the
 * item's saved conversions when the caller has them). "500 g" of an item
 * counted in kg at 60 per kg is 30. A unit that doesn't convert ("1 pack"
 * of an item counted in g, no saved conversion) gets no estimate rather
 * than the price multiplied by the wrong number. */
export function itemLineEstimate(
  unitPrice: number | null | undefined,
  quantity: number,
  unit: string,
  item: { unit: string },
  conversions?: readonly ItemUnitConversionLike[],
): number | undefined {
  if (unitPrice == null) return undefined;
  const inItemUnit = convertForItem(quantity, unit || item.unit, item, conversions);
  if (inItemUnit === null) return undefined;
  return defaultLineEstimate(unitPrice, inItemUnit);
}
