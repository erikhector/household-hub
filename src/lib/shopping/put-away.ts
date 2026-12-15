// The inventory side of a shopping-list purchase, shared by every path that
// moves bought stock into (or back out of) the pantry: the tick itself in an
// ON_CHECK household (togglePurchasedAction and the share-link toggle), the
// put-away step in an ON_PUT_AWAY one (putAwayItemsAction), receipt apply,
// and un-ticking a row that had already been put away. Before the two-phase
// flow existed these side effects lived inline in each toggle; pulling them
// here is what keeps "stock arrived" meaning exactly the same thing whichever
// of those paths got there first.
//
// Like default-list.ts, this trusts `householdId` — callers resolve it from
// requireHousehold() (or the share token's list) first — and takes the
// caller's `tx`, so every write lands in the caller's one transaction.

import type { InventoryItem, Prisma } from "@/generated/prisma/client";
import { estimatedExpiryUpdate } from "@/lib/inventory/shelf-life";
import { frozenResetOnArrival, openedResetOnArrival } from "@/lib/inventory/expiry";
import { recordOutOfStockTransition, type RecordedPrice } from "@/lib/notifications";
import { recordStockEvent } from "@/lib/inventory/stock-history";
import { addToDefaultListOnLowStock, type AutoAddedItem } from "@/lib/shopping/default-list";
import { isPlaceholderAmount, unitPriceOf } from "@/lib/shopping/unit-price";
import { convertForItem, convertQuantity, type ItemUnitConversionLike } from "@/lib/units";

/**
 * The item's saved conversions, but only when they could matter: a
 * same-unit or generically convertible arrival (the common case: "2 pcs"
 * onto pcs, "500 g" onto kg) never needs them, so it costs no query.
 */
async function conversionsFor(
  tx: Prisma.TransactionClient,
  item: Pick<InventoryItem, "id" | "unit">,
  unit: string,
): Promise<ItemUnitConversionLike[]> {
  if (convertQuantity(1, unit, item.unit) !== null) return [];
  return tx.itemUnitConversion.findMany({
    where: { inventoryItemId: item.id },
    select: { fromUnit: true, factor: true },
  });
}

/**
 * How much of `item`'s own unit `quantity` of `unit` is (convertForItem: the
 * same unit, the generic table, then the item's saved conversions), or null
 * when nothing converts it. A shopping row can be in any unit ("500 g" of
 * mince the pantry counts in kg, "1 pack" of it the pantry counts in g), so
 * every arrival and take-back goes through this before it touches the
 * item's quantity.
 */
async function stockQuantityFor(
  tx: Prisma.TransactionClient,
  item: Pick<InventoryItem, "id" | "unit">,
  quantity: number,
  unit: string,
): Promise<number | null> {
  return convertForItem(quantity, unit, item, await conversionsFor(tx, item, unit));
}

/**
 * `price` paid for `quantity` of `unit`, per one of the item's own unit:
 * what lastKnownPrice holds (BUG-3), worked out exactly as
 * applyStockArrival does, for a path that records a price without the stock
 * (a receipt applied in put-away mode). Null when the row's unit doesn't
 * convert into the item's, so no per-unit price can be said yet.
 */
export async function itemUnitPrice(
  tx: Prisma.TransactionClient,
  item: Pick<InventoryItem, "id" | "unit">,
  price: number,
  quantity: number,
  unit: string,
): Promise<number | null> {
  // "1 g" for the price of a pack is no per-unit price (isPlaceholderAmount).
  if (isPlaceholderAmount(quantity, unit)) return null;
  const converted = await stockQuantityFor(tx, item, quantity, unit);
  return converted === null ? null : unitPriceOf(price, converted);
}

/**
 * Sets the item's lastKnownPrice from its newest PriceHistory row, per one of
 * the item's unit (itemUnitPrice). For a line whose price was recorded
 * before its unit converted (a receipt matched to "1 pack" of an item
 * counted in g): once the put-away has saved how many of the item's unit
 * one pack is, the price can be said per unit. For any other priced line
 * the newest row is the one that already set lastKnownPrice, so this
 * writes the same number. Leaves it alone when nothing converts yet.
 */
export async function refreshLastKnownPrice(
  tx: Prisma.TransactionClient,
  item: Pick<InventoryItem, "id" | "unit">,
): Promise<void> {
  const latest = await tx.priceHistory.findFirst({
    where: { inventoryItemId: item.id, quantity: { not: null }, unit: { not: null } },
    orderBy: { date: "desc" },
    select: { price: true, quantity: true, unit: true },
  });
  if (!latest || latest.quantity === null || latest.unit === null) return;
  const unitPrice = await itemUnitPrice(tx, item, latest.price, latest.quantity, latest.unit);
  if (unitPrice === null) return;
  await tx.inventoryItem.update({ where: { id: item.id }, data: { lastKnownPrice: unitPrice } });
}

