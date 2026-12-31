"use client";

import { Fragment, useEffect, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  addMissingIngredientsToShoppingListAction,
  previewMissingIngredientsAction,
  type MissingIngredientPreview,
  type MissingIngredientsInput,
} from "@/app/dashboard/meal-planning/cooking-actions";
import { addMissingToastText } from "@/components/meal-planning/add-missing-toast";
import { PortionStepper } from "@/components/meal-planning/portion-stepper";
import { PreviewError } from "@/components/meal-planning/preview-error";
import { NEW_SHOPPING_LIST_SENTINEL } from "@/app/dashboard/meal-planning/meal-types";
import { addDays, isDateKey, parseDateKey, toDateKey } from "@/app/dashboard/meal-planning/date-utils";
import {
  MAX_MISSING_INGREDIENTS_RANGE_DAYS,
  parseMissingIngredientsRange,
  weekRange,
  type MissingIngredientsRange,
} from "@/app/dashboard/meal-planning/missing-ingredients-range";
import { format, formatDecimal, formatTwoDecimals, plural } from "@/lib/i18n/format";
import { findSubstitutionKey, type SubstitutionKey } from "@/lib/inventory/substitutions";
import type { ActiveShoppingListOption } from "@/components/meal-planning/types";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { useUnitLabel } from "@/components/units-provider";
import { PendingLabel } from "@/components/ui/pending-label";
import { DecimalInput } from "@/components/shared/decimal-input";
import { guardRequest } from "@/components/shared/guard-request";
import { DialogFormError, useDialogFormAction } from "@/components/shared/use-dialog-form-action";
import { keepFormOnReset } from "@/components/shared/keep-form-on-reset";
import { parseDecimal } from "@/lib/decimal-input";
import { convertQuantity } from "@/lib/units";

type MealPlanningDict = Dictionary["mealPlanning"];

type ReviewItem = MissingIngredientPreview & {
  included: boolean;
  substitutionKey: SubstitutionKey | null;
  // The amount to add, as typed (kitchen loop: editable, so a cook who
  // wants more than the plan needs, or less, says so here). Starts at the
  // shortfall, to three decimals so a pinch merged into litres isn't
  // rounded down to 0.
  quantity: string;
};

// GAP-32's range presets. "twoWeeks" is the visible week plus the one after
// it (anchored on the planner's week like "This week", not on today), and
// "custom" is any From/Through pair up to MAX_MISSING_INGREDIENTS_RANGE_DAYS.
const RANGE_PRESETS = ["week", "twoWeeks", "custom"] as const;
type RangePreset = (typeof RANGE_PRESETS)[number];

// The custom inputs start out showing the same two weeks as "twoWeeks" —
// the most likely thing to tweak from.
function defaultCustomThrough(weekStartKey: string): string {
  return toDateKey(addDays(parseDateKey(weekStartKey), 13));
}

// Resolves the picker's state to the half-open `[from, to)` range the
// preview action takes, or null for a custom range the server would reject
// (Through is inclusive in the UI — people think "the 1st through the
// 14th" — so it's shifted one day to become the exclusive `to`).
function rangeFor(
  preset: RangePreset,
  weekStartKey: string,
  customFrom: string,
  customThrough: string,
): MissingIngredientsRange | null {
  if (preset === "week") return weekRange(weekStartKey);
  if (preset === "twoWeeks") {
    return { from: weekStartKey, to: toDateKey(addDays(parseDateKey(weekStartKey), 14)) };
  }
  if (!isDateKey(customFrom) || !isDateKey(customThrough)) return null;
  const range = { from: customFrom, to: toDateKey(addDays(parseDateKey(customThrough), 1)) };
  return parseMissingIngredientsRange(range) ? range : null;
}

// Kitchen loop: what the dialog diffs. The planner passes its visible week
// (and the range picker offers others); the recipe sheet passes one recipe,
// and the range picker becomes a portions stepper.
type MissingScope =
  | { weekStartKey: string; recipe?: undefined }
  | { recipe: { id: string; name: string; servings: number }; weekStartKey?: undefined };

