"use client";

// "Register receipt" — the shortcut for when there's no shopping list yet to
// scan a receipt against (see ReceiptScanDialog for the "resolve an existing
// list" flow this complements). Building a list by hand item-by-item just to
// immediately scan a receipt against it is the tedious round trip this
// skips: instead it creates the list *from* the receipt and completes it in
// one step, via registerReceiptAction.
//
// Same hybrid AI-first/OCR-fallback pipeline as ReceiptScanDialog (see its
// top comment for the reasoning): scanReceiptPhotoAction uploads the photo
// to a configured vision provider when one is set, falling back to the
// original client-side Tesseract.js + receipt-parsing.ts pipeline
// (never uploading the photo) when neither GEMINI_API_KEY nor
// ANTHROPIC_API_KEY is configured.
//
// Each reviewed line also gets an inventory-match step, same UX as
// ResolveMappingsDialog: findInventoryMatches (src/lib/item-matching.ts)
// suggests an existing inventory item by fuzzy name similarity, defaulting
// each row to "use existing" (pre-selected) when confident or "create new"
// when not — either can be overridden before applying. registerReceiptAction
// then links to exactly the item the user confirmed (or creates a new one in
// the chosen category) instead of silently re-guessing server-side.
//
// AUTO-11: rows whose match is beyond doubt (an exact name, or a printed
// barcode equal to an inventory item's) start pre-accepted inside a
// collapsed "N items matched" summary — same matchReceiptLines
// (src/lib/shopping/receipt-match.ts) as ReceiptScanDialog, just not
// exclusive, since two lines for the same product on one receipt are
// normal here. Nothing is written until Apply.

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Camera, ImageUp, Loader2, Plus, Trash2 } from "lucide-react";
import { DiscardReviewDialog } from "@/components/ui/discard-review-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DecimalInput } from "@/components/shared/decimal-input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ComboField } from "@/components/inventory/combo-field";
import { ItemCombobox } from "@/components/inventory/item-combobox";
import { registerReceiptAction } from "@/app/dashboard/shopping-list/receipt-actions";
import { AutoMatchedSection } from "@/components/shopping/auto-matched-section";
import type { ReceiptLine } from "@/components/shopping/read-receipt-photo";
import { ReceiptReviewError } from "@/components/shopping/receipt-review-error";
import { useReceiptScan } from "@/components/shopping/use-receipt-scan";
import { ACTIVE_MODE_CLASS } from "@/components/shopping/active-mode-class";
import { clearSharedReceipt } from "@/lib/shopping/shared-receipt";
import { findInventoryMatches } from "@/lib/item-matching";
import { isAutoAccepted, matchReceiptLines } from "@/lib/shopping/receipt-match";
import type { ItemAliasLike } from "@/lib/item-alias";
import { HOUSEHOLD_BASE_CURRENCY, SUPPORTED_CURRENCIES } from "@/lib/currency";
import { datedName, format, formatDecimal, formatTwoDecimals, plural } from "@/lib/i18n/format";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import type { Locale } from "@/lib/i18n/locales";
import { parseDecimal, parseMoney } from "@/lib/decimal-input";

type InventoryItemOption = {
  id: string;
  name: string;
  category: string;
  unit?: string;
  /** AUTO-6's stored code, for exact receipt-line matching (AUTO-11). */
  barcode?: string | null;
};

type ReviewRow = {
  key: string;
  name: string;
  quantity: string;
  unit: string;
  /** Editable text so the user can correct an OCR misread digit. */
  price: string;
  /** "existing" links this line to an inventory item on apply (matchId);
   * "new" creates a fresh one in `category`. Defaults per-row from a fuzzy
   * name match against the household's inventory, same threshold/algorithm
   * as ResolveMappingsDialog — the user can override either the mode or the
   * suggested match before applying. */
  mode: "existing" | "new";
  matchId: string;
  category: string;
  /** AUTO-11: shown inside the collapsed "N items matched" block. Fixed when
   * the rows are built, so editing a row never makes it jump sections. */
  autoAccepted: boolean;
  byBarcode: boolean;
  /** UX-140: typed by hand ("Enter receipt by hand" or "Add line"). Its
   * price is the total paid for the quantity, as on any receipt line, so the
   * action treats it like a scanned one; the flag lets an unused blank line
   * be dropped on Apply and picks the review step's subtitle. */
  typed?: boolean;
};

/** GAP-117: the photo as it was shared. The ref owns the object URL, so it's
 * released when the picture goes. */