export type StockArrivalOptions = {
  householdId: string;
  /** The member whose action this is, excluded from the out-of-stock push. */
  actingUserId?: string;
  /** The inventory item as it stands right now (the caller's snapshot, or
   * the result of an earlier arrival in the same batch — see
   * putAwayItemsAction). */
  inventoryItem: InventoryItem;
  /** What arrived, in the shopping row's `unit`: converted into the item's
   * own unit here (stockQuantityFor) before it's added. */
  quantity: number;
  unit: string;
  /** Per-line price to record as PriceHistory + lastKnownPrice (AUTO-4,
   * GAP-9), or null to leave prices alone. */
  price: number | null;
  /** The quantity `price` was paid for, when that differs from what's
   * arriving — the put-away dialog's corrected quantity must not change the
   * unit price GAP-9 compares (price ÷ quantity), or a smaller-than-listed
   * delivery would look like a price jump. Defaults to `quantity`. */
  priceQuantity?: number;
  /** GAP-6: stamped on the PriceHistory row. */
  store?: string | null;
  /** A date the person typed in the put-away dialog. Real, so it's stored
   * unflagged and wins over AUTO-7's estimate. */
  expiresAt?: Date | null;
  /** Where the person put it (the put-away dialog's location field). */
  location?: string | null;
};

export type StockArrivalResult = {
  /** False when the row's unit can't be converted into the item's ("1 pack"
   * onto an item counted in g, with no saved conversion). Then nothing was
   * written at all, no stock and no price, because adding the row's number
   * as-is would silently put a wrong amount in the pantry. The caller leaves
   * the row waiting for the put-away dialog, which asks once. */
  counted: boolean;
  nextQuantity: number;
  /** The updated inventory row, for chaining several arrivals of the same
   * item inside one batch. */
  inventoryItem: InventoryItem;
  recordedPrice: RecordedPrice | null;
  autoAdded: AutoAddedItem | null;
};

/**
 * Stock arriving: increments the item, and applies everything a restock
 * means — AUTO-7's estimated expiry (only on the 0 → positive crossing or
 * when there's no date yet, and never over a real date), GAP-28's
 * opened-reset (a restock from zero is a fresh, sealed pack; spread before
 * the expiry patch so a new estimate wins over the cleared date), an
 * optional typed expiry/location, AUTO-4's lastKnownPrice and GAP-9's
 * PriceHistory row. The out-of-stock and AUTO-8 hooks run too, exactly as
 * every other quantity change does; on an increase both are no-ops, but
 * running them keeps "every change goes through the hooks once" true
 * without every caller having to know that.
 */