// The recipe sheet's stepper tops out where Pick meals' does.
const MAX_RECIPE_PORTIONS = 99;

export function MissingIngredientsDialog({
  dict,
  locale,
  weekStartKey: plannerWeekStartKey,
  recipe,
  activeShoppingLists,
  onClose,
}: {
  dict: MealPlanningDict;
  locale: string;
  activeShoppingLists: ActiveShoppingListOption[];
  // UX-21: opened from the planner's ⋯ menu, which can't host a Dialog (it
  // unmounts with the menu), so the planner mounts this only while it is
  // open and it starts open. Closing (any way) calls onClose to unmount it.
  // The recipe sheet mounts it the same way.
  onClose: () => void;
} & MissingScope) {
  // Only read in week mode; the recipe mode never shows the range picker.
  const weekStartKey = plannerWeekStartKey ?? "";
  const [portions, setPortions] = useState(() =>
    recipe ? Math.min(Math.max(recipe.servings, 1), MAX_RECIPE_PORTIONS) : 0,
  );
  const unitLabel = useUnitLabel();
  const router = useRouter();
  const [isPreviewPending, startPreviewTransition] = useTransition();
  const [items, setItems] = useState<ReviewItem[] | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // Which dates to diff (GAP-32). Always "week" on open, so the default is
  // exactly the pre-GAP-32 behavior: the visible planner week.
  const [preset, setPreset] = useState<RangePreset>("week");
  const [customFrom, setCustomFrom] = useState(weekStartKey);
  // Recipe scope has no planner week (weekStartKey is ""), and parsing an
  // empty key throws an invalid-date RangeError, so the range state stays
  // empty there; it's never read in that scope.
  const [customThrough, setCustomThrough] = useState(() =>
    weekStartKey ? defaultCustomThrough(weekStartKey) : "",
  );
  // Switching range while a preview is still in flight must not let the
  // older (slower) response overwrite the newer one's items.
  const latestPreviewRef = useRef(0);
  const [targetListId, setTargetListId] = useState(
    activeShoppingLists[0]?.id ?? NEW_SHOPPING_LIST_SENTINEL,
  );

  const { state, formAction, pending } = useDialogFormAction(async (prevState, formData) => {
    const result = await addMissingIngredientsToShoppingListAction(prevState, formData);
    if (!result.error) {
      const listName =
        targetListId === NEW_SHOPPING_LIST_SENTINEL
          ? String(formData.get("newListName") || "").trim() || dict.newShoppingListOption
          : (activeShoppingLists.find((l) => l.id === targetListId)?.name ?? "");
      // UX-91: the toast counts what landed and links to the list, so the
      // planner's most valuable step doesn't end in a dead-end message.
      const listId = result.listId;
      toast.success(
        addMissingToastText(dict, result, listName),
        listId
          ? {
              action: {
                label: dict.openShoppingList,
                onClick: () => router.push(`/dashboard/shopping-list/${listId}`),
              },
            }
          : undefined,
      );
    }
    return result;
  }, {
    open: true,
    // UX-237: on a list that exists a row is raised, never added twice, so
    // the same tap can be repeated. A new list would be made again.
    failedMessage:
      targetListId === NEW_SHOPPING_LIST_SENTINEL ? dict.newListUnconfirmed : dict.prepConnectionError,
    onSaved: onClose,
  });

  function changeRange(nextPreset: RangePreset, nextFrom: string, nextThrough: string) {
    setPreset(nextPreset);
    setCustomFrom(nextFrom);
    setCustomThrough(nextThrough);
    loadPreview(rangeFor(nextPreset, weekStartKey, nextFrom, nextThrough));
  }

  function retryPreview() {
    loadPreview(
      recipe ? { recipeId: recipe.id, portions } : rangeFor(preset, weekStartKey, customFrom, customThrough),
    );
  }

  function changePortions(next: number) {
    if (!recipe) return;
    setPortions(next);
    loadPreview({ recipeId: recipe.id, portions: next });
  }

  function loadPreview(input: MissingIngredientsInput | null) {
    const requestId = ++latestPreviewRef.current;
    setItems(null);
    setPreviewError(null);
    // An invalid custom range is shown inline (customRangeInvalid below)
    // rather than sent — the server would only reject it the same way.
    if (!input) return;
    startPreviewTransition(async () => {
      const result = await guardRequest(() => previewMissingIngredientsAction(input), {
        error: dict.prepConnectionError,
      });
      if (requestId !== latestPreviewRef.current) return;
      if ("error" in result) {
        setPreviewError(result.error);
      } else {
        // Substitution hints (GAP-25) are looked up here rather than in the
        // preview action: the table is static and client-safe, and the hint
        // is purely advisory — it never changes what gets added to the list.
        setItems(
          result.items.map((item) => ({
            ...item,
            included: true,
            substitutionKey: findSubstitutionKey(item.name),
            quantity: formatDecimal(Math.round(item.missingQuantity * 1000) / 1000 || item.missingQuantity, locale, 10),
          })),
        );
      }
    });
  }

  // Always recomputed on open rather than cached across opens — the meal
  // plan or inventory may have changed since the dialog was last shown, and
  // this stays cheap (a handful of rows at household scale). Since the
  // dialog is mounted fresh each time, the range starts at "This week",
  // anchored on whichever week the planner is showing now.
  useEffect(() => {
    loadPreview(recipe ? { recipeId: recipe.id, portions } : weekRange(weekStartKey));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount
  }, []);

  function toggleItem(key: string) {
    setItems((prev) =>
      prev ? prev.map((item) => (item.key === key ? { ...item, included: !item.included } : item)) : prev,
    );
  }

  function setQuantity(key: string, quantity: string) {
    setItems((prev) => (prev ? prev.map((item) => (item.key === key ? { ...item, quantity } : item)) : prev));
  }

  const amountText = (quantity: number, unit: string) =>
    format(dict.missingIngredientAmount, { quantity: formatTwoDecimals(quantity, locale), unit: unitLabel(unit, quantity) });

  // What the picked list already has pending for a row, and what adding
  // does to it: raise it to this amount when that's more (the action never
  // adds a second row, and never sums, see
  // addMissingIngredientsToShoppingListAction), else leave it. Generic unit
  // conversions only; a row the action can reconcile through the item's
  // saved conversions just gets no hint here.
  function onListHint(item: ReviewItem): string | null {
    const pendingRow = item.onLists?.find((entry) => entry.listId === targetListId);
    if (!pendingRow) return null;
    const typed = parseDecimal(item.quantity);
    const wanted = Number.isFinite(typed) ? convertQuantity(typed, item.unit, pendingRow.unit) : null;
    if (wanted === null) return null;
    const rounded = Math.round(wanted * 1000) / 1000;
    return rounded > pendingRow.quantity
      ? format(dict.missingIngredientOnListRaise, {
          from: amountText(pendingRow.quantity, pendingRow.unit),
          to: amountText(rounded, pendingRow.unit),
        })
      : format(dict.missingIngredientOnListCovered, { amount: amountText(pendingRow.quantity, pendingRow.unit) });
  }

  const targetListLabel = (value: string) =>
    value === NEW_SHOPPING_LIST_SENTINEL
      ? dict.newShoppingListOption
      : (activeShoppingLists.find((l) => l.id === value)?.name ?? value);

  const rangePresetLabel = (value: RangePreset) =>
    value === "week"
      ? dict.missingIngredientsRangeThisWeek
      : value === "twoWeeks"
        ? dict.missingIngredientsRangeTwoWeeks
        : dict.missingIngredientsRangeCustom;

  const customRangeInvalid =
    preset === "custom" && rangeFor(preset, weekStartKey, customFrom, customThrough) === null;

  const includedCount = items?.filter((item) => item.included).length ?? 0;

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {recipe
              ? format(dict.missingIngredientsForRecipeTitle, { name: recipe.name })
              : dict.missingIngredientsDialogTitle}
          </DialogTitle>
        </DialogHeader>

        {recipe ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">{dict.portionsLabel}</span>
            <PortionStepper
              value={portions}
              min={1}
              max={MAX_RECIPE_PORTIONS}
              onChange={changePortions}
              label={format(dict.weekPicks.portionsOf, { name: recipe.name })}
              decreaseLabel={format(dict.weekPicks.fewerPortions, { name: recipe.name })}
              increaseLabel={format(dict.weekPicks.morePortions, { name: recipe.name })}
            />
          </div>
        ) : (
        <div className="flex flex-col gap-2">
          <Label htmlFor="missingIngredientsRange">{dict.missingIngredientsRangeLabel}</Label>
          <Select
            value={preset}
            onValueChange={(v) =>
              changeRange((v as RangePreset | null) ?? "week", customFrom, customThrough)
            }
          >
            <SelectTrigger id="missingIngredientsRange" className="w-full">
              <SelectValue>{rangePresetLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {RANGE_PRESETS.map((value) => (
                <SelectItem key={value} value={value}>
                  {rangePresetLabel(value)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {preset === "custom" && (
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="missingIngredientsFrom" className="text-xs">
                  {dict.missingIngredientsRangeFrom}
                </Label>
                <Input
                  id="missingIngredientsFrom"
                  type="date"
                  value={customFrom}
                  onChange={(e) => changeRange("custom", e.target.value, customThrough)}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="missingIngredientsThrough" className="text-xs">
                  {dict.missingIngredientsRangeThrough}
                </Label>
                <Input
                  id="missingIngredientsThrough"
                  type="date"
                  min={customFrom || undefined}
                  value={customThrough}
                  onChange={(e) => changeRange("custom", customFrom, e.target.value)}
                />
              </div>
            </div>
          )}
        </div>
        )}

        {customRangeInvalid ? (
          <p className="text-sm text-destructive">
            {format(dict.missingIngredientsRangeInvalid, { max: MAX_MISSING_INGREDIENTS_RANGE_DAYS })}
          </p>
        ) : !isPreviewPending && previewError ? (
          <PreviewError message={previewError} retryLabel={dict.prepRetry} onRetry={retryPreview} />
        ) : isPreviewPending || items === null ? (
          <p className="text-sm text-muted-foreground">{dict.loadingMissingIngredients}</p>
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {recipe
              ? dict.noMissingIngredientsForRecipe
              : preset === "week"
                ? dict.noMissingIngredients
                : dict.noMissingIngredientsInRange}
          </p>
        ) : (
          <form action={formAction} onReset={keepFormOnReset} className="flex flex-col gap-4">
            <p className="text-xs font-medium uppercase text-muted-foreground">
              {format(plural(items.length, dict.missingIngredientCount), { count: items.length })}
            </p>

            <div className="flex max-h-64 flex-col gap-1 overflow-y-auto">
              {/* Week picks: rows only picks (meals not on a day yet) need
                  come last, under their own label, so it's clear why a
                  week with nothing on Tuesday still asks for coriander. */}
              {[
                ...items.filter((item) => !item.fromPicksOnly && !item.fromCustomOnly),
                ...items.filter((item) => item.fromPicksOnly),
                ...items.filter((item) => item.fromCustomOnly),
              ].map((item, index, ordered) => (
                <Fragment key={item.key}>
                  {item.fromCustomOnly && !ordered[index - 1]?.fromCustomOnly && (
                    <div className="pt-2 pb-0.5">
                      <p className="text-xs font-medium uppercase text-muted-foreground">
                        {dict.fromCustomMeals}
                      </p>
                      <p className="text-xs text-muted-foreground">{dict.fromCustomMealsHint}</p>
                    </div>
                  )}
                  {item.fromPicksOnly && !ordered[index - 1]?.fromPicksOnly && (
                    <div className="pt-2 pb-0.5">
                      <p className="text-xs font-medium uppercase text-muted-foreground">
                        {dict.weekPicks.notOnADayYet}
                      </p>
                      <p className="text-xs text-muted-foreground">{dict.weekPicks.notOnADayYetHint}</p>
                    </div>
                  )}
                  <div className="flex flex-col gap-0.5 rounded-md bg-muted px-2 py-1.5 text-sm">
                    <div className="flex items-center gap-2">
                      <label className="flex min-w-0 flex-1 items-center gap-2 max-sm:min-h-11 pointer-coarse:min-h-11">
                        <Checkbox
                          checked={item.included}
                          onChange={() => toggleItem(item.key)}
                        />
                        <span className="min-w-0 flex-1 line-clamp-2 break-words sm:line-clamp-1" title={item.name}>
                          {item.name}
                        </span>
                      </label>
                      {/* Editable amount (kitchen loop). Outside the label so
                          tapping it never toggles the row; disabled with
                          the row, so an unchecked row posts nothing. The
                          server checks it with Zod. */}
                      <DecimalInput
                        name="itemQuantity"
                        value={item.quantity}
                        onChange={(e) => setQuantity(item.key, e.target.value)}
                        disabled={!item.included}
                        required
                        aria-label={format(dict.missingIngredientQuantityLabel, { name: item.name })}
                        className="w-20 shrink-0 bg-background text-right"
                      />
                      <span className="min-w-8 max-w-16 shrink-0 break-words text-muted-foreground">
                        {unitLabel(item.unit)}
                      </span>
                      {item.included && (
                        <>
                          <input type="hidden" name="itemName" value={item.name} />
                          <input type="hidden" name="itemUnit" value={item.unit} />
                          <input type="hidden" name="itemNote" value={item.note ?? ""} />
                        </>
                      )}
                    </div>
                    {item.included && onListHint(item) && (
                      <p className="pl-6 text-xs text-muted-foreground">{onListHint(item)}</p>
                    )}
                    {item.note && (
                      <p className="pl-6 text-xs text-muted-foreground break-words">{item.note}</p>
                    )}
                    {item.unitMismatch && (
                      <p className="pl-6 text-xs text-warning">{dict.missingIngredientUnitMismatchNote}</p>
                    )}
                    {item.substitutionKey && (
                      <p className="pl-6 text-xs text-muted-foreground">
                        {format(dict.missingIngredientSubstitutionHint, {
                          substitute: dict.substitutions[item.substitutionKey],
                        })}
                      </p>
                    )}
                  </div>
                </Fragment>
              ))}
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="targetListId">{dict.targetListLabel}</Label>
              <Select
                value={targetListId}
                onValueChange={(v) => setTargetListId(v ?? NEW_SHOPPING_LIST_SENTINEL)}
              >
                <SelectTrigger id="targetListId" className="w-full">
                  <SelectValue>{targetListLabel}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {activeShoppingLists.map((list) => (
                    <SelectItem key={list.id} value={list.id}>
                      {list.name}
                    </SelectItem>
                  ))}
                  <SelectItem value={NEW_SHOPPING_LIST_SENTINEL}>
                    {dict.newShoppingListOption}
                  </SelectItem>
                </SelectContent>
              </Select>
              <input type="hidden" name="targetListId" value={targetListId} />
            </div>

            {targetListId === NEW_SHOPPING_LIST_SENTINEL && (
              <div className="flex flex-col gap-2">
                <Label htmlFor="newListName">{dict.newListNameLabel}</Label>
                <Input autoComplete="off" enterKeyHint="done" id="newListName" name="newListName" placeholder={dict.newListNamePlaceholder} />
              </div>
            )}

            <DialogFormError state={state} />
            <DialogFooter>
              <Button type="submit" disabled={pending || includedCount === 0}>
                <PendingLabel pending={pending} busy={dict.adding} idle={dict.addMissingIngredientsSubmit} />
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