function SharedPhoto({ photo, alt }: { photo: File; alt: string }) {
  const show = useCallback(
    (img: HTMLImageElement) => {
      const url = URL.createObjectURL(photo);
      img.src = url;
      return () => URL.revokeObjectURL(url);
    },
    [photo],
  );
  // eslint-disable-next-line @next/next/no-img-element -- a photo on this device, nothing for next/image to optimise
  return <img ref={show} alt={alt} className="max-h-[45dvh] w-full rounded-md object-contain" />;
}

export function RegisterReceiptDialog({
  inventoryItems,
  units,
  categories,
  dict,
  locale,
  aliases = [],
  defaultMenuOpen = false,
  sharedPhoto: initialSharedPhoto = null,
}: {
  inventoryItems: InventoryItemOption[];
  units: string[];
  categories: string[];
  dict: Dictionary["shoppingList"]["registerReceipt"];
  /** Dates the list-name placeholder like the name the server saves (UX-15). */
  locale: Locale;
  /** MATCH-5: the household's learned item names (see matchReceiptLines). */
  aliases?: ItemAliasLike[];
  /** PERF-40: LazyRegisterReceipt shows a stand-in button until this chunk
   * is loaded; the tap that asked for it mounts this with the menu open. */
  defaultMenuOpen?: boolean;
  /** GAP-117: a photo shared from another app. The dialog mounts open on it,
   * and only "Read receipt" sends it to the scan. */
  sharedPhoto?: File | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(initialSharedPhoto !== null);
  const [sharedPhoto, setSharedPhoto] = useState(initialSharedPhoto);
  const receiptScan = useReceiptScan(dict);
  const { phase, errorMessage, errorCount, reportError } = receiptScan;
  const [attemptedApply, setAttemptedApply] = useState(false);
  const [currency, setCurrency] = useState<string>(HOUSEHOLD_BASE_CURRENCY);
  // GAP-6: optional, one store for the whole receipt — see
  // ReceiptScanDialog's matching field for why this isn't per-line.
  const [store, setStore] = useState("");
  const [listName, setListName] = useState("");
  const [rows, setRows] = useState<ReviewRow[]>([]);
  const [showAccepted, setShowAccepted] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const libraryInputRef = useRef<HTMLInputElement | null>(null);

  const itemNames = [...new Set(inventoryItems.map((i) => i.name))].sort((a, b) => a.localeCompare(b));
  const namePlaceholder = datedName(dict.namePlaceholderPrefix, locale);

  // A reviewed receipt was paid for (the AI read), so closing it asks first
  // (UX-22). While it's being applied, Escape and a back swipe wait like the
  // disabled Cancel does: the rows are needed again if the save fails. Every
  // other phase has nothing worth keeping.
  function requestClose() {
    if (phase === "applying") return;
    if (phase === "review") {
      setConfirmDiscardOpen(true);
      return;
    }
    setOpen(false);
    reset();
  }

  /** The shared photo has been read, replaced or dismissed: the copy on the
   * device goes too, or the next visit would offer it again. */
  function discardSharedPhoto() {
    if (!sharedPhoto) return;
    setSharedPhoto(null);
    void clearSharedReceipt();
  }

  function reset() {
    receiptScan.reset();
    discardSharedPhoto();
    setAttemptedApply(false);
    setRows([]);
    setShowAccepted(false);
    setListName("");
    setCurrency(HOUSEHOLD_BASE_CURRENCY);
    setStore("");
  }

  function buildRows(lines: ReceiptLine[]): ReviewRow[] {
    const matches = matchReceiptLines(lines, inventoryItems, { aliases });
    return lines.map((line, index) => {
      const match = matches[index];
      return {
        key: `${index}-${line.name}`,
        name: line.name,
        quantity: formatDecimal(line.quantity, locale, 10),
        unit: "pcs",
        price: formatTwoDecimals(line.price, locale),
        mode: match.matchId ? "existing" : "new",
        matchId: match.matchId ?? "",
        category: "",
        autoAccepted: isAutoAccepted(match),
        byBarcode: match.confidence === "barcode",
      };
    });
  }

  function blankRow(): ReviewRow {
    return {
      key: `manual-${Date.now()}-${rows.length}`,
      name: "",
      quantity: "1",
      unit: "pcs",
      price: "",
      mode: inventoryItems.length > 0 ? "existing" : "new",
      matchId: "",
      category: "",
      autoAccepted: false,
      byBarcode: false,
      typed: true,
    };
  }

  /** UX-140: type the receipt in without a photo, from the scan's error
   * state; "Add line" adds more. A typed line left completely blank is
   * dropped when applying, so one left over costs nothing. */
  function startManualEntry() {
    setRows([blankRow()]);
    discardSharedPhoto();
    receiptScan.reviewByHand();
  }

  // "Add line" moves focus (and so the scroll position) to the new row's
  // name field: on a phone with a few rows already, the new one lands below
  // the fold and the tap would otherwise look like it did nothing (M4).
  const focusRowKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const key = focusRowKeyRef.current;
    if (!key) return;
    focusRowKeyRef.current = null;
    document.getElementById(`${key}-name`)?.focus();
  }, [rows]);

  function addLine() {
    const row = blankRow();
    focusRowKeyRef.current = row.key;
    setRows((prev) => [...prev, row]);
  }

  function updateRow(key: string, patch: Partial<ReviewRow>) {
    setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  function removeRow(key: string) {
    setRows((prev) => prev.filter((row) => row.key !== key));
  }

  function handleApply() {
    // A row left in "existing" mode without a picked match used to fall
    // through to "create new" silently — the opposite of
    // ResolveMappingsDialog's own silent behavior (which used to drop the
    // row instead), but just as invisible to the user. Both dialogs now
    // require an explicit choice: block Apply and point at the offending
    // row rather than guessing either way.
    // A typed line left completely blank (no name, no price) is just an
    // unused "Add line": it's dropped before the checks below.
    const live = rows.filter((row) => !(row.typed && !row.name.trim() && !row.price.trim()));
    const unresolvedExisting = live.filter((row) => row.mode === "existing" && !row.matchId);
    if (unresolvedExisting.length > 0) {
      setAttemptedApply(true);
      // Never point at a row the user can't see: if the offending row sits
      // in the collapsed "matched" block, open it.
      if (unresolvedExisting.some((row) => row.autoAccepted)) setShowAccepted(true);
      reportError(dict.existingSelectionRequired);
      return;
    }

    // UX-30: the price and quantity are free text, so a typed value that
    // doesn't read ("1.234,50", "45,00,") is named instead of the line
    // quietly dropping out of the total. Only a line with no price is
    // left out, as before.
    const unreadable = live.find(
      (row) => row.price.trim() !== "" && !(parseMoney(row.price) > 0 && parseDecimal(row.quantity) > 0),
    );
    if (unreadable) {
      reportError(format(dict.lineValueInvalid, { name: unreadable.name.trim() || unreadable.price.trim() }));
      return;
    }

    const items = live
      .map((row) => ({
        name: row.name.trim(),
        quantity: parseDecimal(row.quantity),
        unit: row.unit.trim() || "pcs",
        price: parseMoney(row.price),
        ...(row.mode === "existing"
          ? { inventoryItemId: row.matchId }
          : { newItemCategory: row.category.trim() }),
      }))
      .filter(
        (item) =>
          item.name.length > 0 &&
          Number.isFinite(item.quantity) &&
          item.quantity > 0 &&
          Number.isFinite(item.price) &&
          item.price > 0,
      );

    if (items.length === 0) {
      reportError(dict.noItemsError);
      return;
    }

    void (async () => {
      const result = await receiptScan.apply(() =>
        registerReceiptAction(listName.trim() || undefined, currency, items, store),
      );
      if (!result) return;
      const amountLabel = new Intl.NumberFormat(locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(result.totalAmount ?? 0);
      toast.success(
        format(dict.appliedToast, {
          count: result.itemsAdded ?? 0,
          amount: `${amountLabel} ${currency}`,
        }),
      );
      if (result.unresolvedNotice) toast.info(result.unresolvedNotice);
      setOpen(false);
      if (result.listId) router.push(`/dashboard/shopping-list/${result.listId}`);
    })();
  }

  const acceptedRows = rows.filter((row) => row.autoAccepted);
  const reviewRows = rows.filter((row) => !row.autoAccepted);

  function renderRow(row: ReviewRow) {
    const suggestions = findInventoryMatches(row.name, inventoryItems);
    const suggestedIds = new Set(suggestions.map((s) => s.id));
    const otherItems = [...inventoryItems]
      .filter((i) => !suggestedIds.has(i.id))
      .sort((a, b) => a.name.localeCompare(b.name));
    const orderedItems = [...suggestions, ...otherItems];
    return (
      <div key={row.key} className="flex flex-col gap-2 rounded-md border bg-background p-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${row.key}-name`} className="text-xs">
            {dict.itemNameLabel}
          </Label>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <ComboField
                id={`${row.key}-name`}
                name="name"
                items={itemNames}
                value={row.name}
                onValueChange={(v) => updateRow(row.key, { name: v })}
                maxLength={120}
                label={dict.itemNameLabel}
                dict={dict}
              />
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
              aria-label={format(dict.removeAriaLabel, { name: row.name })}
              onClick={() => removeRow(row.key)}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2 sm:grid-cols-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${row.key}-quantity`} className="text-xs">
              {dict.quantityLabel}
            </Label>
            <DecimalInput
              id={`${row.key}-quantity`}
              value={row.quantity}
              onChange={(e) => updateRow(row.key, { quantity: e.target.value })}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${row.key}-unit`} className="text-xs">
              {dict.unitLabel}
            </Label>
            <ComboField
              id={`${row.key}-unit`}
              name="unit"
              items={units}
              browseOnTap
              value={row.unit}
              onValueChange={(v) => updateRow(row.key, { unit: v })}
              maxLength={20}
              label={dict.unitLabel}
              dict={dict}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${row.key}-price`} className="text-xs">
              {dict.priceLabel}
            </Label>
            <DecimalInput
              id={`${row.key}-price`}
              value={row.price}
              onChange={(e) => updateRow(row.key, { price: e.target.value })}
            />
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <Label className="text-xs">{dict.existingItemLabel}</Label>
            <div className="flex w-fit shrink-0 gap-2 rounded-lg bg-muted p-1">
              {inventoryItems.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-pressed={row.mode === "existing"}
                  className={row.mode === "existing" ? ACTIVE_MODE_CLASS : undefined}
                  onClick={() => updateRow(row.key, { mode: "existing" })}
                >
                  {dict.useExisting}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={row.mode === "new"}
                className={row.mode === "new" ? ACTIVE_MODE_CLASS : undefined}
                onClick={() => updateRow(row.key, { mode: "new" })}
              >
                {dict.createNew}
              </Button>
            </div>
          </div>

          {row.mode === "existing" && inventoryItems.length > 0 && (
            <>
              <ItemCombobox
                items={orderedItems.map((i) => ({ id: i.id, label: `${i.name} · ${i.category}` }))}
                value={row.matchId}
                onValueChange={(v) => updateRow(row.key, { matchId: v })}
                ariaLabel={dict.existingItemLabel}
                emptyMessage={dict.existingItemNoResults}
              />
              {row.byBarcode && <p className="text-xs text-muted-foreground">{dict.matchedByBarcode}</p>}
              {attemptedApply && !row.matchId && (
                <p className="text-xs text-destructive">{dict.existingSelectionRequired}</p>
              )}
            </>
          )}

          {row.mode === "new" && (
            <>
              {inventoryItems.length === 0 && (
                <p className="text-xs text-muted-foreground">{dict.noInventoryItems}</p>
              )}
              <ComboField
                id={`${row.key}-new-category`}
                name="newCategory"
                items={categories}
                value={row.category}
                onValueChange={(v) => updateRow(row.key, { category: v })}
                placeholder={dict.newItemCategoryPlaceholder}
                maxLength={60}
                label={dict.newItemCategoryLabel}
                dict={dict}
              />
            </>
          )}
        </div>
      </div>
    );
  }

  function scanPhoto(file: File) {
    void receiptScan.scan(file, (lines, detectedCurrency) => {
      setCurrency(detectedCurrency);
      setRows(buildRows(lines));
      discardSharedPhoto();
    });
  }

  function onFileSelected(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) {
      reset();
      setOpen(true);
      scanPhoto(file);
    }
  }

  return (
    <>
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={onFileSelected}
      />
      <input
        ref={libraryInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={onFileSelected}
      />
      <DropdownMenu defaultOpen={defaultMenuOpen}>
        <DropdownMenuTrigger
          render={
            <Button type="button" variant="outline">
              <Camera className="size-4" />
              {dict.button}
            </Button>
          }
        />
        <DropdownMenuContent align="start">
          <DropdownMenuItem onClick={() => cameraInputRef.current?.click()}>
            <Camera className="size-4" />
            {dict.takePhoto}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => libraryInputRef.current?.click()}>
            <ImageUp className="size-4" />
            {dict.choosePhoto}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <DiscardReviewDialog
        open={confirmDiscardOpen}
        onOpenChange={setConfirmDiscardOpen}
        dict={dict.discard}
        onDiscard={() => {
          setOpen(false);
          reset();
        }}
      />

      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) requestClose();
          else setOpen(true);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{dict.dialogTitle}</DialogTitle>
          </DialogHeader>

          {phase === "idle" && sharedPhoto && (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">{dict.sharedPhotoHint}</p>
              <SharedPhoto photo={sharedPhoto} alt={dict.sharedPhotoAlt} />
            </div>
          )}

          {phase === "analyzing" && (
            <div className="flex flex-col items-center gap-3 py-8 text-center text-sm text-muted-foreground">
              <Loader2 className="size-6 animate-spin" />
              {dict.analyzing}
            </div>
          )}

          {phase === "reading" && (
            <div className="flex flex-col items-center gap-3 py-8 text-center text-sm text-muted-foreground">
              <Loader2 className="size-6 animate-spin" />
              {dict.reading}
            </div>
          )}

          {phase === "error" && (
            <div className="flex flex-col gap-3">
              <p role="alert" className="text-sm text-destructive">{errorMessage}</p>
              <Button type="button" onClick={startManualEntry}>
                {dict.enterByHand}
              </Button>
              {/* GAP-117: a lost signal or a busy reader isn't the photo's
                  fault, so the shared one can be read again as it is. */}
              {sharedPhoto && (
                <Button type="button" variant="outline" onClick={() => scanPhoto(sharedPhoto)}>
                  {dict.readReceipt}
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button type="button" variant="outline">{dict.tryAgain}</Button>} />
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onClick={() => cameraInputRef.current?.click()}>
                    <Camera className="size-4" />
                    {dict.takePhoto}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => libraryInputRef.current?.click()}>
                    <ImageUp className="size-4" />
                    {dict.choosePhoto}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}

          {(phase === "review" || phase === "applying") && (
            <div className="flex flex-col gap-4">
              <p className="text-sm text-muted-foreground">
                {rows.length > 0 && rows.every((row) => row.typed) ? dict.manualSubtitle : dict.reviewSubtitle}
              </p>

              <div className="flex flex-col gap-2">
                <Label htmlFor="register-receipt-name">{dict.nameLabel}</Label>
                <Input
                  autoComplete="off"
                  id="register-receipt-name"
                  value={listName}
                  onChange={(e) => setListName(e.target.value)}
                  placeholder={namePlaceholder}
                  maxLength={120}
                />
              </div>

              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="register-receipt-currency">{dict.currencyLabel}</Label>
                  <Select value={currency} onValueChange={(v) => setCurrency(String(v))}>
                    <SelectTrigger id="register-receipt-currency" className="w-32">
                      <SelectValue>{(v: string) => v}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {SUPPORTED_CURRENCIES.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-1 flex-col gap-2">
                  <Label htmlFor="register-receipt-store">{dict.storeLabel}</Label>
                  <Input
                    autoComplete="off"
                    id="register-receipt-store"
                    value={store}
                    onChange={(e) => setStore(e.target.value)}
                    placeholder={dict.storePlaceholder}
                    maxLength={120}
                  />
                </div>
              </div>

              {acceptedRows.length > 0 && (
                <AutoMatchedSection
                  summary={format(plural(acceptedRows.length, dict.autoMatchedSummary), {
                    count: acceptedRows.length,
                  })}
                  expanded={showAccepted}
                  onExpandedChange={setShowAccepted}
                  showLabel={dict.showMatched}
                  hideLabel={dict.hideMatched}
                >
                  {acceptedRows.map(renderRow)}
                </AutoMatchedSection>
              )}

              {reviewRows.length > 0 && <div className="flex flex-col gap-2">{reviewRows.map(renderRow)}</div>}

              <Button type="button" variant="outline" className="w-fit" onClick={addLine}>
                <Plus className="size-4" />
                {dict.addLine}
              </Button>

              {errorMessage && <ReceiptReviewError key={errorCount} message={errorMessage} />}
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={requestClose}
              disabled={phase === "applying"}
            >
              {dict.cancel}
            </Button>
            {phase === "idle" && sharedPhoto && (
              <Button type="button" onClick={() => scanPhoto(sharedPhoto)}>
                {dict.readReceipt}
              </Button>
            )}
            {(phase === "review" || phase === "applying") && (
              <Button
                type="button"
                onClick={handleApply}
                disabled={phase === "applying" || rows.length === 0}
              >
                {phase === "applying" ? dict.applying : dict.apply}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
