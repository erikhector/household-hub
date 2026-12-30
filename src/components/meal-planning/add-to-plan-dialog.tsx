"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarPlus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import { DialogFormError, useDialogFormAction } from "@/components/shared/use-dialog-form-action";
import { keepFormOnReset } from "@/components/shared/keep-form-on-reset";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  type DialogHandle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { addMealEntryAction } from "@/app/dashboard/meal-planning/planner-actions";
import { MEAL_TYPES, type MealType } from "@/app/dashboard/meal-planning/meal-types";
import { getWeekStart, parseDateKey, toDateKey } from "@/app/dashboard/meal-planning/date-utils";
import { format } from "@/lib/i18n/format";
import { MissingDietBadges } from "@/components/meal-planning/missing-diet-badges";
import type { RecipeTag } from "@/lib/recipe-tags";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { PendingLabel } from "@/components/ui/pending-label";

type MealPlanningDict = Dictionary["mealPlanning"];

type MealTypeLabelKey = "mealTypeBreakfast" | "mealTypeLunch" | "mealTypeDinner" | "mealTypeSnack";

const mealTypeDictKey: Record<MealType, MealTypeLabelKey> = {
  BREAKFAST: "mealTypeBreakfast",
  LUNCH: "mealTypeLunch",
  DINNER: "mealTypeDinner",
  SNACK: "mealTypeSnack",
};

