"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  type DialogHandle,
} from "@/components/ui/dialog";
import { ComboField, type ComboFieldDict } from "@/components/inventory/combo-field";
import { changeItemUnitAction } from "@/app/dashboard/inventory/items/actions";
import { planUnitChange, suggestedUnitChangeFactor, type UnitChangeItem } from "@/lib/inventory/item-units";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { format, formatDecimal } from "@/lib/i18n/format";
import { useUnitLabel } from "@/components/units-provider";
import { PendingLabel } from "@/components/ui/pending-label";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { DialogFormError, useDialogFormAction } from "@/components/shared/use-dialog-form-action";
import { useRequiredFields } from "@/components/shared/use-required-fields";

type ItemPageDict = Dictionary["inventory"]["itemPage"];

// "Change unit…" (MATCH-6, design §6.1): the one place stock is converted
// between units. The factor starts from the generic table or a saved
// conversion (suggestedUnitChangeFactor), and the before/after preview is
// the same planUnitChange the Server Action applies.
export function ChangeUnitDialog({
  item,
  units,
  locale,
  dict,
  requestFailed,
  comboDict,
  handle,
}: {
  item: UnitChangeItem & { id: string };
  units: string[];
  // The before/after preview reads in the viewer's decimal mark (UX-187):
  // "0,5 st → 1000 g" in Swedish.
  locale: string;
  dict: ItemPageDict;
  /** `errors.requestFailed`, for a request that never arrives (UX-231). */
  requestFailed: string;
  comboDict: ComboFieldDict;
  // Opened by the item page's "Change unit…" button (LazyChangeUnit), which
  // stays in the page's own chunk so this dialog loads on first use (PERF-26).
  handle: DialogHandle;
}) {
  const unitLabel = useUnitLabel();
  const copy = dict.changeUnitDialog;
  const [open, setOpen] = useState(false);
  const [unit, setUnit] = useState("");
  const [factor, setFactor] = useState("");
  // Whether the factor is still the suggestion (or empty), so a changed
  // unit may replace it without overwriting a typed number.
  const [factorSuggested, setFactorSuggested] = useState(true);
  const { state: result, formAction, pending, clearError } = useDialogFormAction(changeItemUnitAction, {
    open,
    failedMessage: requestFailed,
    onSaved: () => setOpen(false),
  });

  // UX-183b: an empty unit or factor is worded under its field in the page's
  // language (`noValidate`) rather than by the browser's own bubble. The
  // submit button used to be disabled until both were filled in, which left
  // nothing to say why; it is only disabled while saving now.
  const req = useRequiredFields();

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      req.clear();
      clearError();
      setUnit("");
      setFactor("");
      setFactorSuggested(true);
    }
  };

  const handleUnitChange = (next: string) => {
    setUnit(next);
    if (factorSuggested) {
      const suggested = suggestedUnitChangeFactor(item.unit, next, item.conversions);
      // In the viewer's decimal mark too; the field and the action read a
      // comma or a point.
      setFactor(suggested === null ? "" : formatDecimal(suggested, locale, 10));
    }
  };

  const typedFactor = Number(factor.trim().replace(",", "."));
  const outcome = unit.trim() && factor.trim() ? planUnitChange(item, unit, typedFactor) : null;
  const plan = outcome && "plan" in outcome ? outcome.plan : null;
  const problem = outcome && "problem" in outcome ? dict.errors[outcome.problem] : null;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    if (
      req.check(event, [
        { name: "unit", id: "change-unit-unit", message: dict.errors.emptyUnit },
        { name: "factor", id: "change-unit-factor", message: dict.errors.factor },
      ])
    ) {
      return;
    }
    // Both are filled in but the numbers don't make a plan (the alert below
    // says why): keep the input and put focus on the factor.
    if (plan === null) {
      event.preventDefault();
      document.getElementById("change-unit-factor")?.focus();
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} handle={handle}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{format(copy.description, { unit: unitLabel(item.unit) })}</DialogDescription>
        </DialogHeader>
        <form action={formAction} onSubmit={handleSubmit} onInput={req.onInput} noValidate className="flex flex-col gap-4">
          <input type="hidden" name="itemId" value={item.id} />
          <div className="flex flex-col gap-2">
            <Label htmlFor="change-unit-unit">{copy.newUnitLabel}</Label>
            <ComboField
              id="change-unit-unit"
              name="unit"
              items={units.filter((candidate) => candidate !== item.unit)}
              value={unit}
              onValueChange={(next) => {
                req.clearField("unit");
                handleUnitChange(next);
              }}
              maxLength={20}
              label={copy.newUnitLabel}
              dict={comboDict}
              invalid={Boolean(req.messageFor("unit"))}
              describedBy={req.messageFor("unit") ? fieldErrorId("change-unit-unit") : undefined}
            />
            <FieldError fieldId="change-unit-unit">{req.messageFor("unit")}</FieldError>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="change-unit-factor">
              {format(copy.factorLabel, { from: unitLabel(item.unit), to: unit.trim() ? unitLabel(unit.trim()) : "…" })}
            </Label>
            <Input
              autoComplete="off"
              enterKeyHint="done"
              id="change-unit-factor"
              name="factor"
              type="text"
              inputMode="decimal"
              className="w-32"
              value={factor}
              onChange={(event) => {
                setFactor(event.target.value);
                setFactorSuggested(event.target.value.trim() === "");
              }}
              aria-invalid={problem !== null || Boolean(req.messageFor("factor")) ? true : undefined}
              aria-describedby={req.messageFor("factor") ? fieldErrorId("change-unit-factor") : undefined}
              required
            />
            <FieldError fieldId="change-unit-factor">{req.messageFor("factor")}</FieldError>
          </div>
          {plan && (
            <ul className="flex flex-col gap-1 rounded-md bg-muted/50 p-3 text-sm" aria-live="polite">
              <li>
                {format(copy.stock, {
                  before: `${formatDecimal(item.quantity, locale, 10)} ${unitLabel(item.unit)}`,
                  after: `${formatDecimal(plan.quantity, locale, 10)} ${unitLabel(plan.unit)}`,
                })}
              </li>
              <li>
                {format(copy.threshold, {
                  before: `${formatDecimal(item.lowStockThreshold, locale, 10)} ${unitLabel(item.unit)}`,
                  after: `${formatDecimal(plan.lowStockThreshold, locale, 10)} ${unitLabel(plan.unit)}`,
                })}
              </li>
            </ul>
          )}
          <DialogFormError state={result} />
          {!result.error && problem && (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              {copy.cancel}
            </Button>
            <Button type="submit" disabled={pending}>
              <PendingLabel pending={pending} busy={copy.saving} idle={copy.save} />
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
