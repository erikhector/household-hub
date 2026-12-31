"use client";

import { useMemo, useState, useTransition } from "react";
import { toast } from "sonner";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DecimalInput } from "@/components/shared/decimal-input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  type DialogHandle,
} from "@/components/ui/dialog";
import { ComboField, type ComboFieldDict } from "@/components/inventory/combo-field";
import { ItemCombobox } from "@/components/inventory/item-combobox";
import { BarcodeScannerButton, ScannedBarcodeNote, type BarcodeScanResult } from "@/components/shared/barcode-scanner";
import { guardRequest } from "@/components/shared/guard-request";
import { undoToastAction } from "@/components/shared/undo-toast-action";
import { DialogFormError, useDialogError, useDialogFormAction } from "@/components/shared/use-dialog-form-action";
import { useKeptFormValues } from "@/components/shared/use-kept-form-values";
import { ACTIVE_MODE_CLASS } from "@/components/shopping/active-mode-class";
import { findInventoryMatches } from "@/lib/item-matching";
import { format, formatDecimal } from "@/lib/i18n/format";
import {
  addAdHocItemAction,
  createInventoryItemFromShoppingListItemAction,
  linkShoppingListItemAction,
  unlinkShoppingListItemAction,
  updateShoppingListItemAction,
} from "@/app/dashboard/shopping-list/item-actions";
import type { ActionState } from "@/lib/actions/auth";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { normalizeDecimal } from "@/lib/decimal-input";

type InventoryItemOption = { id: string; name: string; category: string; unit?: string };

type EditableShoppingItem = {
  id: string;
  name: string;
  quantity: number;
  unit: string;
  inventoryItemId: string | null;
  note: string | null;
  urgent: boolean;
  purchased: boolean;
};

type ShoppingListDict = Dictionary["shoppingList"];

// Only the strings the dialog reads, so a page that opens it away from the
// list (Home's "Add to list", UX-HOME-3) sends these, not the whole
// shopping-list dictionary.
export type ShoppingItemFormDialogDict = Pick<
  ShoppingListDict,
  | "add"
  | "addItem"
  | "addItemDialogTitle"
  | "addItemNamePlaceholder"
  | "addItemQuantityAriaLabel"
  | "addItemUnitPlaceholder"
  | "addUnconfirmed"
  | "saveFailedToast"
  | "adding"
  | "autoLinkedName"
  | "autoLinkedGuess"
  | "autoLinkedChange"
  | "needsMappingToast"
  | "editItem"
> &
  ComboFieldDict;

/**
 * One component for both creating a new shopping-list item (the "+" button
 * next to the list, see docs/archive/UX_CONSISTENCY_BACKLOG.md item G) and editing an
 * existing one (the pencil icon / "Match item" badge on each row) — merged
 * per item H of that same backlog, which previously lived as two
 * independently written components (AddItemForm/AddItemDialog and
 * EditShoppingItemDialog) that could drift out of sync with each other.
 *
 * Follows ItemFormDialog's (src/components/inventory/add-item-dialog.tsx)
 * `mode`-prop shape, but — unlike Inventory/Recipes, where create and edit
 * share the exact same field set — create here is a compact one-line
 * quick-add (name/quantity/unit + barcode scan, no inventory-link UI) while
 * edit is a fuller dialog that also manages the item's inventory link
 * (matched suggestions, link/unlink, create-new-item). Rather than force
 * those two very different layouts into one shared JSX tree, this keeps
 * each mode's existing fields, copy, validation and server actions exactly
 * as they were, sharing only what's genuinely common: the open/close
 * `Dialog` shell, the name/unit state, and the household-item-name
 * autocomplete list.
 */
