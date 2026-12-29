"use client";

import { toast } from "sonner";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";
import { undoToastAction } from "@/components/shared/undo-toast-action";
import {
  archiveShoppingListAction,
  unarchiveShoppingListAction,
} from "@/app/dashboard/shopping-list/list-actions";

// UX-49: archiving a list used to be silent. It's one tap and easily
// mistaken for something else, so it now says what happened and offers the
// way back (DESIGN.md: prefer undo for frequent, low-stakes actions).
// Archiving is a status change, so Undo is the ordinary unarchive.
export async function archiveListWithUndo(
  listId: string,
  dict: { listArchivedToast: string; undo: string; saveFailedToast: string },
): Promise<void> {
  const result = await settleOptimisticAction(() => archiveShoppingListAction(listId), dict.saveFailedToast);
  if (!result) return;
  toast(dict.listArchivedToast, {
    action: undoToastAction({
      label: dict.undo,
      undo: () => unarchiveShoppingListAction(listId),
      failedMessage: dict.saveFailedToast,
    }),
  });
}