export async function applyStockArrival(
  tx: Prisma.TransactionClient,
  options: StockArrivalOptions,
): Promise<StockArrivalResult> {
  const { householdId, inventoryItem: current, price } = options;
  const previousQuantity = current.quantity;
  const conversions = await conversionsFor(tx, current, options.unit);
  const quantity = convertForItem(options.quantity, options.unit, current, conversions);
  if (quantity === null) {
    return { counted: false, nextQuantity: previousQuantity, inventoryItem: current, recordedPrice: null, autoAdded: null };
  }
  // Still in the row's unit, like `options.quantity`: PriceHistory records
  // what was paid for as it was listed.
  // A placeholder listed amount ("1 g", what a row added by name alone gets)
  // is no amount the price was paid for: the amount that came home is.
  // When that is a placeholder too, the price is recorded without a
  // per-unit price (isPlaceholderAmount in unit-price.ts).
  const listedQuantity = options.priceQuantity ?? options.quantity;
  const priceQuantity =
    isPlaceholderAmount(listedQuantity, options.unit) && !isPlaceholderAmount(options.quantity, options.unit)
      ? options.quantity
      : listedQuantity;
  const knowsUnitPrice = !isPlaceholderAmount(priceQuantity, options.unit);
  const nextQuantity = Math.max(0, previousQuantity + quantity);

  const openedReset = openedResetOnArrival(current, previousQuantity, nextQuantity);
  const frozenReset = frozenResetOnArrival(current, previousQuantity, nextQuantity);
  const expiryUpdate = options.expiresAt
    ? { expiresAt: options.expiresAt, expiresAtEstimated: false }
    : estimatedExpiryUpdate(current, previousQuantity, nextQuantity);
  const data = {
    quantity: nextQuantity,
    // UX-125: stock has been in the house at least once.
    ...(nextQuantity > 0 ? { everStocked: true } : {}),
    // BUG-3: lastKnownPrice is per unit of the quantity the price was paid
    // for, so a later row of any quantity can scale it (see unit-price.ts).
    // That unit is the *item's*, like the stock: a new row's estimate and the
    // recipe cost both scale it by an amount in the item's unit, so 30 kr for
    // "500 g" of an item counted in kg is 30 ÷ 0.5 = 60 per kg, not 0.06. The
    // same conversions converted the arrival, so this one can't be null.
    ...(price != null && knowsUnitPrice
      ? { lastKnownPrice: unitPriceOf(price, convertForItem(priceQuantity, options.unit, current, conversions) ?? priceQuantity) }
      : {}),
    ...(options.location ? { location: options.location } : {}),
    ...openedReset,
    ...frozenReset,
    ...expiryUpdate,
  };
  await tx.inventoryItem.update({ where: { id: current.id }, data });

  await recordOutOfStockTransition(tx, householdId, current.id, previousQuantity, nextQuantity, options.actingUserId);
  await recordStockEvent(tx, {
    householdId,
    itemId: current.id,
    userId: options.actingUserId,
    previousQuantity,
    nextQuantity,
    reason: "trip",
  });
  const autoAdded = await addToDefaultListOnLowStock(tx, householdId, current.id, previousQuantity, nextQuantity);

  let recordedPrice: RecordedPrice | null = null;
  if (price != null) {
    // GAP-9: the line's quantity/unit too, so the price can be compared per
    // unit later (see detectPriceSpike). In the row's own unit, not the
    // item's: the row records exactly what was paid for, and detectPriceSpike
    // converts between units itself.
    // A placeholder amount is recorded without one, like a pre-GAP-9 row:
    // the price is kept, but nothing compares or scales it per unit.
    const row = await tx.priceHistory.create({
      data: {
        inventoryItemId: current.id,
        price,
        quantity: knowsUnitPrice ? priceQuantity : null,
        unit: knowsUnitPrice ? options.unit : null,
        ...(options.store !== undefined ? { store: options.store } : {}),
      },
    });
    if (knowsUnitPrice) recordedPrice = {
      priceHistoryId: row.id,
      inventoryItemId: current.id,
      price,
      quantity: priceQuantity,
      unit: options.unit,
    };
  }

  return {
    counted: true,
    nextQuantity,
    inventoryItem: { ...current, ...data } as InventoryItem,
    recordedPrice,
    autoAdded,
  };
}

/**
 * The reverse: un-ticking a row whose stock had already been counted
 * (putAwayAt set). Takes the quantity back out, floored at zero, and runs
 * the out-of-stock and AUTO-8 hooks — this is the one direction where they
 * can actually fire. Prices, expiry and the opened state are left alone:
 * none of them is wrong just because a tick was a mistake. The row's
 * quantity is converted into the item's unit the same way the arrival was,
 * so un-ticking "500 g" takes 0.5 back off an item counted in kg; if it no
 * longer converts (its saved conversion was deleted since), the stock is
 * left alone rather than reduced by a wrong number.
 */
export async function reverseStockArrival(
  tx: Prisma.TransactionClient,
  options: { householdId: string; actingUserId?: string; inventoryItem: InventoryItem; quantity: number; unit: string },
): Promise<{ nextQuantity: number; autoAdded: AutoAddedItem | null }> {
  const { householdId, inventoryItem: current } = options;
  const quantity = await stockQuantityFor(tx, current, options.quantity, options.unit);
  if (quantity === null) return { nextQuantity: current.quantity, autoAdded: null };
  const nextQuantity = Math.max(0, current.quantity - quantity);
  await tx.inventoryItem.update({ where: { id: current.id }, data: { quantity: nextQuantity } });
  await recordOutOfStockTransition(tx, householdId, current.id, current.quantity, nextQuantity, options.actingUserId);
  // An un-tick takes back a trip's stock; "adjusted", not another "trip".
  await recordStockEvent(tx, {
    householdId,
    itemId: current.id,
    userId: options.actingUserId,
    previousQuantity: current.quantity,
    nextQuantity,
    reason: "adjusted",
  });
  const autoAdded = await addToDefaultListOnLowStock(tx, householdId, current.id, current.quantity, nextQuantity);
  return { nextQuantity, autoAdded };
}

/**
 * An ON_CHECK tick (or an ON_CHECK receipt line) whose unit didn't convert
 * (`counted: false` above): the row was stamped put away and possibly
 * priced in the same write as the tick, so take both back. It then reads as
 * bought-but-not-put-away, the "Put away" button offers it, and the dialog
 * asks how many of the item's unit one of the row's is. Un-ticking it later
 * has nothing to reverse, which is right: nothing was added.
 */
export async function leaveForPutAway(tx: Prisma.TransactionClient, shoppingListItemId: string): Promise<void> {
  await tx.shoppingListItem.update({
    where: { id: shoppingListItemId },
    data: { putAwayAt: null, priceRecordedAt: null },
  });
}
