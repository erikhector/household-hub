// A shopping row's amount change (RowQuantityStepper): a −/+ step, which
// uses the inventory stepper's unit-aware step (quantityStep, UX-119: 50 g,
// 0.25 l, 1 pcs), or an amount picked outright from the sheet's chips.

export type RowQuantityChange = { by: number } | { to: number };

/** The amount after `change`, rounded to the 2 decimals a quantity is kept
 * at. Shared by the row's optimistic update and
 * changeShoppingListItemQuantityAction, so the number a tap shows is the
 * one that saves. A result at or below 0 is refused by both: a row with
 * nothing to buy is deleted, not kept at zero. */
export function applyRowQuantityChange(quantity: number, change: RowQuantityChange): number {
  const next = "to" in change ? change.to : quantity + change.by;
  return Math.round(next * 100) / 100;
}
