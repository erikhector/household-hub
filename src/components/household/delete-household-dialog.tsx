"use client";

import { useState, useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { deleteHouseholdAction, getHouseholdDeleteEligibilityAction } from "@/lib/actions/household";
import { format } from "@/lib/i18n/format";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { PendingLabel } from "@/components/ui/pending-label";

export function DeleteHouseholdDialog({
  householdId,
  householdName,
  dict,
  requestFailed,
}: {
  /** The household this dialog names, so the delete can refuse if the
   * session has moved on to another one. It doesn't choose what's deleted. */
  householdId: string;
  householdName: string;
  dict: Dictionary["household"]["delete"];
  /** `errors.requestFailed`, for a request that never arrives (UX-220). */
  requestFailed: string;
}) {
  const [open, setOpen] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [isPending, startTransition] = useTransition();
  const [isChecking, startCheckTransition] = useTransition();
  const [blockedReason, setBlockedReason] = useState<string | null>(null);

  // UX-220: a dropped connection rejects the action. Uncaught, that throws to
  // the dashboard error boundary and takes the page with it (M8). A delete
  // that works redirects, which is a rejection too, so it goes on to the
  // router first.
  function toastFailedRequest(error: unknown) {
    unstable_rethrow(error);
    toast.error(requestFailed);
  }

  // Checked up front, before the type-to-confirm flow ever opens, so a sole
  // owner learns this is blocked immediately instead of after typing the
  // household's name to confirm — see A9 in docs/archive/UX_AUDIT_IMPLEMENTATION_PLAN.md.
  function handleTriggerClick() {
    startCheckTransition(async () => {
      try {
        const result = await getHouseholdDeleteEligibilityAction();
        if (result.blocked) {
          setBlockedReason(result.reason ?? null);
        } else {
          setOpen(true);
        }
      } catch (error) {
        toastFailedRequest(error);
      }
    });
  }

  function handleDelete() {
    startTransition(async () => {
      try {
        const result = await deleteHouseholdAction(householdId);
        if (result.error) {
          toast.error(result.error);
          setOpen(false);
        }
      } catch (error) {
        // The dialog stays open, name typed, so a retry is one tap (as
        // ConfirmDialog does). The delete may have gone through with only
        // its answer lost; passing householdId makes that retry safe.
        toastFailedRequest(error);
      }
    });
  }

  return (
    <>
      <Button variant="destructive" disabled={isChecking} onClick={handleTriggerClick}>
        {isChecking ? dict.checking : dict.trigger}
      </Button>

      <Dialog open={blockedReason !== null} onOpenChange={(next) => !next && setBlockedReason(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{dict.blockedTitle}</DialogTitle>
            <DialogDescription>{blockedReason}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>{dict.blockedClose}</DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setConfirmText("");
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="break-words">{format(dict.title, { name: householdName })}</DialogTitle>
            <DialogDescription>{dict.description}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor="confirm-household-name" className="break-words">
              {format(dict.confirmLabel, { name: householdName })}
            </Label>
            <Input
              id="confirm-household-name"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="done"
            />
          </div>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>{dict.cancel}</DialogClose>
            <Button
              variant="destructive"
              disabled={isPending || confirmText.trim() !== householdName.trim()}
              onClick={handleDelete}
            >
              <Trash2 className="size-4" />
              <PendingLabel pending={isPending} busy={dict.deleting} idle={dict.confirmButton} />
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
