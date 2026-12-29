"use client";

// GAP-16: the shared household notes board on the Household page — a flat,
// reverse-chronological list with an add form above it. Each note can be
// edited (GAP-108, in NoteEditDialog), pinned to the top (GAP-61) and deleted;
// no rich text (see notes-actions.ts), but a web address in a note is a link
// (GAP-113). Delete goes through the shared
// ConfirmDialog like every other removal in the app.

import { useActionState, useState, useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";
import { Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { LinkedText } from "@/components/shared/linked-text";
import { NoteEditDialog } from "@/components/household/note-edit-dialog";
import { createNoteAction, deleteNoteAction, setNotePinnedAction } from "@/app/dashboard/household/notes-actions";
import type { ActionState } from "@/lib/actions/auth";
import { NOTE_BODY_MAX_LENGTH } from "@/lib/household-notes";
import { format } from "@/lib/i18n/format";
import type { Dictionary, Locale } from "@/lib/i18n/get-dictionary";
import { PendingLabel } from "@/components/ui/pending-label";

type NotesDict = Dictionary["household"]["notes"];

export type HouseholdNoteRow = {
  id: string;
  body: string;
  // Null once the author has left the household (authorMemberId is
  // onDelete: SetNull) — rendered as dict.formerMember.
  authorName: string | null;
  createdAt: Date;
  pinned: boolean;
};

const initialState: ActionState = {};

export function HouseholdNotes({
  notes,
  dict,
  locale,
}: {
  notes: HouseholdNoteRow[];
  dict: NotesDict;
  locale: Locale;
}) {
  // Controlled rather than relying on React 19's automatic form reset: that
  // reset also fires when the action returns a validation error, which would
  // throw away what the user typed. Clearing it only on success keeps it.
  const [body, setBody] = useState("");
  const [pinPending, startPin] = useTransition();
  // The note being edited, as it was when Edit was tapped. Kept after closing
  // so the sheet can animate out; `session` gives each open a fresh editor.
  const [editing, setEditing] = useState<{ id: string; body: string; session: number; open: boolean } | null>(null);
  // UX-205: a dropped request (offline, a flaky mobile connection) rejects
  // the action's promise. Uncaught, that throws to the dashboard error
  // boundary and takes the board, and the note being typed, with it (M8).
  // Add, pin and delete each catch it and toast instead; unstable_rethrow
  // still lets an expired session's redirect through to the router.
  function togglePin(note: HouseholdNoteRow) {
    startPin(async () => {
      try {
        const result = await setNotePinnedAction(note.id, !note.pinned);
        if (result.error) toast.error(result.error);
      } catch (error) {
        unstable_rethrow(error);
        toast.error(dict.saveFailed);
      }
    });
  }
  const [state, formAction, pending] = useActionState(async (prevState: ActionState, formData: FormData) => {
    let result: ActionState;
    try {
      result = await createNoteAction(prevState, formData);
    } catch (error) {
      unstable_rethrow(error);
      toast.error(dict.saveFailed);
      // The previous state, not an error one: nothing about the note is
      // invalid, so the field shouldn't turn red. `body` is untouched.
      return prevState;
    }
    if (result.error) {
      toast.error(result.error);
    } else {
      setBody("");
      toast.success(dict.addedToast);
    }
    return result;
  }, initialState);

  // Year only when it isn't this year's — most notes are about this week,
  // and "12 Mar 2025" on every row would be noise.
  const currentYear = new Date().getFullYear();
  function formatDate(date: Date) {
    return new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "short",
      ...(date.getFullYear() !== currentYear ? { year: "numeric" } : {}),
    }).format(date);
  }

  return (
    <div className="list-bleed flex flex-col gap-3 rounded-md border p-4">
      <div>
        <h2 className="font-heading text-base font-semibold">{dict.title}</h2>
        <p className="text-sm text-muted-foreground">{dict.description}</p>
      </div>

      <form action={formAction} className="flex flex-col gap-2">
        <Label htmlFor="household-note-body" className="sr-only">
          {dict.bodyLabel}
        </Label>
        <Textarea
          autoComplete="off"
          enterKeyHint="enter"
          id="household-note-body"
          name="body"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder={dict.placeholder}
          maxLength={NOTE_BODY_MAX_LENGTH}
          aria-invalid={state.error ? true : undefined}
          rows={2}
        />
        <div className="flex justify-end">
          <Button type="submit" variant="secondary" disabled={pending || body.trim().length === 0}>
            <PendingLabel pending={pending} busy={dict.adding} idle={dict.add} />
          </Button>
        </div>
      </form>

      {notes.length === 0 ? (
        <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
          {dict.emptyState}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {notes.map((note) => {
            const authorName = note.authorName ?? dict.formerMember;
            return (
              <li key={note.id} className="flex flex-col gap-1 rounded-md border px-3 py-2">
                {/* whitespace-pre-wrap keeps the line breaks people type
                    (a short list, an address); break-words stops a long
                    URL from overflowing the card on a phone. */}
                <p className="whitespace-pre-wrap break-words text-sm">
                  <LinkedText text={note.body} linkLabel={dict.linkAriaLabel} />
                </p>
                {/* The buttons share the byline's row, not the text's: three
                    44 px targets beside the text would leave it half a
                    phone's width. */}
                <div className="flex items-center gap-2">
                  <p className="min-w-0 flex-1 break-words text-xs text-muted-foreground">
                    {note.pinned ? (
                      <span className="mr-1 inline-flex items-center gap-1 font-medium text-foreground">
                        <Pin className="size-3" aria-hidden="true" />
                        {dict.pinned}
                        <span aria-hidden="true"> ·</span>
                      </span>
                    ) : null}
                    {format(dict.byline, { name: authorName, date: formatDate(note.createdAt) })}
                  </p>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0 text-muted-foreground"
                    aria-label={format(dict.editAriaLabel, { name: authorName })}
                    onClick={() =>
                      setEditing((last) => ({ id: note.id, body: note.body, session: (last?.session ?? 0) + 1, open: true }))
                    }
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0 text-muted-foreground"
                    disabled={pinPending}
                    aria-pressed={note.pinned}
                    aria-label={format(note.pinned ? dict.unpinAriaLabel : dict.pinAriaLabel, { name: authorName })}
                    onClick={() => togglePin(note)}
                  >
                    {note.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                  </Button>
                  <ConfirmDialog
                    trigger={
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
                        aria-label={format(dict.deleteAriaLabel, { name: authorName })}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    }
                    title={dict.confirmDelete.title}
                    description={dict.confirmDelete.description}
                    cancelLabel={dict.confirmDelete.cancel}
                    confirmLabel={dict.confirmDelete.confirm}
                    pendingLabel={dict.confirmDelete.confirming}
                    onConfirm={async () => {
                      // Returned as an error so ConfirmDialog toasts it once
                      // and stays open for a retry.
                      try {
                        return await deleteNoteAction(note.id);
                      } catch (error) {
                        unstable_rethrow(error);
                        return { error: dict.saveFailed };
                      }
                    }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {editing && (
        <NoteEditDialog
          key={editing.session}
          note={editing}
          open={editing.open}
          onClose={() => setEditing((current) => current && { ...current, open: false })}
          dict={dict}
        />
      )}
    </div>
  );
}
