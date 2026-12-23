// Pure aggregation logic for the "mark meal as cooked" → inventory decrement
// bridge, split out from actions.ts (a "use server" file, which may only
// export async functions) so it's unit-testable without mocking Prisma —
// mirrors missing-ingredients.ts. Resolving each RecipeIngredient to an
// InventoryItem still requires a database round-trip and stays in
// actions.ts; this module only does the pure "sum required quantity per
// inventory item, converting into the inventory item's own unit where
// possible" step.

import { canonicalUnit, convertForItem, type ItemUnitConversionLike } from "@/lib/units";
import { conversionProblem, isFactorInRange, roundAmount } from "@/lib/inventory/item-units";
import { parseDecimal } from "@/lib/decimal-input";

export type CookedIngredientNeed = {
  inventoryItemId: string;
  name: string;
  onHandQuantity: number;
  // The linked InventoryItem's own unit — decrementing is always
  // denominated in this unit, never the recipe's (they're independent free
  // text, see schema.prisma).
  onHandUnit: string;
  // The recipe's scaled requirement for this ingredient, and the unit it's
  // expressed in.
  requiredQuantity: number;
  requiredUnit: string;
  // The item's saved conversions (ItemUnitConversion, MATCH-3), tried when
  // the generic table can't convert `requiredUnit` into `onHandUnit`.
  conversions?: readonly ItemUnitConversionLike[];
};

export type CookedIngredientData = {
  // Identity to aggregate by, and what the confirm form submits against —
  // the linked InventoryItem's id.
  key: string;
  inventoryItemId: string;
  name: string;
  unit: string;
  onHandQuantity: number;
  // Defaults the confirm dialog's editable quantity input: the summed
  // required quantity — converted into the inventory item's own unit via
  // src/lib/units.ts's convertForItem (the generic table, or the item's own
  // saved conversions, MATCH-3) — when every contributing row's unit
  // reconciles that way, else 0 (the household must enter the amount
  // themselves: an unrecognized unit, or one from a different dimension like
  // cups vs grams, can't be converted until the item has a conversion).
  suggestedQuantity: number;
  // The recipe-side requirement, kept for display when units mismatch so
  // the household has something to convert from.
  requiredQuantity: number;
  requiredUnit: string;
  unitMismatch: boolean;
  // The recipe unit an amount typed for this row can be remembered for
  // ("Remember: 1 dl = N pcs", saved as an ItemUnitConversion so the next
  // cook converts on its own). Only set when none of the row's recipe
  // amounts converted and they all share this one unit, so the typed amount
  // over requiredQuantity really is "per 1 of it", and only when such a
  // conversion can be saved at all (conversionProblem). Absent otherwise.
  rememberUnit?: string;
};

// Groups by inventory item (not by item+unit like computeMissingIngredients
// — there's only ever one unit to decrement in here, the inventory item's
// own). A row whose required unit can't be reconciled with the inventory
// item's unit (unrecognized, or a different dimension) is flagged rather
// than summed into the suggested quantity — matching
// computeMissingIngredients' on-hand handling of the same problem. Result
// is sorted by name for a stable, predictable review list.
export function computeCookedIngredients(needs: CookedIngredientNeed[]): CookedIngredientData[] {
  type Accum = {
    name: string;
    unit: string;
    onHandQuantity: number;
    suggestedQuantity: number;
    requiredQuantity: number;
    requiredUnit: string;
    unitMismatch: boolean;
    anyComparable: boolean;
    requiredUnits: Set<string>;
  };
  const byItem = new Map<string, Accum>();

  for (const need of needs) {
    const converted = convertForItem(
      need.requiredQuantity,
      need.requiredUnit,
      { unit: need.onHandUnit },
      need.conversions,
    );
    const comparable = converted !== null;
    const contribution = converted ?? 0;

    const existing = byItem.get(need.inventoryItemId);
    if (existing) {
      existing.requiredQuantity += need.requiredQuantity;
      existing.requiredUnits.add(canonicalUnit(need.requiredUnit));
      existing.anyComparable ||= comparable;
      if (comparable) {
        existing.suggestedQuantity += contribution;
      } else {
        existing.unitMismatch = true;
      }
    } else {
      byItem.set(need.inventoryItemId, {
        name: need.name,
        unit: need.onHandUnit,
        onHandQuantity: need.onHandQuantity,
        suggestedQuantity: contribution,
        requiredQuantity: need.requiredQuantity,
        requiredUnit: need.requiredUnit,
        unitMismatch: !comparable,
        anyComparable: comparable,
        requiredUnits: new Set([canonicalUnit(need.requiredUnit)]),
      });
    }
  }

  const items: CookedIngredientData[] = [...byItem.entries()].map(([inventoryItemId, accum]) => {
    const rememberable =
      !accum.anyComparable &&
      accum.requiredUnits.size === 1 &&
      accum.requiredQuantity > 0 &&
      conversionProblem(accum.requiredUnit, accum.unit) === null;
    return {
      key: inventoryItemId,
      inventoryItemId,
      name: accum.name,
      unit: accum.unit,
      onHandQuantity: accum.onHandQuantity,
      suggestedQuantity: Math.round(accum.suggestedQuantity * 100) / 100,
      requiredQuantity: Math.round(accum.requiredQuantity * 100) / 100,
      requiredUnit: accum.requiredUnit,
      unitMismatch: accum.unitMismatch,
      ...(rememberable ? { rememberUnit: accum.requiredUnit } : {}),
    };
  });

  items.sort((a, b) => a.name.localeCompare(b.name));
  return items;
}

/**
 * "Remember: 1 dl = N pcs": the factor (pantry units per one recipe unit)
 * an amount typed for a `rememberUnit` row means, or null when the typed
 * amount isn't a positive number or the factor is out of the bounds every
 * saved conversion keeps to. The recipe needed `requiredQuantity` of the
 * recipe unit and the cook used `typed` of the pantry's, so one recipe unit
 * is typed ÷ requiredQuantity.
 */
export function rememberedFactor(typed: string, requiredQuantity: number): number | null {
  const amount = parseDecimal(typed);
  if (!Number.isFinite(amount) || amount <= 0 || !(requiredQuantity > 0)) return null;
  const factor = roundAmount(amount / requiredQuantity);
  return isFactorInRange(factor) ? factor : null;
}
