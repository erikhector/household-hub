"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DecimalInput } from "@/components/shared/decimal-input";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ComboField } from "@/components/inventory/combo-field";
import { putAwayItemsAction, type PutAwayEntry } from "@/app/dashboard/shopping-list/purchase-actions";
import { showAutoAddedToast } from "@/components/shopping/auto-added-toast";
import { format, plural } from "@/lib/i18n/format";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { useUnitLabel } from "@/components/units-provider";
import { PendingLabel } from "@/components/ui/pending-label";
import { parseDecimal } from "@/lib/decimal-input";

export type PutAwayItem = {
  id: string;
  name: string;
  quantity: number;
  unit: string;
  /** null = not linked to inventory: put away still marks it done, but
   * there's no stock to add, so the stock fields are hidden. */
  inventoryItemId: string | null;
  estimatedPrice: number | null;
  /** The linked item's current location, shown as the field's placeholder
   * so leaving it blank visibly means "stays where it is". */
  location: string | null;
  /** The linked item's unit when the row's doesn't convert into it, else
   * null: the row then asks "1 pack of … is how many g?" before it can be
   * put away (see ShoppingListItemRow.stockUnit). */
  stockUnit: string | null;
};

type Choice = "putAway" | "later" | "notBought";

type RowState = {
  choice: Choice;
  quantity: string;
  expiresAt: string;
  location: string;
  /** The answer to the unit question, as typed. */
  perUnit: string;
};

function initialRows(items: PutAwayItem[]): Record<string, RowState> {
  return Object.fromEntries(
    items.map((item) => [
      item.id,
      { choice: "putAway", quantity: String(item.quantity), expiresAt: "", location: "", perUnit: "" },
    ]),
  );
}

/**
 * The "Put away" step of the two-phase shopping flow (see
 * putAwayItemsAction): one row per ticked-but-not-put-away item, pre-filled
 * with the list's quantity, where the person confirms what actually came
 * home before it's counted into inventory. Each row can be put away now
 * (optionally with a corrected quantity, a best-before date and a
 * location), left for later (a partial put-away — the row stays incoming),
 * or marked "didn't get it", which un-ticks it back onto the list.
 *
 * Controlled by the list page rather than a trigger of its own, because it
 * opens from three places: the "Put away (N)" button, "Done shopping" while
 * rows are still waiting (`finishing` — then confirming also completes the
 * list, and a second button finishes without putting anything away), and a
 * receipt applied in put-away mode. Row state is rebuilt every time it
 * opens, the adjust-state-during-render way the list page already uses.
 *
 * A row whose unit doesn't convert into its item's ("1 pack" of mince the
 * pantry counts in g) shows one question under it, open even while the row
 * is collapsed, because putting it away needs the answer: "1 pack of minced
 * beef is how many g?". The answer is saved as the item's conversion, so
 * it's asked once, ever, and the row is added in the item's unit. "Later"
 * skips it. If the server finds a row like that the page didn't know about
 * yet (`uncounted`), the dialog stays open with the rest put away, and the
 * refreshed rows ask.
 */
