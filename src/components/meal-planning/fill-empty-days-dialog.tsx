"use client";

import { useState, useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { Shuffle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { PendingLabel } from "@/components/ui/pending-label";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { fillEmptyDaysAction, undoCopyWeekAction } from "@/app/dashboard/meal-planning/planner-actions";
import {
  type DinnerProposal,
  type WeekdayThemes,
  followsTheme,
  nextSwap,
  proposeDinners,
  themeForDay,
} from "@/app/dashboard/meal-planning/fill-empty-days";
import { format, plural } from "@/lib/i18n/format";
import type { RecipeData } from "@/components/meal-planning/types";
import type { RecipeTag } from "@/lib/recipe-tags";
import type { Dictionary } from "@/lib/i18n/get-dictionary";

type MealPlanningDict = Dictionary["mealPlanning"];

export type EmptyDay = { dateKey: string; label: string };

// GAP-45: proposes a dinner for each day with nothing planned, as a preview,
// from the household's favorites first and then its other recipes (UX-97),
// never a recipe whose course rules out dinner and with recipes that fit the
// household's diet leading each group (GAP-94), and a day with a weekday
// theme drawing a recipe with that tag first, its row saying so (GAP-95). The
// proposal is computed here from data the page already loaded and lives only
// in this component's state, so nothing is written until "Add dinners".
// Swapping a row walks to the next unused recipe (nextSwap), so the no-repeat
// rule holds without a free-form picker; Cancel (or closing) discards the lot. Accepting calls
// fillEmptyDaysAction, which re-validates everything, and offers the same
// by-id Undo that "Copy last week" has. Opened from the planner's ⋯ menu so
// the control row stays one row on a phone (UX-21).
export function FillEmptyDaysDialog({
  dict,
  weekStartKey,
  emptyDays,
  recipes,
  plannedRecipeIds,
  requiredTags,
  weekdayTags,
  onClose,
}: {
  dict: MealPlanningDict;
  weekStartKey: string;
  emptyDays: EmptyDay[];
  recipes: RecipeData[];
  plannedRecipeIds: string[];
  // GAP-94: Household.requiredTags, so recipes that fit the diet lead the
  // proposal and the swap order.
  requiredTags: RecipeTag[];
  // GAP-95: Household.weekdayTags, seven entries, Monday first.
  weekdayTags: WeekdayThemes;
  onClose: () => void;
}) {
  const [pending, startTransition] = useTransition();

  const recipeById = new Map(recipes.map((r) => [r.id, r]));
  const planned = new Set(plannedRecipeIds);

  // Mounted only while open (the planner's ⋯ menu item opens it), so the
  // proposal is made fresh from the week as it is now on every open and a
  // cancelled preview never lingers.
  const [proposal, setProposal] = useState<DinnerProposal[]>(() =>
    proposeDinners({
      emptyDays: emptyDays.map((d) => d.dateKey),
      recipes,
      plannedRecipeIds: planned,
      requiredTags,
      weekdayTags,
    }),
  );

  function swap(dateKey: string) {
    setProposal((rows) => {
      const used = new Set([...planned, ...rows.map((r) => r.recipeId)]);
      return rows.map((row) => {
        if (row.dateKey !== dateKey) return row;
        const replacement = nextSwap({
          currentId: row.recipeId,
          recipes,
          usedRecipeIds: used,
          requiredTags,
          theme: themeForDay(row.dateKey, weekdayTags),
        });
        return replacement ? { ...row, recipeId: replacement } : row;
      });
    });
  }

  function accept() {
    startTransition(async () => {
      let result;
      try {
        result = await fillEmptyDaysAction(
          weekStartKey,
          proposal.map((p) => ({ date: p.dateKey, recipeId: p.recipeId })),
        );
      } catch (error) {
        // UX-213: a dropped connection rejects the call. Say so and keep the
        // preview open to try again, rather than hitting the error boundary (M8).
        unstable_rethrow(error);
        toast.error(dict.prepConnectionError);
        return;
      }
      if (result.error) {
        toast.error(result.error);
        return;
      }
      onClose();
      const entryIds = result.entryIds ?? [];
      if (entryIds.length === 0) {
        toast(dict.fillEmptyDaysNothingToast);
        return;
      }
      toast.success(format(plural(entryIds.length, dict.fillEmptyDaysToast), { count: entryIds.length }), {
        duration: 8000,
        action: {
          label: dict.fillEmptyDaysUndo,
          onClick: () => {
            void undoCopyWeekAction(entryIds).then((undoResult) => {
              if (undoResult.error) toast.error(undoResult.error);
              else {
                // No router.refresh(): the undo action revalidated the page.
                toast.success(dict.fillEmptyDaysUndoneToast);
              }
            });
          },
        },
      });
    });
  }

  const dayLabel = new Map(emptyDays.map((d) => [d.dateKey, d.label]));
  const noRecipes = recipes.length === 0;
  const noneLeft = !noRecipes && proposal.length === 0;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{dict.fillEmptyDays}</DialogTitle>
          <DialogDescription>{dict.fillEmptyDaysDescription}</DialogDescription>
        </DialogHeader>

        {noRecipes && <p className="text-sm text-muted-foreground">{dict.fillEmptyDaysNoRecipes}</p>}
        {noneLeft && <p className="text-sm text-muted-foreground">{dict.fillEmptyDaysNoneLeft}</p>}

        {proposal.length > 0 && (
          <ul className="flex flex-col gap-2">
            {proposal.map((row) => {
              const label = dayLabel.get(row.dateKey) ?? row.dateKey;
              const used = new Set([...planned, ...proposal.map((r) => r.recipeId)]);
              const theme = themeForDay(row.dateKey, weekdayTags);
              const recipe = recipeById.get(row.recipeId);
              const canSwap =
                nextSwap({ currentId: row.recipeId, recipes, usedRecipeIds: used, requiredTags, theme }) !== null;
              return (
                <li key={row.dateKey} className="flex items-center gap-2">
                  <span className="w-24 shrink-0 text-sm text-muted-foreground">{label}</span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="break-words text-sm font-medium">{recipe?.name}</span>
                    {/* GAP-95: only when the pick carries the day's tag, so a
                        day whose theme ran out (the fallback) doesn't claim it. */}
                    {theme && followsTheme(recipe, theme) && (
                      <span className="text-sm text-muted-foreground">
                        {format(dict.fillEmptyDaysTheme, { tag: dict.recipeTags[theme] })}
                      </span>
                    )}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    disabled={!canSwap || pending}
                    aria-label={format(dict.fillEmptyDaysSwapAriaLabel, { day: label })}
                    onClick={() => swap(row.dateKey)}
                  >
                    <Shuffle className="size-4" />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {proposal.length > 0 && proposal.length < emptyDays.length && (
          <p className="text-sm text-muted-foreground">{dict.fillEmptyDaysShort}</p>
        )}

        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>{dict.fillEmptyDaysCancel}</DialogClose>
          <Button
            type="button"
            disabled={proposal.length === 0 || pending}
            aria-busy={pending || undefined}
            onClick={accept}
          >
            <PendingLabel pending={pending} busy={dict.fillEmptyDaysAdding} idle={dict.fillEmptyDaysSubmit} />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
