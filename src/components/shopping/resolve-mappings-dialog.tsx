"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  type DialogHandle,
} from "@/components/ui/dialog";
import { ComboField } from "@/components/inventory/combo-field";
import { ItemCombobox } from "@/components/inventory/item-combobox";
import type { ItemAliasLike } from "@/lib/item-alias";
import { mappingSuggestions } from "@/lib/shopping/mapping-suggestions";
import { format, plural } from "@/lib/i18n/format";
import {
  resolveShoppingListMappingsAction,
  type MappingResolution,
} from "@/app/dashboard/shopping-list/smart-add-actions";
import { guardRequest } from "@/components/shared/guard-request";
import { DialogFormError, useDialogError } from "@/components/shared/use-dialog-form-action";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { PendingLabel } from "@/components/ui/pending-label";

type UnresolvedItem = { id: string; name: string };
type InventoryItemOption = { id: string; name: string; category: string };

type RowState = {
  itemId: string;
  name: string;
  mode: "existing" | "new" | "skip";
  selectedId: string;
  newCategory: string;
};

// The pre-selected item is the household's learned alias for the name
// (MATCH-5), else the best fuzzy match — see mappingSuggestions.
function buildRow(
  item: UnresolvedItem,
  inventoryItems: InventoryItemOption[],
  aliases: readonly ItemAliasLike[],
): RowState {
  const { preselectedId } = mappingSuggestions(item.name, inventoryItems, aliases);
  return {
    itemId: item.id,
    name: item.name,
    mode: inventoryItems.length > 0 ? "existing" : "new",
    selectedId: preselectedId ?? "",
    newCategory: "",
  };
}

/**
 * Compact review screen for resolving several unlinked shopping-list items
 * at once — the batch counterpart to ShoppingItemFormDialog's (edit mode)
 * one-at-a-time link picker, offered once a list has enough unmapped items
 * (BATCH_RESOLVE_THRESHOLD in shopping-list-client.tsx) that clicking into
 * that dialog repeatedly would be tedious. Modeled on ReceiptScanDialog's
 * row-based review UI, minus the price/OCR parts this doesn't need.
 */
