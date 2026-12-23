// The confirmation toast's text after "Add missing" (UX-91, kitchen loop):
// how many rows landed and how many pending rows were raised instead of
// duplicated. Shared by the review dialog (planner and recipe sheet) and
// Home's one-tap button, so the three never word the same result
// differently. Plain module, no "use client": a pure function, unit-tested
// in add-missing-toast.test.ts.
import { format, plural } from "@/lib/i18n/format";
import type { Dictionary } from "@/lib/i18n/get-dictionary";

export type AddMissingToastDict = Pick<
  Dictionary["mealPlanning"],
  | "missingIngredientsAddedToast"
  | "missingIngredientsToppedUpToast"
  | "missingIngredientsAddedAndToppedUpToast"
  | "missingIngredientsAlreadyOnListToast"
>;

export function addMissingToastText(
  dict: AddMissingToastDict,
  result: { addedCount?: number; toppedUpCount?: number },
  list: string,
): string {
  const added = result.addedCount ?? 0;
  const toppedUp = result.toppedUpCount ?? 0;
  if (added > 0 && toppedUp > 0) {
    return format(dict.missingIngredientsAddedAndToppedUpToast, { added, toppedUp, list });
  }
  if (toppedUp > 0) return format(plural(toppedUp, dict.missingIngredientsToppedUpToast), { count: toppedUp, list });
  if (added > 0) return format(plural(added, dict.missingIngredientsAddedToast), { count: added, list });
  return format(dict.missingIngredientsAlreadyOnListToast, { list });
}
