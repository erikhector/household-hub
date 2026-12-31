"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ItemCombobox } from "@/components/inventory/item-combobox";
import { format, formatDecimal } from "@/lib/i18n/format";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import type { CookPickerItemData, NotCountedIngredientData } from "@/components/meal-planning/types";
import { useUnitLabel } from "@/components/units-provider";
import { computeCookedIngredients } from "@/app/dashboard/meal-planning/cooked-ingredients";
import { CookedQuantityLine, toReviewItems, type ReviewItem } from "@/components/meal-planning/cooked-ingredients-checklist";

type MealPlanningDict = Dictionary["mealPlanning"];

type Choice = "none" | "existing" | "untracked";

type RowState = { choice: Choice; itemId: string; review: ReviewItem | null };

/**
 * "Mark as cooked"'s ingredients it can't count (previewCookForRecipe): no
 * linked item and no confident match by name. Each says so and offers the
 * fix in place, never applied on its own:
 *
 * - "Same as…" picks the item it is (the resolver's guess pre-picked) and
 *   adds an amount to take off, suggested like any other row, with the
 *   same "Remember: 1 dl = N pcs" when the units don't convert. The cook
 *   links the recipe ingredient for good (applyCookFixes).
 * - "Don't track" marks the ingredient untracked, as the recipe review
 *   does, so it stops coming up.
 * - "Skip" (the default) leaves it as it was: nothing is taken off.
 *
 * There's no "Add to pantry": a new item would have nothing to take off.
 * Remounted (by key) for every preview, so stale choices never outlive the
 * rows they were for. Sits inside the dialog's form: a linked row posts the
 * same itemId/itemQuantity pair the checklist does, so Undo credits it back
 * like any other.
 */
export function NotCountedIngredients({
  dict,
  locale,
  rows,
  pickerItems,
}: {
  dict: MealPlanningDict;
  locale: string;
  rows: NotCountedIngredientData[];
  pickerItems: CookPickerItemData[];
}) {
  const unitLabel = useUnitLabel();
  const t = dict.cookNotCounted;
  const [state, setState] = useState<Record<string, RowState>>({});
  const stateFor = (row: NotCountedIngredientData): RowState =>
    state[row.ingredientId] ?? { choice: "none", itemId: "", review: null };

  function update(row: NotCountedIngredientData, patch: Partial<RowState>) {
    setState((prev) => ({ ...prev, [row.ingredientId]: { ...stateFor(row), ...patch } }));
  }

  // What linking `row` to the picked item would take off: the recipe's
  // amount in the item's unit, like every other row (computeCookedIngredients).
  function reviewFor(row: NotCountedIngredientData, itemId: string): ReviewItem | null {
    const item = pickerItems.find((option) => option.id === itemId);
    if (!item) return null;
    const [data] = computeCookedIngredients([
      {
        inventoryItemId: item.id,
        name: item.name,
        onHandQuantity: item.quantity,
        onHandUnit: item.unit,
        requiredQuantity: row.quantity,
        requiredUnit: row.unit,
        conversions: item.conversions,
      },
    ]);
    const [review] = toReviewItems([data], locale);
    return { ...review, key: `link:${row.ingredientId}` };
  }

  function pick(row: NotCountedIngredientData, itemId: string) {
    update(row, { itemId, review: itemId ? reviewFor(row, itemId) : null });
  }

  return (
    <div className="flex flex-col gap-2">
      <div>
        <p className="text-sm font-medium">{t.title}</p>
        <p className="text-xs text-muted-foreground">{t.hint}</p>
      </div>
      {rows.map((row) => {
        const current = stateFor(row);
        return (
          <div key={row.ingredientId} className="flex flex-col gap-2 rounded-md border p-2 text-sm">
            <p className="min-w-0 break-words font-medium">
              {row.name}
              <span className="ml-2 font-normal text-muted-foreground tabular-nums">
                {formatDecimal(row.quantity, locale, 10)} {unitLabel(row.unit, row.quantity)}
              </span>
            </p>
            <div role="radiogroup" aria-label={format(t.ariaLabel, { name: row.name })} className="flex flex-wrap gap-2">
              {(["none", "existing", "untracked"] as const)
                .filter((choice) => choice !== "existing" || pickerItems.length > 0)
                .map((choice) => (
                  <Button
                    key={choice}
                    type="button"
                    role="radio"
                    aria-checked={current.choice === choice}
                    variant={current.choice === choice ? "secondary" : "outline"}
                    size="sm"
                    onClick={() => {
                      if (choice === "existing" && !current.itemId && row.guessItemId) {
                        update(row, { choice, itemId: row.guessItemId, review: reviewFor(row, row.guessItemId) });
                      } else {
                        update(row, { choice });
                      }
                    }}
                  >
                    {t.options[choice]}
                  </Button>
                ))}
            </div>
            {current.choice === "existing" && (
              <>
                <ItemCombobox
                  items={pickerItems.map((item) => ({ id: item.id, label: item.name }))}
                  value={current.itemId}
                  onValueChange={(value) => pick(row, value)}
                  ariaLabel={format(t.pickerAriaLabel, { name: row.name })}
                  emptyMessage={t.pickerEmpty}
                />
                {current.review && (
                  <>
                    <input type="hidden" name="linkIngredientId" value={row.ingredientId} />
                    <input type="hidden" name="linkItemId" value={current.review.inventoryItemId} />
                    <CookedQuantityLine
                      dict={dict}
                      locale={locale}
                      item={current.review}
                      disabled={false}
                      onQuantityChange={(quantity) => update(row, { review: { ...current.review!, quantity } })}
                      onRememberChange={(remember) => update(row, { review: { ...current.review!, remember } })}
                    />
                  </>
                )}
              </>
            )}
            {current.choice === "untracked" && (
              <input type="hidden" name="untrackIngredientId" value={row.ingredientId} />
            )}
          </div>
        );
      })}
    </div>
  );
}
