"use client";

import { useRef, useState, type ReactElement } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { BulkReviewList, BulkReviewRow } from "@/components/shared/bulk-review-row";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";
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
import { importShoppingListItemsAction } from "@/app/dashboard/shopping-list/item-actions";
import { parsePastedList } from "@/lib/inventory/parse-pasted-list";
import { parseImportCsv, type ImportCsvError } from "@/lib/inventory/parse-import-csv";
import { format, formatDecimal, plural } from "@/lib/i18n/format";
import type { Dictionary, Locale } from "@/lib/i18n/get-dictionary";
import { parseDecimal } from "@/lib/decimal-input";

type Row = { key: string; name: string; quantity: string; unit: string };
type Step = "paste" | "review";
type PasteTab = "text" | "csv";

/**
 * Bulk-add a shopping list from text pasted from another app's own
 * share/export feature (e.g. ICA's "share list" text) or an uploaded CSV —
 * the shopping-list counterpart to inventory's BulkPasteDialog, reusing the
 * same parsers (parsePastedList/parseImportCsv) so both flows pick up the
 * same leading/trailing quantity-and-unit conventions. Simpler than that
 * dialog: a shopping-list item has no category/location to set for the
 * whole batch, so this goes straight from parsing to an editable review
 * list to importShoppingListItemsAction, which auto-links each row to
 * inventory the same way a single ad-hoc add does.
 */