// Opened from the "Cook now" tab (see cook-now-list.tsx), which — unlike the
// week planner's own MealEntryDialog — has no day/slot the recipe is already
// scoped to, so date and meal type are picked here instead of arriving as
// fixed hidden inputs. Reuses addMealEntryAction directly; the week the entry
// lands in is derived from the picked date rather than the week currently
// shown in the Planner tab, so a date outside that week won't appear there
// until the user navigates to it — the success toast below calls that out
// explicitly (with a shortcut straight there) whenever it happens. See D3 in
// docs/archive/UX_AUDIT_IMPLEMENTATION_PLAN.md.
export function AddToPlanDialog({
  dict,
  recipeId,
  recipeName,
  defaultPortions,
  recipeTags,
  requiredTags,
  defaultMealType,
  plannerWeekStartKey,
  defaultDate,
  hint,
  preparedBatchId,
  controlled,
  handle,
}: {
  dict: MealPlanningDict;
  recipeId: string;
  recipeName: string;
  defaultPortions: number;
  // GAP-71: with the household's required tags, a "Not nut-free" warning
  // under the title when the recipe lacks one. Optional: callers without the
  // recipe's tags (Plan leftovers, Cook now) show none.
  recipeTags?: readonly RecipeTag[];
  requiredTags?: readonly RecipeTag[];
  // GAP-72: the recipe's first course (Recipe.mealTypes[0]); Dinner without.
  defaultMealType?: MealType;
  plannerWeekStartKey: string;
  // GAP-39: "Plan leftovers" opens this same dialog prefilled with a day
  // (instead of today) and a line saying why, from a toast action rather
  // than a button, so it's opened and closed by its parent, with no
  // trigger of its own. Mount it with a fresh `key` per use, since the
  // fields only read their defaults on mount.
  defaultDate?: string;
  hint?: string;
  // GAP-49: Plan leftovers' leftovers are a meal-prep batch, so the slot
  // this plans eats from it (addMealEntryAction links it on confirm).
  preparedBatchId?: string;
  controlled?: { open: boolean; onOpenChange: (open: boolean) => void };
  // PERF-26: opened through a handle by an opener the page keeps in its own
  // chunk (LazyAddToPlan), so this dialog's code can load on first use. Like
  // `controlled`, it has no trigger of its own.
  handle?: DialogHandle;
}) {
  const router = useRouter();
  const [ownOpen, setOwnOpen] = useState(false);
  const open = controlled ? controlled.open : ownOpen;
  const setOpen = controlled ? controlled.onOpenChange : setOwnOpen;
  const [date, setDate] = useState(() => defaultDate ?? toDateKey(new Date()));
  const [mealType, setMealType] = useState<MealType>(defaultMealType ?? "DINNER");
  const [portions, setPortions] = useState(String(defaultPortions));

  const weekStartKey = toDateKey(getWeekStart(parseDateKey(date)));
  // UX-183b: a missing date is worded under the field in the page's language
  // (`noValidate`), not by the browser's own bubble.
  const req = useRequiredFields();

  const { state, formAction, pending, clearError } = useDialogFormAction(async (prevState, formData) => {
    const result = await addMealEntryAction(prevState, formData);
    if (!result.error) {
      if (weekStartKey === plannerWeekStartKey) {
        toast.success(format(dict.addedToPlanToast, { recipe: recipeName }));
      } else {
        toast.success(format(dict.addedToPlanDifferentWeekToast, { recipe: recipeName }), {
          action: {
            label: dict.viewThatWeek,
            onClick: () => router.push(`/dashboard/meal-planning?week=${weekStartKey}`),
          },
        });
      }
    }
    return result;
  }, {
    open,
    // UX-237: every call plans another meal, so a lost request asks to check
    // the plan before trying again.
    failedMessage: dict.planUnconfirmed,
    onSaved: () => setOpen(false),
  });

  // The recipe sheet keeps this dialog mounted between opens, so a course edited
  // in the meantime would otherwise show the stale one, and the last attempt's
  // error would greet the next. Both start over each time it opens (adjusting
  // state during render, not in an effect).
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setMealType(defaultMealType ?? "DINNER");
      clearError();
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen} handle={handle}>
      {!controlled && !handle && (
        <DialogTrigger
          render={
            <Button type="button" variant="outline" size="sm">
              <CalendarPlus className="size-4" />
              {dict.addToPlanButton}
            </Button>
          }
        />
      )}
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{format(dict.addToPlanDialogTitle, { recipe: recipeName })}</DialogTitle>
        </DialogHeader>
        {hint && <p className="text-sm text-muted-foreground">{hint}</p>}
        {recipeTags && requiredTags && requiredTags.length > 0 && (
          <div className="flex flex-wrap gap-1 empty:hidden">
            <MissingDietBadges dict={dict} recipeTags={recipeTags} requiredTags={requiredTags} />
          </div>
        )}
        <form
          action={formAction}
          onSubmit={(event) => {
            req.check(event, [{ name: "date", id: "add-to-plan-date", message: dict.dateRequired }]);
          }}
          onReset={keepFormOnReset}
          onInput={req.onInput}
          noValidate
          className="flex flex-col gap-4"
        >
          <input type="hidden" name="recipeId" value={recipeId} />
          <input type="hidden" name="weekStartDate" value={weekStartKey} />
          <input type="hidden" name="mealType" value={mealType} />
          {preparedBatchId && <input type="hidden" name="preparedBatchId" value={preparedBatchId} />}

          <div className="flex flex-col gap-2">
            <Label htmlFor="add-to-plan-date">{dict.dateLabel}</Label>
            <Input
              id="add-to-plan-date"
              name="date"
              type="date"
              value={date}
              onChange={(e) => {
                if (e.target.value) setDate(e.target.value);
              }}
              required
              aria-invalid={req.messageFor("date") ? true : undefined}
              aria-describedby={req.messageFor("date") ? fieldErrorId("add-to-plan-date") : undefined}
            />
            <FieldError fieldId="add-to-plan-date">{req.messageFor("date")}</FieldError>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="add-to-plan-meal-type">{dict.mealTypeLabel}</Label>
            <Select value={mealType} onValueChange={(v) => setMealType((v as MealType) ?? "DINNER")}>
              <SelectTrigger id="add-to-plan-meal-type" className="w-full">
                <SelectValue>{dict[mealTypeDictKey[mealType]]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {MEAL_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {dict[mealTypeDictKey[type]]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="add-to-plan-portions">{dict.portionsLabel}</Label>
            <Input
              enterKeyHint="done"
              id="add-to-plan-portions"
              name="portions"
              type="number"
              inputMode="numeric"
              min={1}
              max={1000}
              step={1}
              value={portions}
              onChange={(e) => setPortions(e.target.value)}
              className="w-24"
            />
          </div>

          <DialogFormError state={state} />
          <DialogFooter>
            <Button type="submit" disabled={pending}>
              <PendingLabel pending={pending} busy={dict.adding} idle={dict.addToPlanSubmit} />
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
