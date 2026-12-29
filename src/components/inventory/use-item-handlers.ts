"use client";

import { toast } from "sonner";
import {
  addInventoryItemsToShoppingListAction,
  freezeItemAction,
  markItemEmptyAction,
  markItemOpenedAction,
  undoFreezeItemAction,
  undoMarkItemEmptyAction,
  undoMarkItemOpenedAction,
  type EmptyUndoSnapshot,
} from "@/app/dashboard/inventory/actions";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";
import { undoToastAction } from "@/components/shared/undo-toast-action";
import { format, plural } from "@/lib/i18n/format";
import type { Dictionary, Locale } from "@/lib/i18n/get-dictionary";

// UX-197: the one toast for emptying an item, from a row's menu, the item
// page or the quantity sheet's "All". It names the list when the emptying
// put the item on one (the explicit "& add to shopping list" or the
// low-stock auto-add, which no longer shows its own toast here), and its
// Undo puts the old amount back and takes that row off again, or says why
// it couldn't (the item changed since).
export function showMarkedEmptyToast(
  item: { id: string; name: string },
  result: { listName?: string; undo?: EmptyUndoSnapshot },
  dict: Dictionary["inventory"],
) {
  const message = result.listName
    ? format(dict.markedEmptyAddedToast, { name: item.name, list: result.listName })
    : format(dict.markedEmptyToast, { name: item.name });
  const { undo } = result;
  if (!undo) {
    toast.success(message);
    return;
  }
  toast.success(message, {
    duration: 8000,
    action: undoToastAction({
      label: dict.undoMarkEmpty,
      undo: () => undoMarkItemEmptyAction(item.id, undo),
      undoneMessage: format(dict.markEmptyUndoneToast, { name: item.name }),
      failedMessage: dict.saveFailedToast,
    }),
  });
}

// The mark-empty, mark-opened and freeze clicks of ItemActions, shared by the
// inventory list and the item page (UX-124) so a row and the page it opens
// toast, undo and fail the same way. `run` is the caller's own transition
// starter (the list's and the page's each drive their own pending state).
// UX-231: a request that never arrives is a toast, and the page stays.
export function useItemHandlers({
  dict,
  locale,
  run,
}: {
  dict: Dictionary["inventory"];
  locale: Locale;
  run: (action: () => Promise<void>) => void;
}) {
  // UX-122: leaves stock alone; the toast says when everything was already
  // on the list rather than claiming an add that didn't happen. `onDone`
  // runs after a successful answer (the list clears its bulk selection).
  function addToShoppingList(ids: string[], onDone?: () => void) {
    run(async () => {
      const result = await settleOptimisticAction(() => addInventoryItemsToShoppingListAction(ids), dict.saveFailedToast);
      if (!result) return;
      const list = result.listName ?? "";
      const added = result.added ?? 0;
      if (added === 0) {
        toast.success(format(plural(ids.length, dict.addToList.alreadyToast), { count: ids.length, list }));
      } else {
        toast.success(format(plural(added, dict.addToList.addedToast), { count: added, list }));
      }
      onDone?.();
    });
  }

  function handleMarkEmpty(item: { id: string; name: string }, addToShoppingList: boolean) {
    run(async () => {
      const result = await settleOptimisticAction(
        () => markItemEmptyAction(item.id, addToShoppingList),
        dict.saveFailedToast,
      );
      if (result) showMarkedEmptyToast(item, result, dict);
    });
  }

  // GAP-28: applied straight away with an Undo on the toast (Guardrails'
  // "undo over confirm", same shape as MarkCookedDialog) — the server hands
  // back the fields it overwrote so Undo restores them exactly, plus the
  // openedAt it wrote so a stale Undo can recognise it's no longer current.
  function handleMarkOpened(item: { id: string; name: string }) {
    run(async () => {
      const result = await settleOptimisticAction(() => markItemOpenedAction(item.id), dict.saveFailedToast);
      if (!result?.openedAt || !result.expiresAt || !result.previous) return;
      const { openedAt, previous } = result;
      const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(result.expiresAt);
      toast.success(format(dict.markedOpenedToast, { name: item.name, date }), {
        duration: 8000,
        action: undoToastAction({
          label: dict.undoMarkOpened,
          undo: () => undoMarkItemOpenedAction(item.id, openedAt, previous),
          undoneMessage: format(dict.markOpenedUndoneToast, { name: item.name }),
          failedMessage: dict.saveFailedToast,
        }),
      });
    });
  }

  // GAP-44: same shape as handleMarkOpened: applied straight away, Undo on
  // the toast restores the snapshot unless the item changed since.
  function handleFreeze(item: { id: string; name: string }) {
    run(async () => {
      const result = await settleOptimisticAction(() => freezeItemAction(item.id), dict.saveFailedToast);
      if (!result?.frozenAt || !result.expiresAt || !result.previous) return;
      const { frozenAt, previous } = result;
      const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" }).format(result.expiresAt);
      toast.success(format(dict.frozenToast, { name: item.name, date }), {
        duration: 8000,
        action: undoToastAction({
          label: dict.undoFreeze,
          undo: () => undoFreezeItemAction(item.id, frozenAt, previous),
          undoneMessage: format(dict.freezeUndoneToast, { name: item.name }),
          failedMessage: dict.saveFailedToast,
        }),
      });
    });
  }

  return { addToShoppingList, handleMarkEmpty, handleMarkOpened, handleFreeze };
}
