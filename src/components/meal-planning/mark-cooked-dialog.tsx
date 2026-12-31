"use client";

import { useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  type DialogHandle,
} from "@/components/ui/dialog";
import {
  markMealEntryCookedAction,
  markRecipeCookedTodayAction,
  previewCookedIngredientsAction,
  previewCookedRecipeAction,
  undoMarkMealEntryCookedAction,
  undoMarkRecipeCookedTodayAction,
} from "@/app/dashboard/meal-planning/cooking-actions";
import { mealTypeForCook, type MealType } from "@/app/dashboard/meal-planning/meal-types";
import { todayLocalDateKey, toLocalDateKey } from "@/lib/local-date";
import { PortionStepper } from "@/components/meal-planning/portion-stepper";
import { undoAutoAddedItemsAction } from "@/app/dashboard/shopping-list/item-actions";
import { Input } from "@/components/ui/input";
import { Radio } from "@/components/ui/radio";
import { suggestLeftoversDayAction } from "@/app/dashboard/meal-planning/planner-actions";
import { toDateKey } from "@/app/dashboard/meal-planning/date-utils";
import { format, plural } from "@/lib/i18n/format";
import type {
  CookPickerItemData,
  MealPlanEntryData,
  NotCountedIngredientData,
} from "@/components/meal-planning/types";
import type { ActionState } from "@/lib/actions/auth";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import {
  CookedIngredientsChecklist,
  toReviewItems,
  type ReviewItem,
} from "@/components/meal-planning/cooked-ingredients-checklist";
import { NotCountedIngredients } from "@/components/meal-planning/not-counted-ingredients";
import { PreviewError } from "@/components/meal-planning/preview-error";
import { PendingLabel } from "@/components/ui/pending-label";
import { guardRequest } from "@/components/shared/guard-request";
import { DialogFormError, useDialogFormAction } from "@/components/shared/use-dialog-form-action";
import { keepFormOnReset } from "@/components/shared/keep-form-on-reset";
import { undoToastAction } from "@/components/shared/undo-toast-action";

type MealPlanningDict = Dictionary["mealPlanning"];

const mealTypeDictKey = {
  BREAKFAST: "mealTypeBreakfast",
  LUNCH: "mealTypeLunch",
  DINNER: "mealTypeDinner",
  SNACK: "mealTypeSnack",
} as const satisfies Record<MealType, keyof MealPlanningDict>;

// GAP-39: what "Plan leftovers" hands up to WeekPlanner, which owns the
// add-to-plan dialog it opens. It can't live here: once the meal is cooked
// the row swaps this component for the cooked badge, which unmounts it
// before the household has had a chance to tap the toast. GAP-49: the
// leftovers are a meal-prep batch now, so the slot it plans eats from it.
export type PlanLeftoversRequest = {
  recipeId: string;
  recipeName: string;
  batchId: string;
  date: string;
  servings: number;
};

// Kitchen loop: what is being marked cooked. A planned meal (the planner),
// or a recipe cooked without planning (the recipe sheet's "I cooked this",
// and Cook mode's Done from the Recipes tab): that one asks for portions
// and creates today's meal only on confirm (markRecipeCookedTodayAction),
// so everything below the preview is the planned meal's own flow.
type CookTarget =
  | { entry: MealPlanEntryData; recipe?: undefined }
  | { recipe: { id: string; name: string; servings: number; mealTypes?: MealType[] }; entry?: undefined };

// The recipe mode's portions stepper tops out where Pick meals' does.
const MAX_COOKED_PORTIONS = 99;

