"use server";

// GAP-16: the shared household notes board on the Household page. Add,
// edit (GAP-108), delete and pin (GAP-61); no rich text. Same household-scoping
// convention as src/app/dashboard/tasks/actions.ts: requireHousehold() first,
// every query/mutation filtered by householdId from the session, never a
// household id from the client. Deliberately not a notification trigger — a
// bell badge must mean something's wrong, and a note is just something you
// check when you open the page.

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import type { ActionState } from "@/lib/actions/auth";
import { fail, toFriendlyError, v, zodFail } from "@/lib/actions/errors";
import { NOTE_BODY_MAX_LENGTH, NOTE_PIN_MAX, normalizeNoteBody } from "@/lib/household-notes";

// Shared by add and edit. Normalized before the length check, not after.
const noteSchema = z.object({
  body: z
    .string()
    .transform(normalizeNoteBody)
    .pipe(z.string().min(1, v("noteEmpty")).max(NOTE_BODY_MAX_LENGTH, v("householdNoteTooLong"))),
});

export async function createNoteAction(
  _prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { household, userId } = await requireHousehold();

  const parsed = noteSchema.safeParse({ body: formData.get("body") ?? "" });
  if (!parsed.success) {
    return zodFail(parsed.error);
  }

  try {
    // The author is resolved from the session, not the form, so a note can
    // never be attributed to someone else. `?? null` rather than an error:
    // requireHousehold already proved the membership exists, so a miss here
    // is only a removal racing this request, and an unattributed note (shown
    // as "former member") beats losing what the user just typed.
    const member = await prisma.householdMember.findFirst({
      where: { householdId: household.id, userId },
      select: { id: true },
    });
    await prisma.householdNote.create({
      data: {
        householdId: household.id,
        authorMemberId: member?.id ?? null,
        body: parsed.data.body,
      },
    });
  } catch (error) {
    return toFriendlyError(error);
  }

  revalidatePath("/dashboard/household");
  return {};
}

// GAP-108: change a note's text, and only that: the author, date and pin stay
// whoever edits, since the name says who posted the note, not who last changed
// it. Same permission as delete and pin: any member. Bound to the note's id by
// the editor. Unlike those two, a note that isn't there (deleted meanwhile, or
// another household's id) is an error, not a silent no-op: the caller is
// holding text that was not saved. The page is refreshed then too, so the
// deleted note leaves the list behind the editor.
export async function updateNoteAction(
  noteId: string,
  _prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { household } = await requireHousehold();

  const parsed = noteSchema.safeParse({ body: formData.get("body") ?? "" });
  if (!parsed.success) {
    return zodFail(parsed.error);
  }

  let count: number;
  try {
    ({ count } = await prisma.householdNote.updateMany({
      where: { id: noteId, householdId: household.id },
      data: { body: parsed.data.body },
    }));
  } catch (error) {
    return toFriendlyError(error);
  }

  revalidatePath("/dashboard/household");
  return count === 0 ? await fail("householdNoteNotFound") : {};
}

// Any member may delete any note, not just its author or the owner — same
// as deleteShoppingListAction. The board is shared household scratch space
// (a note is often cleared by whoever dealt with it), and gating it would
// strand notes written by members who've since left. deleteMany scoped by
// householdId makes a forged id from another household a silent no-op.
export async function deleteNoteAction(noteId: string): Promise<ActionState> {
  const { household } = await requireHousehold();

  try {
    await prisma.householdNote.deleteMany({
      where: { id: noteId, householdId: household.id },
    });
  } catch (error) {
    return toFriendlyError(error);
  }

  revalidatePath("/dashboard/household");
  return {};
}

// GAP-61: pin or unpin a note. Same permission as delete: any member, since
// the board is shared scratch space and a pin is just ordering. At most
// NOTE_PIN_MAX notes may be pinned so the pins don't become the feed again;
// the count is read then written without a lock, so two members pinning at
// the same instant could overshoot by one, which is harmless for a soft cap.
// Scoped by householdId from the session, so a forged id from another
// household is a silent no-op.
export async function setNotePinnedAction(noteId: string, pinned: boolean): Promise<ActionState> {
  const { household } = await requireHousehold();

  try {
    if (pinned) {
      // Excluding this note makes re-pinning an already pinned one (a double
      // click) a refresh rather than a cap error at exactly the limit.
      const others = await prisma.householdNote.count({
        where: { householdId: household.id, pinnedAt: { not: null }, id: { not: noteId } },
      });
      if (others >= NOTE_PIN_MAX) return await fail("notePinLimit");
    }
    await prisma.householdNote.updateMany({
      where: { id: noteId, householdId: household.id },
      data: { pinnedAt: pinned ? new Date() : null },
    });
  } catch (error) {
    return toFriendlyError(error);
  }

  revalidatePath("/dashboard/household");
  return {};
}
