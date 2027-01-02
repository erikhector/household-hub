"use client";

import { useMemo, useRef, useState, useTransition, type FormEvent } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { DecimalInput } from "@/components/shared/decimal-input";
import { Label } from "@/components/ui/label";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  type DialogHandle,
} from "@/components/ui/dialog";
import { ComboField } from "@/components/inventory/combo-field";
import { toast } from "sonner";
import {
  adjustQuantityAction,
  createInventoryItemAction,
  updateInventoryItemAction,
} from "@/app/dashboard/inventory/actions";
import { amountInExistingUnit, findDuplicateOfName } from "@/lib/inventory/duplicates";
import { formatQuantity } from "@/lib/format-quantity";
import { useUnitLabel } from "@/components/units-provider";
import { showAutoAddedToast } from "@/components/shopping/auto-added-toast";
import { BarcodeScannerButton, ScannedBarcodeNote, type BarcodeScanResult } from "@/components/shared/barcode-scanner";
import { guardRequest } from "@/components/shared/guard-request";
import { DialogFormError, useDialogFormAction, useNextEntry, useOpenSession } from "@/components/shared/use-dialog-form-action";
import { useKeptFormValues } from "@/components/shared/use-kept-form-values";
import type { HouseholdMemberOption, InventoryItemRow } from "@/components/inventory/inventory-table-utils";
import type { ActionState } from "@/lib/actions/auth";
import type { Dictionary, Locale } from "@/lib/i18n/get-dictionary";
import { format, plural } from "@/lib/i18n/format";
import { PendingLabel } from "@/components/ui/pending-label";
import { defaultLowStockThreshold } from "@/lib/units";
import { parseDecimal } from "@/lib/decimal-input";