export function MarkCookedDialog({
  dict,
  locale,
  entry,
  recipe,
  onPlanLeftovers,
  plannedDayLabel,
  cookedToday = false,
  handle,
  onDismissed,
}: {
  dict: MealPlanningDict;
  locale: string;
  /** Planned meals only; the recipe sheet has no planner to plan them on
   * (the leftovers still land in Meal prep). */
  onPlanLeftovers?: (request: PlanLeftoversRequest) => void;
  /** GAP-114: the meal's day ("Mon, Dec 28"), offered under "Cooked on" when
   * a meal from an earlier day has leftovers. Left out by week picks' "Mark
   * as cooked today", which has already said when. */
  plannedDayLabel?: string;
  /** Opened by Cook mode's Done: "Cooked on" starts on today, not the
   * planned day. */
  cookedToday?: boolean;
  /** Opened from the planner row's sheet, so no trigger of its own. */
  handle: DialogHandle;
  /** Week picks: closed without marking it cooked (Escape, the X, a swipe
   * or back). A successful cook closes it without calling this. */
  onDismissed?: () => void;
} & CookTarget) {
  const [open, setOpen] = useState(false);
  // Recipe mode: portions (default the recipe's servings), and today's slot
  // on the cook's own clock, taken when the dialog opens.
  const defaultPortions = recipe ? Math.min(Math.max(recipe.servings, 1), MAX_COOKED_PORTIONS) : 0;
  const [portions, setPortions] = useState(defaultPortions);
  const [slot, setSlot] = useState<{ date: string; mealType: MealType } | null>(null);
  const [isPreviewPending, startPreviewTransition] = useTransition();
  const [items, setItems] = useState<ReviewItem[] | null>(null);
  // The ingredients the preview couldn't count, and what "Same as…" picks
  // from. Keyed per preview so their choices reset with it.
  const [notCounted, setNotCounted] = useState<{
    id: number;
    rows: NotCountedIngredientData[];
    pickerItems: CookPickerItemData[];
  }>({ id: 0, rows: [], pickerItems: [] });
  const [previewError, setPreviewError] = useState<string | null>(null);
  // Controlled (like the quantity inputs) so a rejected submit doesn't wipe
  // what was typed — React resets an uncontrolled form after its action runs.
  const [leftoverServings, setLeftoverServings] = useState("");
  // GAP-114: today on the user's own clock, taken when the dialog opens, and
  // the "Cooked on" they picked (null until they do, so it follows whatever
  // opened the dialog).
  const [openedOn, setOpenedOn] = useState("");
  const [pickedCookDay, setPickedCookDay] = useState<"planned" | "today" | null>(null);
  const cookDay = pickedCookDay ?? (cookedToday ? "today" : "planned");
  // Only leftovers carry the day, so without any it isn't asked.
  const asksCookDay = !!entry && !!plannedDayLabel && entry.date < openedOn && Number(leftoverServings) > 0;
  // GAP-49: a meal planned from a meal-prep batch was cooked when the batch
  // was, so "Eaten" only marks it consumed: no ingredient checklist (the
  // batch's own ingredients came off at prep time) and no leftovers field.
  const fromBatch = !!entry?.preparedBatchId;
  // Recipe mode's double-submit guard (see the action below); reset each
  // time the dialog opens.
  const cookedRef = useRef(false);

  const { state, formAction, pending, clearError } = useDialogFormAction(async (prevState, formData) => {
    // Recipe mode: this dialog already cooked once since it opened (a double
    // tap or a second Enter queued behind the first). useActionState runs
    // submits one after another, so the second sees this and does nothing,
    // rather than cooking — and creating a meal — a second time.
    if (!entry && cookedRef.current) return prevState;
    const result: Awaited<ReturnType<typeof markRecipeCookedTodayAction>> = entry
      ? await markMealEntryCookedAction(prevState, formData)
      : await markRecipeCookedTodayAction(prevState, formData);
    if (!result.error) cookedRef.current = true;
    // Recipe mode: the meal the cook marked, and whether it created it (its
    // Undo removes it again) or cooked one already planned for today (its
    // Undo only un-cooks it, like the planner's).
    const cookedEntryId = result.entryId;
    const entryCreated = result.entryCreated === true;
    if (!result.error && fromBatch && entry) {
      // No item rows on purpose, even if the entry was edited since the
      // dialog opened: nothing was deducted, so Undo must credit nothing back.
      toast.success(dict.prepEatenToast, {
        duration: 8000,
        action: undoToastAction({
          label: dict.undoMarkCooked,
          undo: () => undoMarkMealEntryCookedAction(entry.id, [], undefined),
          undoneMessage: dict.prepEatenUndoneToast,
          failedMessage: dict.prepConnectionError,
        }),
      });
    } else if (result.alreadyCooked) {
      // UX-237: a retry after only the answer was lost. No Undo: what the
      // first cook took isn't known here, so it would credit nothing back.
      toast(dict.mealAlreadyCookedToast);
    } else if (!result.error) {
      // What the cook actually took off each item (stock stops at 0, so it
      // can be less than what was posted) and the fixes it saved with their
      // earlier values, so Undo credits back exactly that and puts the
      // fixes back too.
      const rows = result.undo?.taken ?? [];
      const fixes = result.undo?.fixes;

      // AUTO-8: anything this cook pushed into low stock was auto-added to
      // "Next shop". Rather than a second toast competing with this one,
      // the message says so and the same Undo takes those rows back off the
      // list too — undoing the cook should undo everything it caused.
      const autoAdded = result.autoAdded ?? [];
      // GAP-8: the leftovers batch this cook created rides along on the
      // same Undo too.
      const leftovers = result.leftovers;
      const leftoverServings = Number(formData.get("leftoverServings")) || 0;
      // One toast, so only one message: the auto-add note wins when both
      // happened, since it's the change on *another* screen the household
      // is least likely to notice on their own.
      const message =
        autoAdded.length > 0
          ? format(plural(autoAdded.length, dict.mealMarkedCookedAutoAddedToast), {
              count: autoAdded.length,
              list: autoAdded[0].listName,
            })
          : leftovers && leftoverServings > 0
            ? format(plural(leftoverServings, dict.mealMarkedCookedLeftoversToast), { count: leftoverServings })
            : dict.mealMarkedCookedToast;

      // GAP-39: offered only when this cook actually recorded leftovers of a
      // recipe. It rides in Sonner's second button slot next to Undo.
      const recipeId = entry?.recipeId;
      const planLeftovers =
        entry && onPlanLeftovers && leftovers && leftoverServings > 0 && recipeId
          ? // Not an undo, but the same need: tapping it closes the toast,
            // so a dropped request has to bring the button back.
            undoToastAction({
              label: dict.planLeftoversAction,
              undo: async () => {
                const todayKey = toDateKey(new Date());
                const suggestion = await suggestLeftoversDayAction(entry.date > todayKey ? entry.date : todayKey);
                if ("error" in suggestion) return suggestion;
                onPlanLeftovers({
                  recipeId,
                  recipeName: entry.recipeName ?? "",
                  batchId: leftovers.batchId,
                  date: suggestion.date,
                  servings: leftoverServings,
                });
                return {};
              },
              failedMessage: dict.prepConnectionError,
            })
          : undefined;

      toast.success(message, {
        duration: 8000,
        cancel: planLeftovers,
        // Every part is a no-op the second time, so a retry after half of it
        // got through undoes only what's left.
        action: undoToastAction({
          label: dict.undoMarkCooked,
          undo: async () => {
            const [undoResult, undoAutoAddResult] = await Promise.all([
              entry
                ? undoMarkMealEntryCookedAction(entry.id, rows, leftovers, fixes)
                : cookedEntryId
                  ? entryCreated
                    ? undoMarkRecipeCookedTodayAction(cookedEntryId, rows, leftovers, fixes)
                    : undoMarkMealEntryCookedAction(cookedEntryId, rows, leftovers, fixes)
                  : Promise.resolve<ActionState>({}),
              autoAdded.length > 0
                ? undoAutoAddedItemsAction(autoAdded.map((added) => added.shoppingListItemId))
                : Promise.resolve<ActionState>({}),
            ]);
            return { error: undoResult.error ?? undoAutoAddResult.error };
          },
          undoneMessage: dict.mealCookedUndoneToast,
          failedMessage: dict.prepConnectionError,
        }),
      });
    }
    return result;
  }, {
    open,
    // UX-237: cooking a recipe again adds a second meal and takes the
    // ingredients off twice, so a lost request asks to check the plan first.
    // A planned meal is only ever cooked once (see `alreadyCooked`).
    failedMessage: entry ? dict.prepConnectionError : dict.planUnconfirmed,
    onSaved: () => setOpen(false),
  });

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next) {
      onDismissed?.();
      return;
    }
    cookedRef.current = false;
    clearError();

    // Always recompute on open — inventory or the meal plan may have
    // changed since this was last shown (mirrors MissingIngredientsDialog).
    setLeftoverServings("");
    setOpenedOn(todayLocalDateKey());
    setPickedCookDay(null);
    if (fromBatch) {
      setItems(null);
      setPreviewError(null);
      return;
    }
    if (recipe) {
      const now = new Date();
      setSlot({ date: toLocalDateKey(now), mealType: mealTypeForCook(now.getHours(), recipe.mealTypes) });
      setPortions(defaultPortions);
    }
    loadPreview(defaultPortions);
  }

  // Switching portions while a preview is in flight must not let the older
  // response overwrite the newer one's rows (as in MissingIngredientsDialog).
  const latestPreviewRef = useRef(0);
  function loadPreview(forPortions: number) {
    const requestId = ++latestPreviewRef.current;
    setItems(null);
    setPreviewError(null);
    startPreviewTransition(async () => {
      const result = await guardRequest(
        () =>
          entry
            ? previewCookedIngredientsAction(entry.id)
            : previewCookedRecipeAction({ recipeId: recipe.id, portions: forPortions }),
        { error: dict.prepConnectionError },
      );
      if (requestId !== latestPreviewRef.current) return;
      if ("error" in result) {
        setPreviewError(result.error);
      } else {
        setItems(toReviewItems(result.items, locale));
        setNotCounted({ id: requestId, rows: result.notCounted, pickerItems: result.pickerItems });
      }
    });
  }

  // Recipe mode: the amounts scale with the portions, so a change asks the
  // server again (and drops any amounts edited for the old count).
  function changePortions(next: number) {
    setPortions(next);
    loadPreview(next);
  }

  function toggleItem(key: string) {
    setItems((prev) =>
      prev ? prev.map((item) => (item.key === key ? { ...item, included: !item.included } : item)) : prev,
    );
  }

  function updateQuantity(key: string, quantity: string) {
    setItems((prev) =>
      prev ? prev.map((item) => (item.key === key ? { ...item, quantity } : item)) : prev,
    );
  }

  function updateRemember(key: string, remember: boolean) {
    setItems((prev) =>
      prev ? prev.map((item) => (item.key === key ? { ...item, remember } : item)) : prev,
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} handle={handle}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {recipe
              ? format(dict.cookedTodayDialogTitle, { name: recipe.name })
              : fromBatch
                ? dict.prepEatenDialogTitle
                : dict.markCookedDialogTitle}
          </DialogTitle>
        </DialogHeader>

        {/* Outside the preview's loading state, so the stepper stays put
            while the amounts reload for the new count. */}
        {recipe && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">{dict.portionsLabel}</span>
            <PortionStepper
              value={portions}
              min={1}
              max={MAX_COOKED_PORTIONS}
              onChange={changePortions}
              label={format(dict.weekPicks.portionsOf, { name: recipe.name })}
              decreaseLabel={format(dict.weekPicks.fewerPortions, { name: recipe.name })}
              increaseLabel={format(dict.weekPicks.morePortions, { name: recipe.name })}
            />
          </div>
        )}

        {fromBatch && entry ? (
          <form action={formAction} onReset={keepFormOnReset} className="flex flex-col gap-4">
            <input type="hidden" name="entryId" value={entry.id} />
            <p className="text-sm text-muted-foreground">{dict.prepEatenDialogHint}</p>
            <DialogFormError state={state} />
            <DialogFooter>
              <Button type="submit" disabled={pending}>
                <PendingLabel pending={pending} busy={dict.markingCooked} idle={dict.prepEatenSubmit} />
              </Button>
            </DialogFooter>
          </form>
        ) : !isPreviewPending && previewError ? (
          <PreviewError message={previewError} retryLabel={dict.prepRetry} onRetry={() => loadPreview(portions)} />
        ) : isPreviewPending || items === null ? (
          <p className="text-sm text-muted-foreground">{dict.loadingCookedIngredients}</p>
        ) : (
          <form action={formAction} onReset={keepFormOnReset} className="flex flex-col gap-4">
            {entry ? (
              <>
                <input type="hidden" name="entryId" value={entry.id} />
                <p className="text-sm text-muted-foreground">{dict.markCookedDialogHint}</p>
              </>
            ) : (
              slot && (
                <>
                  <input type="hidden" name="recipeId" value={recipe.id} />
                  <input type="hidden" name="portions" value={portions} />
                  <input type="hidden" name="date" value={slot.date} />
                  <input type="hidden" name="mealType" value={slot.mealType} />
                  <p className="text-sm text-muted-foreground">
                    {format(dict.cookedTodayDialogHint, { meal: dict[mealTypeDictKey[slot.mealType]].toLowerCase() })}
                  </p>
                </>
              )
            )}

            {items.length === 0 && notCounted.rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">{dict.noCookedIngredientsLinked}</p>
            ) : (
              items.length > 0 && (
                <CookedIngredientsChecklist
                  dict={dict}
                  locale={locale}
                  items={items}
                  onToggle={toggleItem}
                  onQuantityChange={updateQuantity}
                  onRememberChange={updateRemember}
                />
              )
            )}

            {notCounted.rows.length > 0 && (
              <NotCountedIngredients
                key={notCounted.id}
                dict={dict}
                locale={locale}
                rows={notCounted.rows}
                pickerItems={notCounted.pickerItems}
              />
            )}

            {/* GAP-8: blank by default — leftovers are only ever recorded
                when the household types a number here (Guardrails: suggest,
                don't silently mutate), never inferred from servings. */}
            <div className="flex flex-col gap-1">
              <label htmlFor={`leftover-servings-${entry?.id ?? recipe?.id}`} className="text-sm font-medium">
                {dict.leftoverServingsLabel}
              </label>
              <Input
                enterKeyHint="done"
                id={`leftover-servings-${entry?.id ?? recipe?.id}`}
                name="leftoverServings"
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                step={1}
                placeholder="0"
                value={leftoverServings}
                onChange={(e) => setLeftoverServings(e.target.value)}
                className="w-24"
              />
              <p className="text-xs text-muted-foreground">{dict.leftoverServingsHint}</p>
            </div>

            {asksCookDay && (
              <fieldset className="flex flex-col gap-1">
                <legend className="text-sm font-medium">{dict.cookedOnLabel}</legend>
                <div className="flex flex-wrap gap-x-6 gap-y-2">
                  {(["planned", "today"] as const).map((value) => (
                    <label
                      key={value}
                      className="flex items-center gap-2 text-sm max-sm:min-h-11 pointer-coarse:min-h-11"
                    >
                      <Radio
                        name="cookDay"
                        value={value}
                        checked={cookDay === value}
                        onChange={() => setPickedCookDay(value)}
                      />
                      {value === "planned" ? plannedDayLabel : dict.cookedOnToday}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            <DialogFormError state={state} />
            <DialogFooter>
              <Button type="submit" disabled={pending}>
                <PendingLabel pending={pending} busy={dict.markingCooked} idle={dict.markCookedSubmit} />
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