export function PutAwayDialog({
  open,
  onOpenChange,
  listId,
  items,
  finishing,
  pendingCount,
  carryOverListName,
  onFinish,
  numberFormat,
  locations,
  dict,
  autoAddDict,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  listId: string;
  items: PutAwayItem[];
  /** Opened from "Done shopping": offer finishing the list as well. */
  finishing: boolean;
  /** Unticked rows on the list already, before this dialog sends any back. */
  pendingCount: number;
  /** The list the unbought rows can move to (UX-80). */
  carryOverListName: string;
  /** Completes the list in one step (UX-80). `carryOver` is the state of the
   * "Move … to …" checkbox: whether rows still unbought, including the ones
   * this dialog just sent back as "didn't get it", move to the next list. */
  onFinish: (carryOver: boolean) => void;
  numberFormat: Intl.NumberFormat;
  locations: string[];
  dict: Dictionary["shoppingList"];
  autoAddDict: Dictionary["inventory"]["autoAdd"];
}) {
  const unitLabel = useUnitLabel();
  const t = dict.putAway;
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [carryOver, setCarryOver] = useState(true);
  const [rows, setRows] = useState(() => initialRows(items));
  // UX-81: rows open collapsed to one line, since the defaults are right for
  // most of a trip; "Edit" reveals the choice and the stock fields.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setRows(initialRows(items));
      setExpanded(new Set());
      setError(null);
      setCarryOver(true);
    }
  }

  // Items that arrived while the dialog was open (someone else ticked more)
  // get a default row rather than being silently left out.
  const rowFor = (item: PutAwayItem): RowState => rows[item.id] ?? initialRows([item])[item.id];

  function update(item: PutAwayItem, patch: Partial<RowState>) {
    setRows((prev) => ({ ...prev, [item.id]: { ...(prev[item.id] ?? initialRows([item])[item.id]), ...patch } }));
  }

  function toggleExpanded(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const putAwayCount = items.filter((item) => rowFor(item).choice === "putAway").length;
  const allPutAway = items.length > 0 && putAwayCount === items.length;
  // What the carry-over checkbox would move: the rows already pending plus
  // the ones marked "didn't get it" here.
  const notBoughtCount = items.filter((item) => rowFor(item).choice === "notBought").length;
  const movingCount = pendingCount + notBoughtCount;

  function submit(thenFinish: boolean) {
    const entries: PutAwayEntry[] = [];
    for (const item of items) {
      const row = rowFor(item);
      if (row.choice === "later") continue;
      if (row.choice === "notBought") {
        entries.push({ itemId: item.id, notBought: true });
        continue;
      }
      const quantity = parseDecimal(row.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        setError(format(t.quantityInvalid, { name: item.name }));
        return;
      }
      const asksUnit = item.inventoryItemId !== null && item.stockUnit !== null;
      const perUnit = asksUnit ? parseDecimal(row.perUnit) : undefined;
      if (perUnit !== undefined && (!Number.isFinite(perUnit) || perUnit <= 0)) {
        setError(unitQuestion(item, t.unitAnswerInvalid));
        return;
      }
      entries.push({
        itemId: item.id,
        quantity,
        ...(perUnit !== undefined ? { perUnit } : {}),
        ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
        ...(row.location.trim() ? { location: row.location.trim() } : {}),
      });
    }

    setError(null);
    startTransition(async () => {
      if (entries.length > 0) {
        const result = await putAwayItemsAction(listId, entries);
        if (result.error) {
          setError(result.error);
          return;
        }
        const putAway = result.putAway ?? 0;
        const notBought = result.notBought ?? 0;
        if (putAway > 0) toast.success(format(plural(putAway, t.doneToast), { count: putAway }));
        if (notBought > 0) toast.info(format(plural(notBought, t.notBoughtToast), { count: notBought }));
        showAutoAddedToast(result.autoAdded, autoAddDict);
        // Rows whose unit turned out not to convert were left waiting: stay
        // open so their questions (on the refreshed rows) can be answered.
        if (result.uncounted && result.uncounted.length > 0) {
          setError(t.unitQuestionsLeft);
          return;
        }
      }
      onOpenChange(false);
      if (thenFinish) onFinish(carryOver && movingCount > 0);
    });
  }

  // "1 pack of minced beef is how many g?", and the same placeholders for
  // its error.
  const unitQuestion = (item: PutAwayItem, template: string) =>
    format(template, { unit: unitLabel(item.unit, 1), name: item.name, stockUnit: unitLabel(item.stockUnit ?? "") });

  const confirmLabel = allPutAway
    ? t.confirmAll
    : putAwayCount > 0
      ? format(plural(putAwayCount, t.confirm), { count: putAwayCount })
      : t.save;

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{finishing ? t.finishTitle : t.title}</DialogTitle>
          <DialogDescription>{finishing ? t.finishDescription : t.description}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          {items.map((item) => {
            const row = rowFor(item);
            const linked = item.inventoryItemId !== null;
            const open = expanded.has(item.id);
            const asksUnit = linked && item.stockUnit !== null && row.choice === "putAway";
            return (
              <div key={item.id} className="flex flex-col gap-2 rounded-md border p-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <p className="min-w-0 flex-1 text-sm font-medium break-words">
                      {item.name}
                      <span className="ml-2 font-normal text-muted-foreground tabular-nums">
                        {format(t.rowQuantity, { quantity: row.quantity || String(item.quantity), unit: unitLabel(item.unit) })}
                      </span>
                      {item.estimatedPrice != null && (
                        <span className="ml-2 font-normal text-muted-foreground tabular-nums">
                          ≈ {numberFormat.format(item.estimatedPrice)}
                        </span>
                      )}
                      {row.choice !== "putAway" && (
                        <span className="ml-2 font-normal text-muted-foreground">· {t.options[row.choice]}</span>
                      )}
                    </p>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="shrink-0"
                      aria-expanded={open}
                      aria-label={format(t.editRowAriaLabel, { name: item.name })}
                      disabled={pending}
                      onClick={() => toggleExpanded(item.id)}
                    >
                      {t.editRow}
                    </Button>
                  </div>
                  {open && (
                    <div
                      role="radiogroup"
                      aria-label={format(t.optionAriaLabel, { name: item.name })}
                      className="flex w-fit shrink-0 gap-1 rounded-lg bg-muted p-1"
                    >
                      {(["putAway", "later", "notBought"] as const).map((choice) => (
                        <Button
                          key={choice}
                          type="button"
                          role="radio"
                          aria-checked={row.choice === choice}
                          variant={row.choice === choice ? "secondary" : "ghost"}
                          size="sm"
                          disabled={pending}
                          onClick={() => update(item, { choice })}
                        >
                          {t.options[choice]}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>

                {open && row.choice === "putAway" &&
                  (linked ? (
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-[6rem_1fr_1fr]">
                      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                        {format(t.quantityLabel, { unit: unitLabel(item.unit) })}
                        <DecimalInput
                          value={row.quantity}
                          disabled={pending}
                          onChange={(e) => update(item, { quantity: e.target.value })}
                          aria-label={format(t.quantityAriaLabel, { name: item.name })}
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                        {t.expiresLabel}
                        <Input
                          type="date"
                          value={row.expiresAt}
                          disabled={pending}
                          onChange={(e) => update(item, { expiresAt: e.target.value })}
                          aria-label={format(t.expiresAriaLabel, { name: item.name })}
                        />
                      </label>
                      <div className="col-span-2 flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-1">
                        <label htmlFor={`put-away-${item.id}-location`}>{t.locationLabel}</label>
                        <ComboField
                          id={`put-away-${item.id}-location`}
                          name="location"
                          items={locations}
                          value={row.location}
                          onValueChange={(value) => update(item, { location: value })}
                          placeholder={item.location ?? t.locationPlaceholder}
                          maxLength={120}
                          label={t.locationLabel}
                          dict={dict}
                        />
                      </div>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t.notLinkedHint}</p>
                  ))}

                {asksUnit && (
                  <div className="flex flex-col gap-1">
                    <label htmlFor={`put-away-${item.id}-per-unit`} className="text-sm">
                      {unitQuestion(item, t.unitQuestion)}
                    </label>
                    <div className="flex items-center gap-2">
                      <DecimalInput
                        id={`put-away-${item.id}-per-unit`}
                        className="w-28"
                        value={row.perUnit}
                        disabled={pending}
                        onChange={(e) => update(item, { perUnit: e.target.value })}
                        aria-describedby={`put-away-${item.id}-per-unit-hint`}
                      />
                      <span className="text-sm text-muted-foreground">{unitLabel(item.stockUnit ?? "")}</span>
                    </div>
                    <p id={`put-away-${item.id}-per-unit-hint`} className="text-sm text-muted-foreground">
                      {format(t.unitQuestionHint, { name: item.name })}
                    </p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {finishing && movingCount > 0 && (
          <label className="flex min-h-11 items-center gap-3 text-sm">
            <Checkbox checked={carryOver} disabled={pending} onChange={(e) => setCarryOver(e.target.checked)} />
            {format(plural(movingCount, dict.carryOver.label), { count: movingCount, list: carryOverListName })}
          </label>
        )}
        {error && <p className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          {finishing ? (
            // Finishing without putting away is allowed, not lost: the rows
            // stay ticked on the completed list, still count as on their
            // way, and the "Put away" button and the reminder still find
            // them there.
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => {
                onOpenChange(false);
                // "Didn't get it" choices aren't applied on this path, so
                // only the rows already pending can move.
                onFinish(carryOver && pendingCount > 0);
              }}
            >
              {t.finishLater}
            </Button>
          ) : (
            <Button type="button" variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
              {t.cancel}
            </Button>
          )}
          <Button type="button" disabled={pending} onClick={() => submit(finishing)}>
            <PendingLabel pending={pending} busy={t.confirming} idle={finishing ? t.finishConfirm : confirmLabel} />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