export function ShoppingItemFormDialog({
  mode,
  listId,
  item,
  inventoryItems,
  categories = [],
  units,
  dict,
  locale,
  barcodeDict,
  handle,
}: {
  mode: "create" | "edit";
  /** Required in create mode: the list the new item is added to. */
  listId?: string;
  /** Required in edit mode: the item being edited. */
  item?: EditableShoppingItem;
  inventoryItems: InventoryItemOption[];
  /** Only needed in edit mode, for the "create a new inventory item" category field. */
  categories?: string[];
  units: string[];
  dict: ShoppingItemFormDialogDict;
  locale: string;
  /** Required in create mode. */
  barcodeDict?: Dictionary["barcodeScanner"];
  /** Open through this handle (the list's overflow menu, a row's edit
   * buttons) instead of rendering the "+" button. Required in edit mode. */
  handle?: DialogHandle;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(item?.name ?? "");
  const [unit, setUnit] = useState(item?.unit ?? "");

  const itemNames = useMemo(
    () => [...new Set(inventoryItems.map((i) => i.name))].sort((a, b) => a.localeCompare(b)),
    [inventoryItems],
  );

  // --- create-only state -----------------------------------------------
  const [scannedBarcode, setScannedBarcode] = useState<string | null>(null);

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (!unit) {
      const matched = inventoryItems.find(
        (i) => i.name.toLowerCase() === nextName.trim().toLowerCase(),
      );
      if (matched?.unit) setUnit(matched.unit);
    }
  };

  const handleScanResult = ({ barcode, name: scannedName }: BarcodeScanResult) => {
    setScannedBarcode(barcode);
    if (scannedName) setName(scannedName);
  };

  const kept = useKeptFormValues(["quantity"]);

  const add = async (prevState: ActionState, formData: FormData): Promise<ActionState> => {
    const submittedName = String(formData.get("name") ?? "").trim();
    const result = await addAdHocItemAction(prevState, formData);
    if (!result.error) {
      const guessedRowId = result.guessedRowId;
      if (result.autoLinkedName && guessedRowId) {
        // A fuzzy guess (item-resolve.ts) is linked only because this says
        // so: "Change" unlinks the row, which then asks via its Match item
        // chip, and the needs-mapping toast says where to look.
        toast.success(format(dict.autoLinkedName, { name: result.autoLinkedName }), {
          description: format(dict.autoLinkedGuess, { name: submittedName }),
          action: undoToastAction({
            label: dict.autoLinkedChange,
            undo: () => unlinkShoppingListItemAction(guessedRowId),
            onUndone: () => toast.info(format(dict.needsMappingToast, { name: submittedName })),
            failedMessage: dict.saveFailedToast,
          }),
        });
      } else if (result.autoLinkedName) {
        toast.success(format(dict.autoLinkedName, { name: result.autoLinkedName }));
      } else if (result.needsMapping && submittedName) {
        // Add-time heads-up so the pantry-sync exception is explained the
        // moment the item lands, not only once the list is completed (see
        // unresolvedNotice) — the row's own inline hint (below) is what
        // stays visible for as long as the item is unresolved.
        toast.info(format(dict.needsMappingToast, { name: submittedName }));
      }
    }
    return result;
  };
  const { state, formAction, pending: addPending, clearError } = useDialogFormAction(add, {
    open,
    // UX-234: adding the same item again tops up its row, so a lost request
    // asks to check the list rather than to try again.
    failedMessage: dict.addUnconfirmed,
    onSaved: () => setOpen(false),
  });

  // --- edit-only state ---------------------------------------------------
  const [quantity, setQuantity] = useState(formatDecimal(item?.quantity ?? 1, locale, 10));
  // GAP-5: edit mode only. Create mode deliberately has no note field — the
  // "+" quick-add and the smart add line are about getting the item on the
  // list fast; a note is added afterward from here, on the row.
  const [note, setNote] = useState(item?.note ?? "");
  // GAP-86: edit mode only too, and only for an unticked row (a ticked one
  // is in the cart, and the tick cleared its flag).
  const [urgent, setUrgent] = useState(item?.urgent ?? false);
  const editError = useDialogError(open);
  const [editPending, startTransition] = useTransition();

  const suggestions = useMemo(
    () => findInventoryMatches(item?.name ?? "", inventoryItems),
    [item?.name, inventoryItems],
  );
  const suggestedIds = new Set(suggestions.map((s) => s.id));
  const otherItems = [...inventoryItems]
    .filter((i) => !suggestedIds.has(i.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const orderedItems = [...suggestions, ...otherItems];
  const linkedItem = inventoryItems.find((i) => i.id === item?.inventoryItemId) ?? null;

  // UX-240: Save links or creates only what the person picked in this
  // opening of the sheet, so an unlinked row starts with nothing picked and
  // never in "new". A preselected item (once simply the first by name) got
  // linked by any edit, and taught the household a wrong alias. Suggestions
  // are only listed first.
  const [linkMode, setLinkMode] = useState<"linked" | "existing" | "new">(
    item?.inventoryItemId ? "linked" : "existing",
  );
  const [selectedId, setSelectedId] = useState(item?.inventoryItemId ?? "");
  // "Unlink" waits for Save. Done at once, it moved the row to "Other", which
  // remounts it, closing this sheet and losing the other unsaved edits.
  const [unlinked, setUnlinked] = useState(false);

  const [newCategory, setNewCategory] = useState("");

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next) return;
    if (mode === "create") {
      setName("");
      setUnit("");
      setScannedBarcode(null);
      kept.reset();
      clearError();
      return;
    }
    if (!item) return;
    setName(item.name);
    setQuantity(formatDecimal(item.quantity, locale, 10));
    setUnit(item.unit);
    setNote(item.note ?? "");
    setUrgent(item.urgent);
    setLinkMode(item.inventoryItemId ? "linked" : "existing");
    setSelectedId(item.inventoryItemId ?? "");
    setUnlinked(false);
    setNewCategory("");
    editError.clear();
  }

  function handleSave() {
    if (!item) return;
    const attempt = editError.attempt();
    const requestFailed = { error: dict.saveFailedToast };
    startTransition(async () => {
      const fieldsResult = await guardRequest(
        () =>
          updateShoppingListItemAction(item.id, {
            name,
            quantity: Number(normalizeDecimal(quantity)),
            unit,
            // Always sent (possibly as ""), since this dialog is the one place
            // a note is edited — "" is what clears it server-side.
            note,
            // GAP-86: left out for a ticked row, which has no box for it.
            ...(item.purchased ? {} : { urgent }),
          }),
        requestFailed,
      );
      if (fieldsResult.error) {
        attempt.fail(fieldsResult.error);
        return;
      }

      let linkResult: { error?: string } = {};
      if (linkMode === "existing" && selectedId && selectedId !== item.inventoryItemId) {
        linkResult = await guardRequest(() => linkShoppingListItemAction(item.id, selectedId), requestFailed);
      } else if (linkMode === "new") {
        linkResult = await guardRequest(
          () => createInventoryItemFromShoppingListItemAction(item.id, newCategory),
          requestFailed,
        );
      } else if (unlinked && !selectedId) {
        linkResult = await guardRequest(() => unlinkShoppingListItemAction(item.id), requestFailed);
      }
      if (linkResult.error) {
        attempt.fail(linkResult.error);
        return;
      }

      if (attempt.shown()) setOpen(false);
    });
  }

  function handleUnlink() {
    setUnlinked(true);
    setLinkMode("existing");
    setSelectedId("");
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} handle={handle}>
      {/* Create mode without a handle keeps its own "+" button. Edit mode
          always opens through a handle: its pencil and "match item" openers
          live in ShoppingItemEditTriggers, outside this lazily loaded chunk
          (PERF-25), so a row costs two buttons rather than a whole form. */}
      {mode === "create" && !handle && (
        <DialogTrigger
          render={
            <Button className="gap-1.5">
              <Plus className="size-4" />
              <span className="sr-only sm:not-sr-only">{dict.addItem}</span>
            </Button>
          }
        />
      )}
      <DialogContent>
        {mode === "create" ? (
          <>
            <DialogHeader>
              <DialogTitle>{dict.addItemDialogTitle}</DialogTitle>
            </DialogHeader>
            <form action={formAction} onSubmit={kept.onSubmit} className="flex flex-col gap-2">
              <input type="hidden" name="listId" value={listId} />
              <div className="flex flex-wrap items-end gap-2">
                <div className="flex min-w-0 flex-1 basis-full flex-col gap-1 sm:basis-auto">
                  <ComboField
                    id="add-item-name"
                    name="name"
                    items={itemNames}
                    value={name}
                    onValueChange={handleNameChange}
                    placeholder={dict.addItemNamePlaceholder}
                    maxLength={120}
                    label={dict.editItem.nameLabel}
                    dict={dict}
                  />
                </div>
                <DecimalInput
                  name="quantity"
                  defaultValue={kept.values.quantity ?? 1}
                  className="w-20"
                  aria-label={dict.addItemQuantityAriaLabel}
                />
                <div className="w-24 max-sm:w-44 pointer-coarse:w-44">
                  <ComboField
                    id="add-item-unit"
                    name="unit"
                    items={units}
                    browseOnTap
                    value={unit}
                    onValueChange={setUnit}
                    placeholder={dict.addItemUnitPlaceholder}
                    maxLength={20}
                    label={dict.editItem.unitLabel}
                    dict={dict}
                  />
                </div>
                {barcodeDict && <BarcodeScannerButton dict={barcodeDict} onResult={handleScanResult} />}
                <Button type="submit" variant="outline" disabled={addPending}>
                  {addPending ? dict.adding : dict.add}
                </Button>
              </div>
              {scannedBarcode && barcodeDict && (
                <div className="flex flex-col gap-0.5">
                  <ScannedBarcodeNote barcode={scannedBarcode} dict={barcodeDict} />
                  {!name && <p className="text-xs text-muted-foreground">{barcodeDict.notFound}</p>}
                </div>
              )}
              <DialogFormError state={state} />
            </form>
          </>
        ) : (
          item && (
            <>
              <DialogHeader>
                <DialogTitle>{format(dict.editItem.title, { name: item.name })}</DialogTitle>
              </DialogHeader>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleSave();
                }}
                className="flex flex-col gap-4"
              >
                <div className="flex flex-col gap-2">
                  <Label htmlFor="edit-item-name">{dict.editItem.nameLabel}</Label>
                  <ComboField
                    id="edit-item-name"
                    name="name"
                    items={itemNames}
                    value={name}
                    onValueChange={setName}
                    maxLength={120}
                    label={dict.editItem.nameLabel}
                    dict={dict.editItem}
                  />
                </div>
                <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="edit-item-quantity">{dict.editItem.quantityLabel}</Label>
                    <DecimalInput
                      id="edit-item-quantity"
                      value={quantity}
                      onChange={(e) => setQuantity(e.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="edit-item-unit">{dict.editItem.unitLabel}</Label>
                    <ComboField
                      id="edit-item-unit"
                      name="unit"
                      items={units}
                      browseOnTap
                      value={unit}
                      onValueChange={setUnit}
                      placeholder={dict.editItem.unitPlaceholder}
                      maxLength={20}
                      label={dict.editItem.unitLabel}
                      dict={dict.editItem}
                    />
                  </div>
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="edit-item-note">{dict.editItem.noteLabel}</Label>
                  {/* maxLength mirrors actions.ts's SHOPPING_ITEM_NOTE_MAX_LENGTH. */}
                  <Textarea
                    autoComplete="off"
                    id="edit-item-note"
                    name="note"
                    rows={2}
                    maxLength={200}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={dict.editItem.notePlaceholder}
                  />
                </div>
                {/* GAP-86: beside the note, the other hint for whoever is at
                    the store. The whole label is the 44 px tap target (M3). */}
                {!item.purchased && (
                  <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
                    <Checkbox
                      name="urgent"
                      className="mt-0.5"
                      checked={urgent}
                      onChange={(e) => setUrgent(e.target.checked)}
                      aria-describedby="edit-item-urgent-hint"
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-sm font-medium">{dict.editItem.urgentLabel}</span>
                      <span id="edit-item-urgent-hint" className="text-xs text-muted-foreground">
                        {dict.editItem.urgentHint}
                      </span>
                    </span>
                  </label>
                )}

                <div className="flex flex-col gap-2 rounded-md border p-3">
                  <Label>{dict.editItem.linkSectionLabel}</Label>
                  {linkMode === "linked" && linkedItem ? (
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 line-clamp-2 break-words sm:line-clamp-1 text-sm">
                        {format(dict.editItem.linkedTo, { name: linkedItem.name })}
                      </span>
                      <div className="flex shrink-0 gap-2">
                        <Button type="button" variant="ghost" size="sm" onClick={() => setLinkMode("existing")}>
                          {dict.editItem.changeLink}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={handleUnlink}
                          disabled={editPending}
                        >
                          {dict.editItem.unlink}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {/* After "Change" the row is still linked, and stays so
                          unless another item is picked. */}
                      <p className="text-xs text-muted-foreground">
                        {linkedItem && !unlinked
                          ? format(dict.editItem.linkedTo, { name: linkedItem.name })
                          : dict.editItem.notLinkedHint}
                      </p>
                      {inventoryItems.length > 0 ? (
                        <div className="flex w-fit flex-wrap gap-1 rounded-lg bg-muted p-1 max-sm:gap-2 pointer-coarse:gap-2">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-pressed={linkMode === "existing"}
                            className={linkMode === "existing" ? ACTIVE_MODE_CLASS : undefined}
                            onClick={() => setLinkMode("existing")}
                          >
                            {dict.editItem.chooseExisting}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-pressed={linkMode === "new"}
                            className={linkMode === "new" ? ACTIVE_MODE_CLASS : undefined}
                            onClick={() => setLinkMode("new")}
                          >
                            {dict.editItem.createNew}
                          </Button>
                        </div>
                      ) : (
                        // An empty pantry has nothing to pick from, so the one
                        // choice left is a box to tick, off until asked for.
                        <label className="flex min-h-11 cursor-pointer items-center gap-3 py-1">
                          <Checkbox
                            checked={linkMode === "new"}
                            onChange={(e) => setLinkMode(e.target.checked ? "new" : "existing")}
                          />
                          <span className="min-w-0 text-sm">{dict.editItem.createWhenEmpty}</span>
                        </label>
                      )}
                      {linkMode === "existing" && inventoryItems.length > 0 && (
                        <ItemCombobox
                          id="edit-item-link"
                          items={orderedItems.map((i) => ({ id: i.id, label: `${i.name} · ${i.category}` }))}
                          value={selectedId}
                          onValueChange={setSelectedId}
                          placeholder={dict.editItem.existingItemPlaceholder}
                          ariaLabel={dict.editItem.existingItemLabel}
                          emptyMessage={dict.editItem.existingItemNoResults}
                        />
                      )}
                      {linkMode === "new" && (
                        <ComboField
                          id="edit-item-new-category"
                          name="newCategory"
                          items={categories}
                          value={newCategory}
                          onValueChange={setNewCategory}
                          placeholder={dict.editItem.newItemCategoryPlaceholder}
                          maxLength={60}
                          ariaLabel={dict.editItem.newItemCategoryLabel}
                          label={dict.editItem.newItemCategoryLabel}
                          dict={dict.editItem}
                        />
                      )}
                    </>
                  )}
                </div>

                <DialogFormError state={editError.state} />
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={editPending}>
                    {dict.editItem.cancel}
                  </Button>
                  <Button type="submit" disabled={editPending || !name.trim()}>
                    {editPending ? dict.editItem.saving : dict.editItem.save}
                  </Button>
                </DialogFooter>
              </form>
            </>
          )
        )}
      </DialogContent>
    </Dialog>
  );
}
