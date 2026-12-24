"use client";

import { useActionState, useState, useTransition } from "react";
import { Percent, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PendingLabel } from "@/components/ui/pending-label";
import { guardFormAction } from "@/components/shared/guard-form-action";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";
import { evenSplitAmounts } from "@/components/budget/split-amounts";
import {
  clearDefaultSplitAction,
  restoreDefaultSplitAction,
  setDefaultSplitAction,
} from "@/lib/actions/default-split";
import { format, plural } from "@/lib/i18n/format";
import type { ActionState } from "@/lib/actions/auth";
import type { Dictionary } from "@/lib/i18n/get-dictionary";

type Member = { id: string; displayName: string; defaultSplitWeight: number | null };

const initialState: ActionState = {};

/** Whole percentages that add up to 100, as even as they go (34/33/33):
 * what the form offers before any default is saved. */
function evenWeights(members: Member[]): Record<string, string> {
  const even = evenSplitAmounts(1, members.length);
  return Object.fromEntries(members.map((m, i) => [m.id, String(Math.round((even[i] ?? 0) * 100))]));
}

function savedWeights(members: Member[]): Record<string, string> {
  return Object.fromEntries(members.map((m) => [m.id, String(m.defaultSplitWeight ?? 0)]));
}

/** A field's whole percentage; anything else counts as 0, like the share
 * grids' live totals (the action rejects it on save). */
function toPercent(value: string): number {
  return /^\d{1,3}$/.test(value.trim()) ? Number(value.trim()) : 0;
}

