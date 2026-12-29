"use client";

import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";

const UNDO_WINDOW_MS = 8000;

/**
 * The Undo button of a "done" toast whose undo is a request of its own.
 * Tapping it closes that toast, so when the request never arrives (UX-231)
 * the error toast carries the same Undo: otherwise the way back would be
 * gone with the connection. The action's own refusal (the item changed
 * since) is final, so that one has no button.
 */
export function undoToastAction({
  label,
  undo,
  undoneMessage,
  failedMessage,
}: {
  label: string;
  undo: () => Promise<{ error?: string }>;
  undoneMessage: string;
  failedMessage: string;
}): { label: string; onClick: () => void } {
  const run = async () => {
    let result: { error?: string };
    try {
      result = await undo();
    } catch (error) {
      unstable_rethrow(error);
      toast.error(failedMessage, { duration: UNDO_WINDOW_MS, action });
      return;
    }
    if (result.error) toast.error(result.error);
    else toast.success(undoneMessage);
  };
  const action = { label, onClick: () => void run() };
  return action;
}
