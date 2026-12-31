"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { DecimalInput } from "@/components/shared/decimal-input";
import { format, formatDecimal } from "@/lib/i18n/format";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import type { CookedIngredientData } from "@/components/meal-planning/types";
import { useUnitLabel } from "@/components/units-provider";
import { rememberedFactor } from "@/app/dashboard/meal-planning/cooked-ingredients";

type MealPlanningDict = Dictionary["mealPlanning"];

export type ReviewItem = CookedIngredientData & { included: boolean; quantity: string; remember: boolean };

export function toReviewItems(items: CookedIngredientData[], locale: string): ReviewItem[] {
  return items.map((item) => ({
    ...item,
    included: true,
    quantity: formatDecimal(item.suggestedQuantity, locale, 10),
    remember: false,
  }));
}

// The editable list of inventory items a cook will use up. Included rows emit
// the hidden itemId/itemQuantity pairs that parseCookedRows reads server-side,
// so it must sit inside the <form> of whichever dialog owns it.
export function CookedIngredientsChecklist({
  dict,
  locale,
  items,
  onToggle,
  onQuantityChange,
  onRememberChange,
}: {
  dict: MealPlanningDict;
  locale: string;
  items: ReviewItem[];
  onToggle: (key: string) => void;
  onQuantityChange: (key: string, quantity: string) => void;
  /** Mark as cooked: offers "Remember: 1 dl = N pcs" on a row whose units
   * don't convert. Left out (Record prep), no row offers it. */
  onRememberChange?: (key: string, remember: boolean) => void;
}) {
  const unitLabel = useUnitLabel();
  return (
    <div className="flex max-h-64 flex-col gap-1 overflow-y-auto">
      {items.map((item) => (
        <div key={item.key} className="flex flex-col gap-1 rounded-md bg-muted px-2 py-1.5 text-sm max-sm:gap-2 pointer-coarse:gap-2">
          <label className="flex items-center gap-2 max-sm:min-h-11 pointer-coarse:min-h-11">
            <Checkbox
              checked={item.included}
              onChange={() => onToggle(item.key)}
            />
            <span className="min-w-0 flex-1 line-clamp-2 break-words sm:line-clamp-1" title={item.name}>
              {item.name}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">
              {format(dict.onHandQuantityLabel, {
                quantity: formatDecimal(item.onHandQuantity, locale, 10),
                unit: unitLabel(item.unit),
              })}
            </span>
          </label>
          <div className="pl-6">
            <CookedQuantityLine
              dict={dict}
              locale={locale}
              item={item}
              disabled={!item.included}
              onQuantityChange={(quantity) => onQuantityChange(item.key, quantity)}
              onRememberChange={onRememberChange && ((remember) => onRememberChange(item.key, remember))}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * One row's amount to take off: the quantity field in the item's unit, the
 * unit-mismatch note, and, when the recipe's unit doesn't convert and an
 * amount has been typed, "Remember: 1 dl = N pcs" (saved as the item's
 * conversion with the cook, so the next one converts on its own). Emits
 * the row's hidden fields while it's included. Shared by the checklist and
 * the cook dialog's "Not counted" rows once one is linked.
 */
export function CookedQuantityLine({
  dict,
  locale,
  item,
  disabled,
  onQuantityChange,
  onRememberChange,
}: {
  dict: MealPlanningDict;
  locale: string;
  item: ReviewItem;
  disabled: boolean;
  onQuantityChange: (quantity: string) => void;
  onRememberChange?: (remember: boolean) => void;
}) {
  const unitLabel = useUnitLabel();
  const factor =
    onRememberChange && item.rememberUnit ? rememberedFactor(item.quantity, item.requiredQuantity) : null;
  return (
    <div className="flex flex-col gap-1 max-sm:gap-2 pointer-coarse:gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <DecimalInput
          className="w-24"
          value={item.quantity}
          disabled={disabled}
          onChange={(e) => onQuantityChange(e.target.value)}
          aria-label={format(dict.cookedQuantityAriaLabel, { name: item.name })}
        />
        <span className="text-xs text-muted-foreground">{unitLabel(item.unit)}</span>
        {item.unitMismatch && (
          <span className="text-xs text-warning">
            {format(dict.cookedIngredientUnitMismatchNote, {
              quantity: formatDecimal(item.requiredQuantity, locale, 10),
              unit: unitLabel(item.requiredUnit, item.requiredQuantity),
            })}
          </span>
        )}
      </div>
      {factor !== null && item.rememberUnit && onRememberChange && (
        <label className="flex min-h-11 items-center gap-3 text-sm">
          <Checkbox
            checked={item.remember}
            disabled={disabled}
            onChange={(e) => onRememberChange(e.target.checked)}
          />
          {format(dict.cookedRememberConversion, {
            unit: unitLabel(item.rememberUnit, 1),
            amount: formatDecimal(factor, locale, 10),
            stockUnit: unitLabel(item.unit, factor),
          })}
        </label>
      )}
      {!disabled && (
        <>
          <input type="hidden" name="itemId" value={item.inventoryItemId} />
          <input type="hidden" name="itemQuantity" value={item.quantity} />
          {factor !== null && item.remember && item.rememberUnit && (
            <>
              <input type="hidden" name="rememberItemId" value={item.inventoryItemId} />
              <input type="hidden" name="rememberFromUnit" value={item.rememberUnit} />
              <input type="hidden" name="rememberFactor" value={factor} />
            </>
          )}
        </>
      )}
    </div>
  );
}