export function ImportListDialog({
  listId,
  dict,
  locale,
  trigger,
  handle,
  initialText = "",
}: {
  listId: string;
  dict: Dictionary["shoppingList"]["importList"];
  locale: Locale;
  /** Omit when opening through `handle` (e.g. from a menu item). */
  trigger?: ReactElement;
  handle?: DialogHandle;
  /** GAP-67: a list shared to Squirrel from another app. Only fills the
   * paste box; nothing is parsed or added until the user confirms. */
  initialText?: string;
}) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("paste");
  const [pasteTab, setPasteTab] = useState<PasteTab>("text");
  const [text, setText] = useState(initialText);
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // GAP-67: the shared text belongs to the first open only. Once the dialog
  // closes it is spent, so reopening "Import list" starts empty instead of
  // refilling a share the user already dealt with.
  const prefill = useRef(initialText);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) prefill.current = "";
    if (next) {
      setStep("paste");
      setPasteTab("text");
      setText(prefill.current);
      setCsvFile(null);
      setRows([]);
    }
  };

  const applyParsedItems = (parsed: { name: string; quantity: number; unit: string }[]) => {
    setRows(
      parsed.map((item, i) => ({
        key: `${i}-${item.name}`,
        ...item,
        quantity: formatDecimal(item.quantity, locale, 10),
      })),
    );
    setStep("review");
  };

  const handleParse = () => {
    const parsed = parsePastedList(text);
    if (parsed.length === 0) {
      toast.error(dict.emptyAfterParse);
      return;
    }
    applyParsedItems(parsed);
  };

  const csvImportErrorMessage = (code: ImportCsvError) => {
    switch (code) {
      case "missingNameColumn":
        return dict.importCsvMissingNameColumnError;
      case "emptyFile":
        return dict.importCsvEmptyError;
    }
  };

  const handleImportCsv = async () => {
    if (!csvFile) return;
    setImporting(true);
    let text: string;
    try {
      text = await csvFile.text();
    } catch {
      setImporting(false);
      toast.error(dict.importCsvReadError);
      return;
    }
    const result = parseImportCsv(text);
    setImporting(false);
    if (!result.ok) {
      toast.error(csvImportErrorMessage(result.error));
      return;
    }
    applyParsedItems(result.items);
  };

  const updateRow = (key: string, patch: Partial<Row>) => {
    setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const removeRow = (key: string) => {
    setRows((prev) => prev.filter((row) => row.key !== key));
  };

  const handleImportAll = async () => {
    if (rows.some((row) => !row.name.trim())) {
      toast.error(dict.nameRequiredError);
      return;
    }
    setSubmitting(true);
    // UX-232: a dropped request keeps the rows and frees the button (M5, M8).
    // It rejects the same way when only the answer was lost, and a second
    // import would then add every row twice, so the message sends the user to
    // a reloaded list: the one behind the dialog can't show what was saved.
    const result = await settleOptimisticAction(
      () =>
        importShoppingListItemsAction(
          listId,
          rows.map((row) => ({ name: row.name.trim(), quantity: parseDecimal(row.quantity) || 1, unit: row.unit })),
        ),
      dict.importUnconfirmedError,
    );
    setSubmitting(false);
    if (!result) return;
    const added = result.added ?? 0;
    if (added > 0) toast.success(format(plural(added, dict.addedToast), { count: added }));
    handleOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} handle={handle}>
      {trigger && <DialogTrigger render={trigger} />}
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{step === "paste" ? dict.dialogTitle : dict.reviewTitle}</DialogTitle>
        </DialogHeader>

        {step === "paste" && (
          <div className="flex flex-col gap-3">
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant={pasteTab === "text" ? "default" : "outline"}
                aria-pressed={pasteTab === "text"}
                onClick={() => setPasteTab("text")}
              >
                {dict.pasteTabLabel}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={pasteTab === "csv" ? "default" : "outline"}
                aria-pressed={pasteTab === "csv"}
                onClick={() => setPasteTab("csv")}
              >
                {dict.uploadTabLabel}
              </Button>
            </div>

            {pasteTab === "text" && (
              <>
                <p className="text-sm text-muted-foreground">{dict.description}</p>
                <Textarea
                  autoComplete="off"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={dict.textareaPlaceholder}
                  rows={8}
                  autoFocus
                />
                <DialogFooter>
                  <Button type="button" onClick={handleParse} disabled={!text.trim()}>
                    {dict.parseButton}
                  </Button>
                </DialogFooter>
              </>
            )}

            {pasteTab === "csv" && (
              <>
                <p className="text-sm text-muted-foreground">{dict.uploadDescription}</p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,text/csv"
                  className="hidden"
                  onChange={(e) => setCsvFile(e.target.files?.[0] ?? null)}
                />
                <div className="flex items-center gap-2">
                  <Button type="button" variant="outline" onClick={() => fileInputRef.current?.click()}>
                    {dict.uploadButtonLabel}
                  </Button>
                  {csvFile && (
                    <span className="line-clamp-2 break-words sm:line-clamp-1 text-sm text-muted-foreground">
                      {format(dict.uploadFileSelected, { name: csvFile.name })}
                    </span>
                  )}
                </div>
                <DialogFooter>
                  <Button type="button" onClick={handleImportCsv} disabled={!csvFile || importing}>
                    {importing ? <Loader2 className="size-4 animate-spin" /> : dict.importButton}
                  </Button>
                </DialogFooter>
              </>
            )}
          </div>
        )}

        {step === "review" && (
          // The first name spans the sheet, so it needs room to clear the
          // sheet's own 44 px close button (M3).
          <div className="flex flex-col gap-3 max-sm:pt-4 pointer-coarse:pt-4">
            <BulkReviewList>
              {rows.map((row) => (
                <BulkReviewRow
                  key={row.key}
                  row={row}
                  labels={{
                    name: dict.nameLabel,
                    quantity: dict.quantityLabel,
                    unit: dict.unitLabel,
                    remove: format(dict.removeRowAriaLabel, { name: row.name }),
                  }}
                  onChange={(patch) => updateRow(row.key, patch)}
                  onRemove={() => removeRow(row.key)}
                />
              ))}
              {rows.length === 0 && <p className="text-sm text-muted-foreground">{dict.emptyAfterParse}</p>}
            </BulkReviewList>

            <DialogFooter className="sm:justify-between">
              <Button type="button" variant="outline" onClick={() => setStep("paste")}>
                {dict.backToPaste}
              </Button>
              <Button type="button" disabled={submitting || rows.length === 0} onClick={handleImportAll}>
                {submitting ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  format(plural(rows.length, dict.importAllButton), { count: rows.length })
                )}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
