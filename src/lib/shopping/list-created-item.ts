// What a pantry item made from a shopping-list row starts out as: smart
// add's no-match create, "Resolve mappings"' "create new" and the edit
// dialog's "Create new" (smart-add-actions.ts, item-actions.ts). Those used
// to write `lowStockThreshold: 0` and drop the row's unit, so an item that
// entered the pantry through shopping was counted in "pcs" and never read
// as low — the one kind of item the low-stock re-add should catch first.
// Pure and dependency-light so all three paths share it and it unit-tests
// without Prisma.

import { unitKind } from "@/lib/units";

/**
 * The item's name: the typed name with its first letter capitalised and the
 * rest kept as typed ("bananas" → "Bananas", "iPhone-laddare" stays
 * mixed-case after its first letter). The list row itself keeps exactly
 * what the user typed; only the pantry entry, which reads as a catalogue,
 * gets the capital. Splits by code point, so a name starting with an
 * astral character isn't cut in half.
 */
export function listCreatedItemName(name: string): string {
  const [first = "", ...rest] = Array.from(name.trim());
  return first.toLocaleUpperCase() + rest.join("");
}

/**
 * The item's "running low below" threshold, in the row's unit:
 *
 * - A count ("pcs", "can", "pack", …) starts at 1, meaning "warn when it's
 *   gone" — the same default the add-item form uses
 *   (defaultLowStockThreshold), and the schema's own default.
 * - A weight or volume ("g", "kg", "dl", "l", spoons) has no natural "1":
 *   1 g is nothing and 1 kg can be more than the row just bought, which
 *   would badge the item low the moment it's put away (a default must be
 *   safe, UX-156). Half the amount on the row scales with what this
 *   household actually buys: "500 g flour" warns at 250 g, "1 l milk" at
 *   0.5 l. The rule is strict (`quantity < threshold`, stock-status.ts), so
 *   the purchase itself always reads "in stock".
 * - An unrecognised unit falls back to the schema default of 1.
 *
 * Never 0: a 0 threshold is the bug this replaces.
 */
export function listCreatedItemThreshold(quantity: number, unit: string): number {
  const kind = unitKind(unit);
  if (kind === "weight" || kind === "volume" || kind === "spoon") {
    const half = Math.round((quantity / 2) * 100) / 100;
    if (Number.isFinite(half) && half > 0) return half;
  }
  return 1;
}

/** The fields every list-created item shares, from the row it came from. */
export function listCreatedItemFields(row: { name: string; quantity: number; unit: string | null | undefined }) {
  const unit = row.unit?.trim() || "pcs";
  return {
    name: listCreatedItemName(row.name),
    unit,
    lowStockThreshold: listCreatedItemThreshold(row.quantity, unit),
  };
}
