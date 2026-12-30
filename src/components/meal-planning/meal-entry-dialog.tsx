"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  type DialogHandle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Combobox,
  ComboboxInlineList,
  ComboboxInput,
  ComboboxInputGroup,
  ComboboxItem,
  createComboboxItems,
} from "@/components/ui/combobox";
import { orderRecipesForPicker } from "@/components/meal-planning/recipe-picker-order";
import type { RecipeCookedStats } from "@/app/dashboard/meal-planning/recipe-cooked-stats";
import { addMealEntryAction, updateMealEntryAction } from "@/app/dashboard/meal-planning/planner-actions";
import {
  CUSTOM_RECIPE_SENTINEL,
  MAX_MEAL_NOTE_LENGTH,
  MEAL_TYPES,
  type MealType,
} from "@/app/dashboard/meal-planning/meal-types";
import { PortionStepper } from "@/components/meal-planning/portion-stepper";
import { ChipScroller } from "@/components/meal-planning/chip-scroller";
import { PickChip } from "@/components/meal-planning/week-picks-tray";
import type { MealPlanEntryData, PreparedBatchData, RecipeData, WeekPickData } from "@/components/meal-planning/types";
import { format } from "@/lib/i18n/format";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { PendingLabel } from "@/components/ui/pending-label";
import { MAX_FREEFORM_INGREDIENTS_LENGTH } from "@/app/dashboard/meal-planning/custom-meal-ingredients";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import { DialogFormError, useDialogFormAction } from "@/components/shared/use-dialog-form-action";
import { keepFormOnReset } from "@/components/shared/keep-form-on-reset";

type MealPlanningDict = Dictionary["mealPlanning"];

// GAP-49: the third source in the dish select, next to "Custom meal" and the
// recipes. Client-only: picking it posts `preparedBatchId`, never this value.
const FROM_PREP_SENTINEL = "__prep__";

// Nothing picked yet (a new meal when there are recipes to pick from). Posts
// as an empty recipeId, which the server rejects with a field error.
const NO_CHOICE = "";

type CommonProps = {
  dict: MealPlanningDict;
  recipes: RecipeData[];
  // UX-96: when each recipe was last cooked, to list those first.
  recipeCooked?: Record<string, RecipeCookedStats>;
};

// "create" adds a new entry to a given day/slot; "edit" (an existing entry's
// own dish/portions) reuses the same form — see MealEntryDialog below.
type CreateProps = CommonProps & {
  mode?: "create";
  weekStartKey: string;
  dateKey: string;
  // UX-99: "Mon 12", so the day's trigger is named "Add meal, Mon 12".
  dayLabel: string;
  // UX-21: each day has one "+ Add meal" (not one per slot), so the dialog
  // asks which slot; this is the preselected one.
  mealType: MealType;
  // GAP-49: the household's active meal-prep batches. Those with portions
  // left are offered as "From meal prep"; none left, no such option.
  batches?: PreparedBatchData[];
  // Week picks: the week's picks, offered first as chips ("From this
  // week's picks"); tapping one hands it to onPlacePick with the chosen
  // slot and closes the sheet. Absent or empty, no such row.
  picks?: WeekPickData[];
  onPlacePick?: (pick: WeekPickData, mealType: MealType) => void;
  // Opened by the day's "+ Add meal" (or UX-50's "Add first dinner" on
  // an empty week), which the planner keeps in its own chunk so this dialog
  // can load on first use (PERF-26).
  handle: DialogHandle;
};

type MealTypeLabelKey = "mealTypeBreakfast" | "mealTypeLunch" | "mealTypeDinner" | "mealTypeSnack";

const mealTypeDictKey: Record<MealType, MealTypeLabelKey> = {
  BREAKFAST: "mealTypeBreakfast",
  LUNCH: "mealTypeLunch",
  DINNER: "mealTypeDinner",
  SNACK: "mealTypeSnack",
};

type EditProps = CommonProps & {
  mode: "edit";
  entry: MealPlanEntryData;
  // Opened from the planner row's sheet.
  handle: DialogHandle;
};