// GAP-93's card, beside the budget month on the Household page: the
// household's saved default split, as a whole percentage per member, that
// every new split in the budget dialogs starts from (seedShares,
// src/components/budget/split-amounts.ts). Only rendered with more than one
// member (nothing to split otherwise). Owner-only, which
// setDefaultSplitAction enforces server-side too; contributors see the
// saved split read-only. Saves on an explicit button rather than on change,
// since the shares only make sense once they add up to 100: the running
// "left to assign" line works like ShareRemainderNote's in the share grids.
export function DefaultSplitSetting({
  members,
  canEdit,
  dict,
  requestFailed,
}: {
  members: Member[];
  canEdit: boolean;
  dict: Dictionary["household"]["defaultSplit"];
  /** `errors.requestFailed`, for a save that never arrives (UX-220). */
  requestFailed: string;
}) {
  const hasDefault = members.some((m) => m.defaultSplitWeight != null);
  const [weights, setWeights] = useState(() => (hasDefault ? savedWeights(members) : evenWeights(members)));
  const [clearing, startClearing] = useTransition();
  const [state, formAction, saving] = useActionState(
    // UX-220: a dropped connection is an error line, not the crash page.
    guardFormAction(async (prev: ActionState, formData: FormData) => {
      const result = await setDefaultSplitAction(prev, formData);
      if (!result.error) toast.success(dict.savedToast);
      return result;
    }, requestFailed),
    initialState,
  );

  const remainder = 100 - members.reduce((sum, m) => sum + toPercent(weights[m.id] ?? ""), 0);
  // Someone who joined after the default was saved: their share is 0 %
  // until the owner gives them one, never guessed.
  const unset = hasDefault ? members.filter((m) => m.defaultSplitWeight == null) : [];
  // The saved shares add up to less than 100 only when a member who had a
  // share has left (every save sums to 100). weightedSplitAmounts still
  // splits new bills by the remaining shares relative to each other, but
  // the card says why it shows a gap and won't save until it's closed.
  const savedTotal = members.reduce((sum, m) => sum + (m.defaultSplitWeight ?? 0), 0);
  const memberLeft = hasDefault && savedTotal < 100 && remainder !== 0;

  // One tap wipes every member's percentage, so it's undoable (DESIGN.md,
  // User control: prefer undo for low-stakes actions; the same toast-with-
  // Undo as archiving a shopping list). The snapshot is what was saved, not
  // what's typed, and goes back through restoreDefaultSplitAction, which
  // keeps unset members unset rather than forcing a 100 % sum.
  function handleClear() {
    const snapshot = members.map((m) => ({ memberId: m.id, weight: m.defaultSplitWeight }));
    startClearing(async () => {
      const result = await settleOptimisticAction(() => clearDefaultSplitAction(), requestFailed);
      if (!result) return;
      setWeights(evenWeights(members));
      toast.success(dict.clearedToast, {
        action: {
          label: dict.undo,
          onClick: () => {
            void settleOptimisticAction(() => restoreDefaultSplitAction(snapshot), requestFailed).then((undone) => {
              if (undone) setWeights(savedWeights(members));
            });
          },
        },
      });
    });
  }

  const showFields = canEdit || hasDefault;

  return (
    <form action={formAction} className="list-bleed flex flex-col gap-3 rounded-md border p-4">
      <div className="flex flex-col gap-1">
        <h2 className="flex items-center gap-2 font-heading text-base font-semibold">
          <Percent className="size-4 shrink-0" />
          {dict.title}
        </h2>
        <p className="text-sm text-muted-foreground">{dict.description}</p>
      </div>
      {!hasDefault && <p className="text-sm">{dict.evenNote}</p>}
      {showFields && (
        <div className="flex flex-col gap-2">
          {members.map((m, i) => {
            const id = `default-split-${m.id}`;
            return (
              <div key={m.id} className="flex items-center gap-2">
                <input type="hidden" name="memberId" value={m.id} />
                <Label htmlFor={id} className="min-w-0 flex-1 truncate" title={m.displayName}>
                  {m.displayName}
                </Label>
                <Input
                  id={id}
                  name="weight"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  autoComplete="off"
                  enterKeyHint={i === members.length - 1 ? "done" : "next"}
                  maxLength={3}
                  className="w-20 shrink-0 text-right"
                  value={weights[m.id] ?? ""}
                  onChange={(e) => setWeights((prev) => ({ ...prev, [m.id]: e.target.value }))}
                  disabled={!canEdit}
                  aria-label={format(dict.shareAriaLabel, { name: m.displayName })}
                />
                <span aria-hidden className="w-4 shrink-0 text-sm text-muted-foreground">
                  %
                </span>
              </div>
            );
          })}
          {/* Always mounted so a screen reader hears the change as the
              shares are typed, like ShareRemainderNote. */}
          <p
            aria-live="polite"
            className={remainder < 0 ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
          >
            {remainder > 0 && format(dict.leftHint, { percent: remainder })}
            {remainder < 0 && format(dict.overWarning, { percent: -remainder })}
          </p>
          {memberLeft && (
            <p className="flex items-start gap-1.5 text-sm text-warning">
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              {dict.memberLeftNote}
            </p>
          )}
          {unset.length > 0 && (
            <p className="flex items-start gap-1.5 text-sm text-warning">
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              {format(plural(unset.length, dict.unsetMembers), {
                names: unset.map((m) => m.displayName).join(", "),
              })}
            </p>
          )}
        </div>
      )}
      {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
      {canEdit ? (
        <div className="flex flex-col gap-2 sm:flex-row">
          {/* Outline, not primary: the page's one primary action is Invite
              member (DESIGN.md, Hierarchy). */}
          <Button
            type="submit"
            variant="outline"
            disabled={saving || clearing || remainder !== 0}
            className="w-full sm:w-auto"
          >
            <PendingLabel pending={saving} busy={dict.saving} idle={dict.save} />
          </Button>
          {hasDefault && (
            <Button
              type="button"
              variant="outline"
              disabled={saving || clearing}
              onClick={handleClear}
              className="w-full sm:w-auto"
            >
              <PendingLabel pending={clearing} busy={dict.clearing} idle={dict.clear} />
            </Button>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{dict.ownerOnlyHint}</p>
      )}
      <p className="text-sm text-muted-foreground">{dict.hint}</p>
    </form>
  );
}
