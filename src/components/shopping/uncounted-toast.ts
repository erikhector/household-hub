"use client";

import { toast } from "sonner";
import type { UncountedArrival } from "@/app/dashboard/shopping-list/purchase-actions";
import { format, formatDecimal, plural } from "@/lib/i18n/format";
import type { Dictionary, Locale } from "@/lib/i18n/get-dictionary";

// "Milk wasn't counted · The list said 2 l, your inventory counts pcs · Put
// away": a tick in an ON_CHECK household, or "Put everything away", met a
// row whose unit doesn't convert into its item's. Adding the row's number
// as-is would put a wrong amount in the pantry without anyone noticing, so
// the action left the row waiting instead. This says so once, without
// blocking the next tick in the store, and its action opens the put-away
// sheet, which asks how many of the item's unit one of the row's is (and
// remembers the answer). Doing nothing is fine too: the row keeps its "Not
// put away" badge and the "Put away (N)" button, like any row still waiting.
export function showUncountedToast(
  uncounted: UncountedArrival[] | undefined,
  dict: Dictionary["shoppingList"]["putAway"],
  unitLabel: (unit: string, quantity?: number) => string,
  locale: Locale,
  openPutAway: () => void,
) {
  if (!uncounted || uncounted.length === 0) return;
  const [first] = uncounted;
  const title = format(plural(uncounted.length, dict.uncountedToast), { count: uncounted.length, name: first.name });
  const description =
    uncounted.length === 1
      ? format(dict.uncountedDescription, {
          quantity: formatDecimal(first.quantity, locale, 10),
          unit: unitLabel(first.unit, first.quantity),
          stockUnit: unitLabel(first.stockUnit),
        })
      : dict.uncountedManyDescription;
  toast.info(title, {
    description,
    duration: 10000,
    action: { label: dict.options.putAway, onClick: openPutAway },
  });
}