export function ResolveMappingsDialog({
  items,
  inventoryItems,
  categories,
  dict,
  saveFailedMessage,
  triggerLabel,
  handle,
  aliases = [],
}: {
  items: UnresolvedItem[];
  inventoryItems: InventoryItemOption[];
  categories: string[];
  dict: Dictionary["shoppingList"]["resolveMappings"];
  saveFailedMessage: string;
  triggerLabel: string;
  /** When set, the dialog opens through the handle (e.g. from a menu item,
   * which shows `triggerLabel` itself) and renders no button of its own. */
  handle?: DialogHandle;
  /** MATCH-5: the household's learned item names. Linking a row here also
   * teaches one (resolveShoppingListMappingsAction). */
  aliases?: ItemAliasLike[];
}) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const error = useDialogError(open);
  const [attemptedApply, setAttemptedApply] = useState(false);
  const [rows, setRows] = useState<RowState[]>(() => items.map((item) => buildRow(item, inventoryItems, aliases)));

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (next) {
      setRows(items.map((item) => buildRow(item, inventoryItems, aliases)));
      error.clear();
      setAttemptedApply(false);
    }
  }

  function updateRow(itemId: string, patch: Partial<RowState>) {
    setRows((prev) => prev.map((row) => (row.itemId === itemId ? { ...row, ...patch } : row)));
  }

  function handleApply() {
    // A row left in "existing" mode without a picked match used to be
    // silently dropped (treated the same as an explicit "skip", with no
    // indication that's what happened) — now it blocks Apply with a visible
    // reason instead, same explicit-choice invariant RegisterReceiptDialog
    // enforces for its own "existing" rows (see that dialog's handleApply).
    const hasUnresolvedExisting = rows.some((row) => row.mode === "existing" && !row.selectedId);
    if (hasUnresolvedExisting) {
      setAttemptedApply(true);
      error.show(dict.existingSelectionRequired);
      return;
    }

    const resolutions: MappingResolution[] = rows.flatMap((row): MappingResolution[] => {
      if (row.mode === "skip") return [];
      if (row.mode === "existing") {
        return [{ itemId: row.itemId, kind: "existing", inventoryItemId: row.selectedId }];
      }
      return [{ itemId: row.itemId, kind: "new", category: row.newCategory }];
    });

    if (resolutions.length === 0) {
      setOpen(false);
      return;
    }

    const attempt = error.attempt();
    startTransition(async () => {
      const result = await guardRequest(() => resolveShoppingListMappingsAction(resolutions), {
        error: saveFailedMessage,
      });
      if (result.error) {
        attempt.fail(result.error);
        return;
      }
      const resolvedCount = result.resolvedCount ?? 0;
      if (resolvedCount > 0) {
        toast.success(format(plural(resolvedCount, dict.appliedToast), { count: resolvedCount }));
      } else {
        toast.error(dict.errorToast);
      }
      if (attempt.shown()) setOpen(false);
    });
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} handle={handle}>
      {!handle && <DialogTrigger render={<Button type="button" variant="outline">{triggerLabel}</Button>} />}
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{dict.dialogTitle}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">{dict.subtitle}</p>
          <div className="flex flex-col gap-2">
            {rows.map((row) => {
              const { suggestions } = mappingSuggestions(row.name, inventoryItems, aliases);
              const suggestedIds = new Set(suggestions.map((s) => s.id));
              const otherItems = [...inventoryItems]
                .filter((i) => !suggestedIds.has(i.id))
                .sort((a, b) => a.name.localeCompare(b.name));
              const orderedItems = [...suggestions, ...otherItems];

              return (
                <div key={row.itemId} className="flex flex-col gap-2 rounded-md border p-2">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <p className="min-w-0 flex-1 line-clamp-2 break-words sm:line-clamp-1 text-sm font-medium" title={row.name}>
                      {row.name}
                    </p>
                    <div className="flex w-fit shrink-0 gap-1 rounded-lg bg-muted p-1">
                      {inventoryItems.length > 0 && (
                        <Button
                          type="button"
                          variant={row.mode === "existing" ? "secondary" : "ghost"}
                          size="sm"
                          onClick={() => updateRow(row.itemId, { mode: "existing" })}
                        >
                          {dict.useExisting}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant={row.mode === "new" ? "secondary" : "ghost"}
                        size="sm"
                        onClick={() => updateRow(row.itemId, { mode: "new" })}
                      >
                        {dict.createNew}
                      </Button>
                      <Button
                        type="button"
                        variant={row.mode === "skip" ? "secondary" : "ghost"}
                        size="sm"
                        onClick={() => updateRow(row.itemId, { mode: "skip" })}
                      >
                        {dict.skip}
                      </Button>
                    </div>
                  </div>

                  {row.mode === "existing" && (
                    <>
                      <ItemCombobox
                        items={orderedItems.map((i) => ({ id: i.id, label: `${i.name} · ${i.category}` }))}
                        value={row.selectedId}
                        onValueChange={(v) => updateRow(row.itemId, { selectedId: v })}
                        ariaLabel={dict.existingItemLabel}
                        emptyMessage={dict.existingItemNoResults}
                      />
                      {attemptedApply && !row.selectedId && (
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
                        id={`resolve-${row.itemId}-new-category`}
                        name="newCategory"
                        items={categories}
                        value={row.newCategory}
                        onValueChange={(v) => updateRow(row.itemId, { newCategory: v })}
                        placeholder={dict.newItemCategoryPlaceholder}
                        maxLength={60}
                        label={dict.newItemCategoryLabel}
                        dict={dict}
                      />
                    </>
                  )}
                </div>
              );
            })}
          </div>
          <DialogFormError state={error.state} />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
            {dict.cancel}
          </Button>
          <Button type="button" onClick={handleApply} disabled={pending}>
            <PendingLabel pending={pending} busy={dict.applying} idle={dict.apply} />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