export function ItemFormDialog({
  mode,
  item,
  categories,
  locations,
  units,
  members = [],
  locale,
  dict,
  barcodeDict,
  handle,
  aiCategoryFallbackEnabled = false,
  existingItems,
}: {
  mode: "create" | "edit";
  item?: InventoryItemRow;
  categories: string[];
  locations: string[];
  units: string[];
  /** Only needed in edit mode, to resolve `item.updatedByUserId` to a name
   * for the "last updated by" line below. */
  members?: HouseholdMemberOption[];
  locale?: Locale;
  dict: Dictionary["inventory"];
  barcodeDict: Dictionary["barcodeScanner"];
  // Opened through this handle by a trigger that stays in the page's own chunk, so
  // this dialog loads on first use (PERF-26, ui/lazy-dialog.tsx).
  handle: DialogHandle;
  /** AUTO-2b(a): whether a Gemini/Anthropic key is configured, so the
   * create-mode category hint can disclose the AI fallback — never shown
   * on a deployment where it can't actually run (see AiShelfScanDialog's
   * own "configured" prop for the same gating pattern). */
  aiCategoryFallbackEnabled?: boolean;
  /** UX-126: create mode only. The pantry's names and stock, so a typed name
   * that matches one shows "already in your pantry" with an add-to-it
   * button. Left out where the list isn't at hand (the empty state has no
   * items to match anyway). */
  existingItems?: { id: string; name: string; quantity: number; unit: string }[];
}) {
  const [open, setOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const unitLabel = useUnitLabel();
  const [addingToExisting, startAddToExisting] = useTransition();
  const [existingError, setExistingError] = useState<ActionState>({});
  // The "Add to existing" on its way for the name in the field; null once that
  // name changes. Its answer then belongs to something no longer on screen.
  const existingAttempt = useRef<object | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [name, setNameValue] = useState(item?.name ?? "");
  // Every change of the name goes through here. An "Add to existing" error is
  // about the old name, and its line takes focus when it appears, so left
  // behind it would pull focus out of Name as soon as the name matches again.
  const setName = (next: string) => {
    setNameValue(next);
    setExistingError({});
    existingAttempt.current = null;
  };
  const [category, setCategory] = useState(item?.category ?? "");
  const [location, setLocation] = useState(item?.location ?? "");
  const [unit, setUnit] = useState(item?.unit ?? "pcs");
  // AUTO-7: -1 is Grocy's "never expires" convention (see
  // shelf-life.ts) — checking this hides/disables the date field and
  // permanently opts the item out of both manual and estimated expiry
  // tracking, for things like salt or rice that never meaningfully expire.
  const [neverExpires, setNeverExpires] = useState(item?.shelfLifeDays === -1);
  const [scannedBarcode, setScannedBarcode] = useState<string | null>(null);
  // Tracks which of the two submit buttons was pressed, and how many items
  // have gone in via "save & add another" so far this time the dialog is
  // open — set on click (below), read once the action settles.
  const keepOpenRef = useRef(false);
  const [sessionAddedCount, setSessionAddedCount] = useState(0);
  // UX-13: an error keeps the numbers and dates the user typed. It also
  // makes "save & add another" keep quantity and threshold as its comment
  // below promises — the form reset after a success used to put them back.
  const kept = useKeptFormValues(["quantity", "lowStockThreshold", "expiresAt", "useWithinDaysOpened"]);

  // UX-183: a missing name or quantity is worded here, in the page's
  // language and under the field, instead of by the browser's own bubble
  // (`noValidate` on the form). Cleared as soon as the field is edited.
  const [clientErrors, setClientErrors] = useState<{ name?: string; quantity?: string }>({});
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    const data = new FormData(event.currentTarget);
    const found: { name?: string; quantity?: string } = {};
    if (!String(data.get("name") ?? "").trim()) found.name = dict.nameRequired;
    const typedQuantity = String(data.get("quantity") ?? "").trim();
    if (typedQuantity === "" || !Number.isFinite(parseDecimal(typedQuantity))) found.quantity = dict.quantityRequired;
    setClientErrors(found);
    if (found.name || found.quantity) {
      // Stops React running the form action, so nothing typed is reset.
      event.preventDefault();
      document.getElementById(found.name ? "name" : "quantity")?.focus();
      return;
    }
    kept.onSubmit(event);
  }

  const lowStockDefault =
    kept.values.lowStockThreshold ??
    (item ? String(item.lowStockThreshold) : defaultLowStockThreshold(unit));

  // UX-128: stock (or saved conversions, which only the action can see) ties
  // the unit to the item page's "Change unit…".
  const unitLocked = mode === "edit" && !!item && item.quantity > 0;

  const save = async (prevState: ActionState, formData: FormData): Promise<ActionState> => {
    if (mode === "create") return createInventoryItemAction(prevState, formData);
    const result = await updateInventoryItemAction(prevState, formData);
    // Only the edit form can lower an existing item's quantity, so only it
    // ever comes back with an AUTO-8 auto-add to offer Undo for.
    if (!result.error) showAutoAddedToast(result.autoAdded, dict.autoAdd);
    return result;
  };
  const startNextEntry = useNextEntry(() => nameInputRef.current?.focus());
  const { state, formAction, pending, clearError } = useDialogFormAction(save, {
    open,
    // UX-231: a retried edit saves the same values again, a retried add could
    // be a second item.
    failedMessage: mode === "create" ? dict.saveUnconfirmed : dict.saveFailedToast,
    onSaved: () => {
      if (!keepOpenRef.current) {
        setOpen(false);
        return;
      }
      // Category/location/unit/quantity/threshold stay exactly as they are —
      // most bulk sessions are one category/location at a time (a whole
      // pantry shelf, a drawer of tools), so re-picking them per item is the
      // cost this button exists to remove. Only the name (and any scanned
      // barcode note) resets, and focus goes back to it immediately.
      // Expiry and use-within belong to the item just saved, so they go
      // back to blank (which also lets AUTO-7 estimate the next item's
      // expiry); only quantity and threshold carry over.
      startNextEntry(() => {
        kept.keep(["quantity", "lowStockThreshold"]);
        setName("");
        setScannedBarcode(null);
        setSessionAddedCount((count) => count + 1);
      });
    },
  });
  const session = useOpenSession(open);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setName(item?.name ?? "");
      setCategory(item?.category ?? "");
      setLocation(item?.location ?? "");
      setUnit(item?.unit ?? "pcs");
      setNeverExpires(item?.shelfLifeDays === -1);
      setScannedBarcode(null);
      setSessionAddedCount(0);
      setClientErrors({});
      kept.reset();
      clearError();
    }
  };

  const handleScanResult = ({ barcode, name: scannedName, category: scannedCategory }: BarcodeScanResult) => {
    setScannedBarcode(barcode);
    if (scannedName) setName(scannedName);
    // Only fills a blank field — a category the user already picked (or kept
    // from the previous "add another") wins over the product database's.
    if (scannedCategory) setCategory((current) => current || scannedCategory);
  };

  const unitRefused = state.errorField === "unit";

  // UX-126: the same check as the catalog's duplicates filter, run on the
  // name as it is typed (or filled in by a barcode scan).
  const duplicate = useMemo(
    () => (mode === "create" && existingItems ? findDuplicateOfName(name, existingItems) : null),
    [mode, existingItems, name],
  );

  // "I bought more butter": adds the form's quantity to the match instead of
  // creating a second item. The amount is read from the form (it is an
  // uncontrolled field) at click time.
  const unitsDiffer = !!duplicate && amountInExistingUnit(1, unit, duplicate.unit) === null;
  const addToExisting = () => {
    if (!duplicate) return;
    const typed = parseDecimal(String(new FormData(formRef.current ?? undefined).get("quantity") ?? ""));
    // The form's unit may differ from the match's ("2 kg" onto an item kept
    // in g): convert into the item's unit, since the delta is applied in it.
    const amount = amountInExistingUnit(typed, unit, duplicate.unit);
    if (amount === null) return;
    if (!Number.isFinite(amount) || amount <= 0) {
      setExistingError({ error: format(dict.duplicateAmountInvalid, { name: duplicate.name }) });
      return;
    }
    setExistingError({});
    const attempt = {};
    existingAttempt.current = attempt;
    const sentFrom = session.current;
    startAddToExisting(async () => {
      const result = await guardRequest(() => adjustQuantityAction(duplicate.id, amount), {
        error: dict.saveUnconfirmed,
      });
      // Closed, or on to another name since: a failure is a toast, and what is
      // being typed now stays open.
      const stillShown = session.current === sentFrom && existingAttempt.current === attempt;
      if (result.error) {
        if (stillShown) setExistingError({ error: result.error });
        else toast.error(result.error);
        return;
      }
      toast.success(
        format(dict.duplicateAdded, {
          amount: `${formatQuantity(amount)} ${unitLabel(duplicate.unit)}`,
          name: duplicate.name,
        }),
      );
      if (stillShown) setOpen(false);
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} handle={handle} longForm>
      <DialogContent
        initialFocus={nameInputRef}
      >
        <DialogHeader>
          <DialogTitle>{mode === "create" ? dict.addDialogTitle : dict.editDialogTitle}</DialogTitle>
        </DialogHeader>
        {mode === "edit" && item && locale && (
          <p className="-mt-2 text-xs text-muted-foreground">
            {(() => {
              const dateLabel = new Intl.DateTimeFormat(locale, {
                day: "numeric",
                month: "short",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              }).format(item.updatedAt);
              const updaterName = members.find((m) => m.userId === item.updatedByUserId)?.displayName;
              return updaterName
                ? format(dict.lastUpdatedWithUser, { date: dateLabel, name: updaterName })
                : format(dict.lastUpdatedNoUser, { date: dateLabel });
            })()}
          </p>
        )}
        <form
          ref={formRef}
          action={formAction}
          onSubmit={onSubmit}
          // React resets the form after a failed save too, which would untick
          // "Doesn't expire" while its state still says ticked, so a retry
          // would save an expiry (UX-231). A saved one still resets, for "save
          // & add another".
          onReset={(event) => {
            if (state.error) event.preventDefault();
          }}
          noValidate
          className="flex flex-col gap-4"
        >
          {mode === "edit" && item && <input type="hidden" name="itemId" value={item.id} />}
          {/* Remembered on the new item (AUTO-6) so the next scan of this
              product resolves straight to it — see createInventoryItemAction. */}
          {mode === "create" && scannedBarcode && <input type="hidden" name="barcode" value={scannedBarcode} />}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="name">{dict.nameLabel}</Label>
              {mode === "create" && (
                <BarcodeScannerButton dict={barcodeDict} onResult={handleScanResult} size="xs" />
              )}
            </div>
            <Input
              autoComplete="off"
              ref={nameInputRef}
              id="name"
              name="name"
              maxLength={120}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setClientErrors((c) => (c.name ? { ...c, name: undefined } : c));
              }}
              aria-invalid={clientErrors.name ? true : undefined}
              aria-describedby={clientErrors.name ? fieldErrorId("name") : undefined}
            />
            <FieldError fieldId="name">{clientErrors.name}</FieldError>
            {duplicate && (
              <div role="status" className="flex flex-col gap-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
                <p>
                  {format(dict.duplicateWarning, {
                    name: duplicate.name,
                    stock: `${formatQuantity(duplicate.quantity)} ${unitLabel(duplicate.unit)}`,
                  })}
                </p>
                <DialogFormError state={existingError} />
                {unitsDiffer ? (
                  <p className="text-muted-foreground">
                    {format(dict.duplicateUnitsDiffer, {
                      name: duplicate.name,
                      stockUnit: unitLabel(duplicate.unit),
                      formUnit: unitLabel(unit),
                    })}
                  </p>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-fit"
                    disabled={addingToExisting || pending}
                    onClick={addToExisting}
                  >
                    <PendingLabel
                      pending={addingToExisting}
                      busy={dict.duplicateAdding}
                      idle={dict.duplicateAddToExisting}
                    />
                  </Button>
                )}
              </div>
            )}
            {mode === "create" && scannedBarcode && (
              <div className="flex flex-col gap-0.5">
                <ScannedBarcodeNote barcode={scannedBarcode} dict={barcodeDict} />
                {!name && <p className="text-xs text-muted-foreground">{barcodeDict.notFound}</p>}
              </div>
            )}
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-2">
              <Label htmlFor="category">{dict.categoryLabel}</Label>
              <ComboField
                id="category"
                name="category"
                items={categories}
                value={category}
                onValueChange={setCategory}
                placeholder={dict.categoryPlaceholder}
                maxLength={60}
                label={dict.categoryLabel}
                dict={dict}
              />
              {mode === "create" && (
                <p className="text-xs text-muted-foreground">
                  {dict.categoryHint} {aiCategoryFallbackEnabled && dict.categoryHintAi}
                </p>
              )}
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="location">{dict.locationLabel}</Label>
              <ComboField
                id="location"
                name="location"
                items={locations}
                value={location}
                onValueChange={setLocation}
                placeholder={dict.locationPlaceholder}
                maxLength={120}
                label={dict.locationLabel}
                dict={dict}
              />
            </div>
          </div>
          {/* Phones: a short quantity column beside a unit that takes the
              rest of the row; "running low below" wraps under quantity. Three
              equal columns left the unit combobox 5 px of text. */}
          <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-3 sm:grid-cols-3">
            <div className="flex flex-col gap-2">
              <Label htmlFor="quantity">{dict.quantityLabel}</Label>
              <DecimalInput
                id="quantity"
                name="quantity"
                defaultValue={kept.values.quantity ?? item?.quantity ?? 1}
                onChange={() => setClientErrors((c) => (c.quantity ? { ...c, quantity: undefined } : c))}
                aria-invalid={clientErrors.quantity ? true : undefined}
                aria-describedby={clientErrors.quantity ? fieldErrorId("quantity") : undefined}
              />
              <FieldError fieldId="quantity">{clientErrors.quantity}</FieldError>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="unit">{dict.unitLabel}</Label>
              {/* UX-128: with stock the unit can't be edited here (the action
                  refuses), so it is read-only instead of a field that looks
                  editable and fails on Save. A read-only input still posts
                  its value, so the action sees the unchanged unit. */}
              {unitLocked ? (
                <Input
                  id="unit"
                  name="unit"
                  value={unit}
                  readOnly
                  aria-describedby="unit-note"
                  className="bg-muted text-muted-foreground"
                />
              ) : (
                <ComboField
                  id="unit"
                  name="unit"
                  items={units}
                  browseOnTap
                  value={unit}
                  onValueChange={setUnit}
                  placeholder={dict.unitPlaceholder}
                  maxLength={20}
                  label={dict.unitLabel}
                  dict={dict}
                />
              )}
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="lowStockThreshold">{dict.runningLowBelowLabel}</Label>
              {/* UX-120: the default follows the unit (1 for pieces, empty for
                  g/ml). The key remounts the field when that default changes,
                  so choosing a unit after opening the form updates it; a
                  kept or saved value pins the key and is never replaced.
                  Empty is allowed: the action reads it as 0, "only warn
                  when out". */}
              <DecimalInput
                key={lowStockDefault}
                id="lowStockThreshold"
                name="lowStockThreshold"
                defaultValue={lowStockDefault}
              />
            </div>
          </div>
          {/* MATCH-6: changing the unit of an item with stock or saved
              conversions happens on its page ("Change unit…"), which is
              also where its conversions and recipes are. */}
          {mode === "edit" && item && (
            <div id="unit-note" className="-mt-2 flex flex-col gap-1">
              {/* UX-128: the refusal sits right under the unit field, not at
                  the foot of the form, and scrolls into view there. */}
              {unitRefused && <DialogFormError state={state} />}
              <Link
                href={`/dashboard/inventory/items/${item.id}`}
                className="touch-target w-fit text-xs text-primary underline-offset-4 hover:underline"
              >
                {unitLocked || unitRefused ? dict.itemPage.changeUnit : dict.unitsAndDetailsLink}
              </Link>
            </div>
          )}
          <div className="flex flex-col gap-2">
            <Label htmlFor="expiresAt">{dict.expiresAtLabel}</Label>
            <Input
              id="expiresAt"
              name="expiresAt"
              type="date"
              disabled={neverExpires}
              // Left in place (not cleared) while disabled — unchecking
              // "doesn't expire" shouldn't lose whatever date was there, and
              // a disabled input's value isn't submitted anyway.
              defaultValue={
                kept.values.expiresAt ?? (item?.expiresAt ? item.expiresAt.toISOString().slice(0, 10) : "")
              }
            />
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                name="neverExpires"
                checked={neverExpires}
                onChange={(e) => setNeverExpires(e.target.checked)}
              />
              {dict.neverExpiresLabel}
            </label>
          </div>
          {/* GAP-28: optional, blank = not tracked. Disabled alongside the
              date for a "doesn't expire" item, which the action also saves
              as null — an opened clock makes no sense on salt. */}
          <div className="flex flex-col gap-2">
            <Label htmlFor="useWithinDaysOpened">{dict.useWithinDaysOpenedLabel}</Label>
            <Input
              id="useWithinDaysOpened"
              name="useWithinDaysOpened"
              type="number"
              min={1}
              step={1}
              inputMode="numeric"
              disabled={neverExpires}
              defaultValue={kept.values.useWithinDaysOpened ?? item?.useWithinDaysOpened ?? ""}
            />
            <p className="text-xs text-muted-foreground">{dict.useWithinDaysOpenedHint}</p>
          </div>
          {!unitRefused && <DialogFormError state={state} />}
          {sessionAddedCount > 0 && (
            <p className="text-xs text-muted-foreground">
              {format(plural(sessionAddedCount, dict.sessionAddedCount), { count: sessionAddedCount })}
            </p>
          )}
          <DialogFooter>
            {mode === "create" && (
              <Button
                type="submit"
                variant="outline"
                disabled={pending}
                onClick={() => {
                  keepOpenRef.current = true;
                }}
              >
                <PendingLabel pending={pending} busy={dict.adding} idle={dict.saveAndAddAnother} />
              </Button>
            )}
            <Button
              type="submit"
              disabled={pending}
              onClick={() => {
                keepOpenRef.current = false;
              }}
            >
              {pending
                ? mode === "create"
                  ? dict.adding
                  : dict.saving
                : mode === "create"
                  ? dict.addItem
                  : dict.save}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
