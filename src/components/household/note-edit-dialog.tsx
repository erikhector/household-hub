"use client";

// GAP-108: the editor for one note on the household board. Text only: who
// wrote it, when and its pin aren't part of the form and don't change.
// The board mounts it, not the note's row, because a refresh can drop the
// row (someone else deleted the note) while its text is still being typed
// here. For the same reason `note` is the row as it was when Edit was tapped.
// Mounted afresh for each open (the board keys it), so an old error or draft
// never shows up in the next edit.

import { useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { PendingLabel } from "@/components/ui/pending-label";
import { Textarea } from "@/components/ui/textarea";
import { guardFormAction } from "@/components/shared/guard-form-action";
import { updateNoteAction } from "@/app/dashboard/household/notes-actions";
import type { ActionState } from "@/lib/actions/auth";
import { NOTE_BODY_MAX_LENGTH } from "@/lib/household-notes";
import type { Dictionary } from "@/lib/i18n/get-dictionary";

const initialState: ActionState = {};

export function NoteEditDialog({
  note,
  open,
  onClose,
  dict,
}: {
  note: { id: string; body: string };
  open: boolean;
  onClose: () => void;
  dict: Dictionary["household"]["notes"];
}) {
  const [body, setBody] = useState(note.body);
  const [state, formAction, pending] = useActionState(
    // A dropped request becomes an error line here too (M8), so every way a
    // save can fail leaves the editor open with what was typed.
    guardFormAction(async (prevState: ActionState, formData: FormData) => {
      const result = await updateNoteAction(note.id, prevState, formData);
      if (!result.error) onClose();
      return result;
    }, dict.saveFailed),
    initialState,
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next, eventDetails) => {
        if (next) return;
        // Not while saving: if that save then failed, the text would be gone.
        if (pending) eventDetails.cancel();
        else onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{dict.edit.title}</DialogTitle>
        </DialogHeader>
        <form action={formAction} className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor="household-note-edit-body">{dict.edit.bodyLabel}</Label>
            <Textarea
              autoComplete="off"
              enterKeyHint="enter"
              id="household-note-edit-body"
              name="body"
              rows={6}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              maxLength={NOTE_BODY_MAX_LENGTH}
              aria-describedby={state.error ? "household-note-edit-error" : undefined}
            />
            {state.error && (
              <p id="household-note-edit-error" role="alert" className="text-sm text-destructive">
                {state.error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
              {dict.edit.cancel}
            </Button>
            <Button type="submit" disabled={pending || body.trim().length === 0}>
              <PendingLabel pending={pending} busy={dict.edit.saving} idle={dict.edit.save} />
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