export function MealEntryDialog(props: CreateProps | EditProps) {
  const { dict, recipes, recipeCooked = {} } = props;
  const isEdit = props.mode === "edit";

  const [open, setOpen] = useState(false);
  const freeformNameRef = useRef<HTMLInputElement>(null);
  // M4 (pick, don't type): when there's a recipe or a meal-prep batch to
  // pick, a new meal starts on the picker with nothing chosen, rather than
  // on "Custom meal…" and an empty name field. Nothing to pick, it's the
  // name field straight away. Submitting with nothing chosen gets the
  // server's "Choose a recipe or enter a meal name".
  const somethingToPick =
    recipes.length > 0 || (!isEdit && (props.batches ?? []).some((b) => b.remainingPortions > 0));
  const initialChoice = somethingToPick ? NO_CHOICE : CUSTOM_RECIPE_SENTINEL;
  const [recipeChoice, setRecipeChoice] = useState(
    isEdit ? (props.entry.recipeId ?? CUSTOM_RECIPE_SENTINEL) : initialChoice,
  );
  // UX-96: what's typed in the recipe field. Only a filter, never the
  // chosen value (that's `recipeChoice`), so picking doesn't narrow the
  // list down to the one row.
  const [recipeQuery, setRecipeQuery] = useState("");
  const [portions, setPortions] = useState(isEdit ? String(props.entry.portions) : "4");
  const [mealType, setMealType] = useState<MealType>(isEdit ? props.entry.mealType : props.mealType);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [prepPortions, setPrepPortions] = useState(1);
  // UX-204: an empty "Custom meal…" name is worded under the Meal name
  // field before anything posts. The server's form-level "Choose a recipe
  // or enter a meal name" landed under the note field, below the fold of
  // the sheet on a phone, so tapping Add seemed to do nothing.
  const req = useRequiredFields();

  // Only when adding: editing a meal into a batch slot isn't a thing
  // updateMealEntryAction does (Plan portions on the Prep tab is). The batch
  // shown falls back to the first one (soonest eat-by) whenever the picked
  // one runs out or goes, and the source to "Custom meal" when they all do,
  // so a refresh never leaves the form pointing at something that's gone.
  const availableBatches = isEdit ? [] : (props.batches ?? []).filter((b) => b.remainingPortions > 0);
  const chosenBatch = availableBatches.find((b) => b.id === batchId) ?? availableBatches[0];
  const choice = recipeChoice === FROM_PREP_SENTINEL && !chosenBatch ? CUSTOM_RECIPE_SENTINEL : recipeChoice;
  const prepPortionsValue = chosenBatch ? Math.min(prepPortions, chosenBatch.remainingPortions) : 1;

  const action = isEdit ? updateMealEntryAction : addMealEntryAction;
  const { state, formAction, pending, clearError } = useDialogFormAction(action, {
    open,
    // UX-237: a second Add plans a second meal (and takes a batch's portions
    // twice), so a lost request asks to check the plan first. An edit can be
    // sent again as it is.
    failedMessage: isEdit ? dict.prepConnectionError : dict.planUnconfirmed,
    onSaved: () => {
      setOpen(false);
      if (!isEdit) {
        setRecipeChoice(initialChoice);
        setPortions("4");
        setBatchId(null);
        setPrepPortions(1);
      }
    },
  });

  // The two fixed sources, then favourites and recently cooked (UX-96).
  const pickerItems: { id: string; label: string }[] = [
    { id: CUSTOM_RECIPE_SENTINEL, label: dict.customMealOption },
    ...(availableBatches.length > 0 ? [{ id: FROM_PREP_SENTINEL, label: dict.prepFromPrepOption }] : []),
    ...orderRecipesForPicker(recipes, recipeCooked).map((r) => ({ id: r.id, label: r.name })),
  ];
  const pickerComboboxItems = createComboboxItems(pickerItems, {
    getValue: (item) => item.id,
    getLabel: (item) => item.label,
  });

  // Base UI's SelectValue renders the raw value (a batch id) unless mapped.
  const batchLabel = (value: string) => {
    const batch = availableBatches.find((b) => b.id === value);
    return batch ? format(dict.prepBatchOption, { recipe: batch.recipeName, left: batch.remainingPortions }) : "";
  };

  // Re-picking a recipe resets portions to its own serving size (i.e. "one
  // full recipe") — the common case — while still leaving it freely
  // editable, e.g. down to 2 when only cooking half a batch for one slot.
  const handleRecipeChoiceChange = (value: string) => {
    setRecipeChoice(value);
    req.clear();
    const recipe = recipes.find((r) => r.id === value);
    if (recipe) setPortions(String(recipe.servings));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setRecipeQuery("");
        req.clear();
        if (next) clearError();
      }}
      handle={props.handle}>
      <DialogContent
        initialFocus={freeformNameRef}
      >
        <DialogHeader>
          <DialogTitle>
            {isEdit
              ? dict.editMealDialogTitle
              : format(dict.addMealDialogTitleDay, {
                  meal: dict[mealTypeDictKey[mealType]].toLowerCase(),
                  day: props.dayLabel,
                })}
          </DialogTitle>
        </DialogHeader>
        {/* Only the custom-meal source has a field to check here, so the
            browser keeps validating the portions number for a recipe. */}
        <form
          action={formAction}
          onSubmit={(event) => {
            if (choice !== CUSTOM_RECIPE_SENTINEL) return;
            req.check(event, [{ name: "freeformName", id: "freeformName", message: dict.customMealNameRequired }]);
          }}
          onReset={keepFormOnReset}
          onInput={req.onInput}
          noValidate={choice === CUSTOM_RECIPE_SENTINEL}
          className="flex flex-col gap-4"
        >
          {isEdit ? (
            <input type="hidden" name="entryId" value={props.entry.id} />
          ) : (
            <>
              <input type="hidden" name="weekStartDate" value={props.weekStartKey} />
              <input type="hidden" name="date" value={props.dateKey} />
              <input type="hidden" name="mealType" value={mealType} />
            </>
          )}

          {!isEdit && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="mealTypeSelect">{dict.mealSlotLabel}</Label>
              <Select value={mealType} onValueChange={(v) => v && setMealType(v as MealType)}>
                <SelectTrigger id="mealTypeSelect" className="w-full">
                  <SelectValue>{(value: MealType) => dict[mealTypeDictKey[value]]}</SelectValue>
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
          )}

          {!isEdit && (props.picks ?? []).length > 0 && props.onPlacePick && (
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium">
                {dict.weekPicks.fromPicks}
              </span>
              <ChipScroller
                label={dict.weekPicks.fromPicks}
                prevLabel={dict.weekPicks.scrollPrev}
                nextLabel={dict.weekPicks.scrollNext}
                className="-mx-4 [&>[role=list]]:scroll-px-4 [&>[role=list]]:px-4"
              >
                {props.picks!.map((pick) => (
                  <PickChip
                    key={pick.id}
                    pick={pick}
                    dict={dict.weekPicks}
                    onClick={() => {
                      setOpen(false);
                      props.onPlacePick!(pick, mealType);
                    }}
                  />
                ))}
              </ChipScroller>
            </div>
          )}

          <div className="flex flex-col gap-2">
            <Label htmlFor="recipeId">{dict.recipeLabel}</Label>
            {/* M4 + UX-96: type to filter, or scroll the list that sits
                right here in the sheet (a popup under the field only got
                the 1.5 rows left above the sheet's edge). */}
            <Combobox
              inline
              open
              items={pickerComboboxItems}
              value={choice || null}
              onValueChange={(v) => typeof v === "string" && handleRecipeChoiceChange(v)}
              inputValue={recipeQuery}
              onInputValueChange={(v, details) => {
                if (details.reason === "input-change" || details.reason === "input-clear") setRecipeQuery(v);
              }}
            >
              <ComboboxInputGroup>
                <ComboboxInput id="recipeId" autoComplete="off" placeholder={dict.recipeSearchPlaceholder} />
              </ComboboxInputGroup>
              <ComboboxInlineList emptyMessage={dict.recipeNoMatches}>
                {(item: { id: string; label: string }) => (
                  <ComboboxItem key={item.id} value={item.id}>
                    {item.label}
                  </ComboboxItem>
                )}
              </ComboboxInlineList>
            </Combobox>
            {choice !== FROM_PREP_SENTINEL && <input type="hidden" name="recipeId" value={choice} />}
          </div>

          {choice === FROM_PREP_SENTINEL && chosenBatch ? (
            <>
              {/* M1: the select gets its own row; the stepper sits under it. */}
              <div className="flex flex-col gap-2">
                <Label htmlFor="preparedBatchSelect">{dict.prepBatchLabel}</Label>
                <Select
                  value={chosenBatch.id}
                  onValueChange={(v) => {
                    if (!v) return;
                    setBatchId(v);
                    setPrepPortions(1);
                  }}
                >
                  <SelectTrigger id="preparedBatchSelect" className="w-full">
                    <SelectValue>{batchLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {availableBatches.map((batch) => (
                      <SelectItem key={batch.id} value={batch.id}>
                        {batchLabel(batch.id)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <input type="hidden" name="preparedBatchId" value={chosenBatch.id} />
              </div>
              <div className="flex flex-col gap-2">
                <span className="text-sm font-medium">{dict.prepPortionsLabel}</span>
                <PortionStepper
                  value={prepPortionsValue}
                  min={1}
                  max={chosenBatch.remainingPortions}
                  onChange={setPrepPortions}
                  label={dict.prepPortionsLabel}
                  decreaseLabel={dict.prepDecreasePortions}
                  increaseLabel={dict.prepIncreasePortions}
                />
                <input type="hidden" name="portions" value={prepPortionsValue} />
                <p className="text-xs text-muted-foreground">{dict.prepFromPrepHint}</p>
              </div>
            </>
          ) : choice === CUSTOM_RECIPE_SENTINEL ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor="freeformName">{dict.customMealNameLabel}</Label>
              <Input
                autoComplete="off"
                ref={freeformNameRef}
                id="freeformName"
                name="freeformName"
                placeholder={dict.customMealNamePlaceholder}
                maxLength={120}
                required
                aria-invalid={req.messageFor("freeformName") ? true : undefined}
                aria-describedby={req.messageFor("freeformName") ? fieldErrorId("freeformName") : undefined}
                defaultValue={isEdit ? (props.entry.freeformName ?? "") : undefined}
              />
              <FieldError fieldId="freeformName">{req.messageFor("freeformName")}</FieldError>
              <Label htmlFor="freeformIngredients" className="mt-2">
                {dict.customMealIngredientsLabel}
              </Label>
              <Textarea
                id="freeformIngredients"
                name="freeformIngredients"
                rows={3}
                placeholder={dict.customMealIngredientsPlaceholder}
                maxLength={MAX_FREEFORM_INGREDIENTS_LENGTH}
                defaultValue={isEdit ? (props.entry.freeformIngredients ?? "") : undefined}
              />
              <p className="text-xs text-muted-foreground">{dict.customMealIngredientsHint}</p>
            </div>
          ) : choice === NO_CHOICE ? null : (
            <div className="flex flex-col gap-2">
              <Label htmlFor="portions">{dict.portionsLabel}</Label>
              <Input
                enterKeyHint="done"
                id="portions"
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
              <p className="text-xs text-muted-foreground">{dict.portionsHint}</p>
            </div>
          )}

          {/* GAP-81: a reminder for this one meal, whatever the dish is. Not
              while nothing is picked yet (one thing at a time, M6), and not
              for a meal-prep slot, which assignInTx writes without one. It
              stays mounted across a recipe/custom switch, so what's typed
              survives changing the dish. */}
          {choice !== NO_CHOICE && choice !== FROM_PREP_SENTINEL && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="mealNote">{dict.mealNoteLabel}</Label>
              <Input
                autoComplete="off"
                enterKeyHint="done"
                id="mealNote"
                name="note"
                placeholder={dict.mealNotePlaceholder}
                maxLength={MAX_MEAL_NOTE_LENGTH}
                defaultValue={isEdit ? (props.entry.note ?? "") : undefined}
              />
            </div>
          )}

          <DialogFormError state={state} />
          <DialogFooter>
            <Button type="submit" disabled={pending}>
              <PendingLabel
                pending={pending}
                busy={isEdit ? dict.saving : dict.adding}
                idle={isEdit ? dict.save : dict.add}
              />
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
