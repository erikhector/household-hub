"use client";

import { useState } from "react";
import { Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { format } from "@/lib/i18n/format";
import { quantityPresets, quantityStep } from "@/lib/inventory/quantity-step";
import { applyRowQuantityChange, type RowQuantityChange } from "@/lib/shopping/row-quantity-step";
import { isDefaultAmount } from "@/lib/shopping-list-text";
import { cn } from "@/lib/utils";
import type { ShoppingListDict } from "@/components/shopping/shopping-list-types";

/**
 * An unbought row's amount, changed in place instead of through the edit
 * dialog ("Too many dialogs for small edits"). The same interaction as the
 * inventory row's QuantityStepper: −/+ move by a step that suits the unit
 * (50 g, 0.25 l, 1 pcs) and tapping the amount opens a small sheet. Every
 * tap applies at once through `onChange` (the row's optimistic transition);
 * there is no Save.
 *
 * On a desktop the row shows − amount +. On a phone only the amount shows
 * (as a 44 px target): a 412 px shopping-mode row has room for the name,
 * one more control and the ⋯ on its line (UX-79), not three. The sheet it
 * opens has the same −/+ at full size, plus chips that set a usual amount
 * in one tap.
 *
 * − stops at the last step above zero rather than offering to remove the
 * row: one slip too many on a phone in a shop would otherwise delete the
 * item. Removing stays the row's delete (with Undo).
 */
export function RowQuantityStepper({
  name,
  quantity,
  unit,
  formatAmount,
  large,
  disabled,
  onChange,
  dict,
}: {
  name: string;
  quantity: number;
  unit: string;
  /** 2 → "2 l", in the viewer's locale and the row's unit label. */
  formatAmount: (quantity: number) => string;
  /** Shopping mode's large row: the amount reads at the name's size. */
  large: boolean;
  disabled: boolean;
  onChange: (change: RowQuantityChange) => void;
  dict: ShoppingListDict["rowQuantity"];
}) {
  const [open, setOpen] = useState(false);
  const step = quantityStep(unit);
  const canDecrease = applyRowQuantityChange(quantity, { by: -step }) > 0;
  const amountText = formatAmount(quantity);
  // The row reads "Milk  × 2 l" as it did before the amount became a
  // control. The default 1 pcs, which the label leaves out (UX-86), is a
  // muted "× 1" so the row still has something to tap.
  const isDefault = isDefaultAmount(quantity, unit);
  return (
    <div className="flex shrink-0 items-center gap-1 pointer-coarse:gap-2">
      <Button
        variant="ghost"
        size="icon"
        className="size-7 text-muted-foreground max-sm:hidden"
        disabled={disabled || !canDecrease}
        aria-label={format(dict.decreaseAriaLabel, { name })}
        title={format(dict.decreaseAriaLabel, { name })}
        onClick={() => onChange({ by: -step })}
      >
        <Minus className="size-3.5" />
      </Button>
      <button
        type="button"
        className={cn(
          "touch-target max-w-28 shrink-0 justify-center truncate rounded px-1 tabular-nums underline-offset-2 hover:underline",
          large ? "text-base max-sm:text-lg pointer-coarse:text-lg" : "text-sm",
          isDefault && "text-muted-foreground",
        )}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-label={format(dict.openAriaLabel, { name, amount: amountText })}
        title={amountText}
        onClick={() => setOpen(true)}
      >
        {isDefault ? "× 1" : `× ${amountText}`}
      </button>
      <Button
        variant="ghost"
        size="icon"
        className="size-7 text-muted-foreground max-sm:hidden"
        disabled={disabled}
        aria-label={format(dict.increaseAriaLabel, { name })}
        title={format(dict.increaseAriaLabel, { name })}
        onClick={() => onChange({ by: step })}
      >
        <Plus className="size-3.5" />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{name}</DialogTitle>
            <DialogDescription>{dict.sheetDescription}</DialogDescription>
          </DialogHeader>
          <div className="flex items-center justify-center gap-4">
            <Button
              type="button"
              variant="outline"
              size="icon-lg"
              disabled={!canDecrease}
              aria-label={format(dict.decreaseAriaLabel, { name })}
              onClick={() => onChange({ by: -step })}
            >
              <Minus />
            </Button>
            {/* Read out as it changes, so a screen-reader user hears each
                tap land without leaving the stepper. */}
            <output aria-live="polite" className="min-w-24 text-center text-2xl font-semibold tabular-nums">
              {amountText}
            </output>
            <Button
              type="button"
              variant="outline"
              size="icon-lg"
              aria-label={format(dict.increaseAriaLabel, { name })}
              onClick={() => onChange({ by: step })}
            >
              <Plus />
            </Button>
          </div>
          <div className="flex flex-wrap justify-center gap-2" role="group" aria-label={dict.presetsLabel}>
            {quantityPresets(unit).map((amount) => (
              <Button
                key={amount}
                type="button"
                variant={amount === quantity ? "default" : "secondary"}
                aria-pressed={amount === quantity}
                onClick={() => onChange({ to: amount })}
              >
                {formatAmount(amount)}
              </Button>
            ))}
          </div>
          <DialogFooter>
            <Button type="button" onClick={() => setOpen(false)}>
              {dict.done}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
