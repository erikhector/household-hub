"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { ArrowLeft, Camera, ClipboardPaste, FileText, Link2, Plus, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button, wrappingButtonClass } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DecimalInput } from "@/components/shared/decimal-input";
import { Label } from "@/components/ui/label";
import { PendingLabel } from "@/components/ui/pending-label";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import { guardFormAction } from "@/components/shared/guard-form-action";
import { guardRequest } from "@/components/shared/guard-request";
import { keepFormOnReset } from "@/components/shared/keep-form-on-reset";
import { DialogFormError, useDialogError } from "@/components/shared/use-dialog-form-action";
import { PreviewError } from "@/components/meal-planning/preview-error";
import { Textarea } from "@/components/ui/textarea";
import { ComboField } from "@/components/inventory/combo-field";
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
  createRecipeAction,
  importRecipeFromUrlAction,
  previewIngredientMatchesAction,
  updateRecipeAction,
  type ImportedRecipeIngredient,
  type ImportRecipeState,
  type IngredientPreview,
} from "@/app/dashboard/meal-planning/recipe-actions";
import { importRecipeFromPhotoAction } from "@/app/dashboard/meal-planning/recipe-photo-actions";
import { fileToResizedDataUrl } from "@/lib/image-resize";
import {
  IngredientReviewStep,
  reviewRowError,
  UNIT_CHOICE_RESET,
  type ReviewRow,
  type ReviewState,
} from "@/components/meal-planning/ingredient-review-step";
import type { RecipeData, RecipeDetail } from "@/components/meal-planning/types";
import { rowUnitChoice } from "@/lib/recipes/unit-choice";
import { newUid } from "@/lib/uid";
import {
  defaultNewItemUnit,
  defaultReviewChoice,
  ingredientBaseName,
  ingredientNeedsReview,
} from "@/lib/recipes/ingredient-match";
import { format, formatDecimal, plural } from "@/lib/i18n/format";
import { RECIPE_TAGS, type RecipeTag } from "@/lib/recipe-tags";
import { MEAL_TYPES, type MealType } from "@/app/dashboard/meal-planning/meal-types";
import { cn } from "@/lib/utils";
import { parseRecipeText } from "@/lib/recipe-import/parse-text";
import type { FileRecipe } from "@/lib/recipe-import/parse-file";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { parseDecimal } from "@/lib/decimal-input";
import { withCommonUnits } from "@/lib/units";
import {
  appendIngredientRows,
  blankRow,
  MAX_NOTE_LENGTH,
  MAX_RAW_TEXT_LENGTH,
  rowsFromPastedText,
  type IngredientRow,
} from "@/components/meal-planning/recipe-ingredient-rows";

type MealPlanningDict = Dictionary["mealPlanning"];

// wrappingButtonClass for an `xs` button: same wrapping, but it keeps the
// size's own 24 px floor with a mouse.
const wrappingXsButtonClass = cn(wrappingButtonClass, "min-h-6 py-0.5");
const initialImportState: ImportRecipeState = {};

function rowsFromRecipe(recipe: RecipeDetail | undefined, locale: string): IngredientRow[] {
  if (!recipe || recipe.ingredients.length === 0) return [blankRow()];
  return recipe.ingredients.map((ingredient) => ({
    uid: ingredient.id,
    name: ingredient.name,
    quantity: formatDecimal(ingredient.quantity, locale, 10),
    unit: ingredient.unit,
    unitTouched: true,
    linkedItemId: ingredient.inventoryItemId,
    untracked: ingredient.untracked,
    linkedName: ingredient.name,
    rawText: ingredient.rawText ?? "",
    note: ingredient.note ?? "",
  }));
}

const nameUnchanged = (row: IngredientRow) => row.name.trim() === row.linkedName.trim();

function currentLink(row: IngredientRow): string | null {
  return row.linkedItemId && nameUnchanged(row) ? row.linkedItemId : null;
}

// Turns a preview into the review step's rows. A row the user already
// decided on in an earlier pass (they went Back and pressed Save again)
// keeps that decision as long as its name and unit are unchanged.
function buildReview(
  rows: IngredientRow[],
  preview: IngredientPreview,
  previous: ReviewState | null,
): ReviewState {
  const reviewRows = rows.map((row, index): ReviewRow => {
    const name = row.name.trim();
    const unit = row.unit.trim() || "pcs";
    const label = [row.quantity.trim(), unit, name].filter(Boolean).join(" ");
    const quantity = parseDecimal(row.quantity) > 0 ? parseDecimal(row.quantity) : 1;
    const earlier = previous?.rows.find((r) => r.uid === row.uid && r.name === name && r.unit === unit);
    // The quantity may have changed while the decision still stands.
    if (earlier) return { ...earlier, label, quantity };
    const match = preview.matches[index];
    const newName = ingredientBaseName(name);
    return {
      uid: row.uid,
      label,
      name,
      quantity,
      unit,
      status: match.status,
      needsReview: ingredientNeedsReview(match),
      defaultUntracked: match.untracked,
      ...defaultReviewChoice(match),
      candidateIds: match.candidateIds,
      newName,
      newCategory: preview.guessedCategories[index] ?? "",
      newUnit: defaultNewItemUnit(unit),
      newUnitTouched: false,
      ...UNIT_CHOICE_RESET,
    };
  });
  return { rows: reviewRows, items: preview.items, categories: preview.categories };
}

// The per-row decision fields the save action reads, appended in the same
// order as the ingredient inputs already in the form (blank rows included,
// so the parallel arrays line up).
function appendDecisions(formData: FormData, rows: IngredientRow[], review: ReviewState | null, locale: string) {
  for (const row of rows) {
    formData.append("ingredientRawText", row.rawText);
    formData.append("ingredientNote", row.note);
    const decided = review?.rows.find((r) => r.uid === row.uid);
    const isNew = decided?.mode === "new";
    formData.append("ingredientDecision", decided ? decided.mode : "");
    formData.append("ingredientItemId", decided?.mode === "existing" ? decided.selectedId : "");
    formData.append("ingredientNewName", isNew ? decided.newName.trim() : "");
    formData.append("ingredientNewCategory", isNew ? decided.newCategory.trim() : "");
    formData.append("ingredientNewUnit", isNew ? decided.newUnit.trim() : "");
    // MATCH-3: what to do about a unit the item can't convert.
    const choice = decided && review && decided.mode !== "untracked" ? rowUnitChoice(decided, review.items, locale) : null;
    formData.append("ingredientUnitAction", choice?.action ?? "");
    formData.append("ingredientUnitFactor", choice?.action === "remember" ? String(choice.factor ?? "") : "");
    formData.append(
      "ingredientOverrideQuantity",
      choice?.action === "override" ? String(choice.overrideQuantity ?? "") : "",
    );
  }
}

type ComponentRow = { uid: string; componentRecipeId: string; quantity: string };

function componentRowsFromRecipe(recipe: RecipeDetail | undefined, locale: string): ComponentRow[] {
  if (!recipe) return [];
  return recipe.components.map((component) => ({
    uid: component.id,
    componentRecipeId: component.componentRecipeId,
    quantity: formatDecimal(component.quantity, locale, 10),
  }));
}

const mealTypeDictKey = {
  BREAKFAST: "mealTypeBreakfast",
  LUNCH: "mealTypeLunch",
  DINNER: "mealTypeDinner",
  SNACK: "mealTypeSnack",
} as const;

export function RecipeFormDialog({
  dict,
  locale,
  mode,
  recipe,
  allRecipes,
  ingredientNames,
  ingredientUnits,
  handle,
  startAtReview = false,
  photoImportConfigured = false,
  initialImportUrl = "",
  initialRecipe,
  onCreated,
  onClosed,
  onDelete,
}: {
  dict: MealPlanningDict;
  locale: string;
  mode: "create" | "edit";
  /** Edit mode: the recipe as just read from the server, text included. A
   * save replaces every field, so it is never the page's own row, which has
   * no instructions or notes (PERF-42, useOpenWithRecipe). */
  recipe?: RecipeDetail;
  allRecipes: RecipeData[];
  ingredientNames: string[];
  ingredientUnits: Record<string, string>;
  /** Opened through a handle (the recipe sheet's Edit, or the Recipes tab's
   * "New recipe"), so the opener can stay in the page's chunk (PERF-26). */
  handle: DialogHandle;
  /** "Review ingredient matches" (MATCH-5): open an existing recipe
   * straight at step 2, with every row's current link as its decision. */
  startAtReview?: boolean;
  /** GAP-54: a vision provider key is set server-side. Without one the
   * "Import from a photo" button is hidden (there is no OCR fallback). */
  photoImportConfigured?: boolean;
  /** GAP-67: a link shared to Squirrel from another app. Only fills the
   * "Import from a URL" field; nothing is fetched until the user taps Import. */
  initialImportUrl?: string;
  /** Create mode: start from this recipe (the Discover sheet's pick) instead
   * of a blank form. Applied each time the dialog opens while it is set, so
   * the user still reviews and edits before saving; a later open without it
   * is blank again, because every open re-seeds the fields first. */
  initialRecipe?: FileRecipe;
  /** Create mode: called with the new recipe's id after a successful save,
   * once the dialog has closed, so the opener can go on to plan it. */
  onCreated?: (recipeId: string) => void;
  /** Called once the dialog has finished closing (cancel or save, after its
   * exit animation), so an opener can drop the `initialRecipe` it passed and
   * open what comes next without racing this dialog's focus return. */
  onClosed?: () => void;
  /** UX-165: Delete lives here, at the end of the edit form, not in the
   * recipe sheet beside the sticky Cook (M2). The recipe manager passes its
   * undoable delete; only the sheet's Edit gets it. */
  onDelete?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(recipe?.name ?? "");
  const [servings, setServings] = useState(String(recipe?.servings ?? 4));
  const [instructions, setInstructions] = useState(recipe?.instructions ?? "");
  const [sourceUrl, setSourceUrl] = useState(recipe?.sourceUrl ?? "");
  const [notes, setNotes] = useState(recipe?.notes ?? "");
  const [ingredients, setIngredients] = useState<IngredientRow[]>(() => rowsFromRecipe(recipe, locale));
  const [components, setComponents] = useState<ComponentRow[]>(() => componentRowsFromRecipe(recipe, locale));
  // "Paste ingredients": an inline box in the ingredients section (not one
  // more dialog), whose lines become rows only when the user confirms.
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const pasteRef = useRef<HTMLTextAreaElement>(null);
  const pasteButtonRef = useRef<HTMLButtonElement>(null);
  // GAP-100: "Paste a recipe", the same kind of inline box for a whole
  // recipe as text, in the import section.
  const [recipeTextOpen, setRecipeTextOpen] = useState(false);
  const [recipeText, setRecipeText] = useState("");
  const [recipeTextError, setRecipeTextError] = useState<string | null>(null);
  const recipeTextRef = useRef<HTMLTextAreaElement>(null);
  const recipeTextButtonRef = useRef<HTMLButtonElement>(null);
  const closeRecipeText = () => {
    setRecipeTextOpen(false);
    setRecipeText("");
    setRecipeTextError(null);
  };
  // GAP-29: a Set for the toggle logic; rendered in RECIPE_TAGS order below
  // regardless of click order, and posted as one hidden `tags` input each.
  const [tags, setTags] = useState<Set<RecipeTag>>(() => new Set(recipe?.tags ?? []));
  const toggleTag = (tag: RecipeTag) =>
    setTags((current) => {
      const next = new Set(current);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
  // GAP-72: the course chips, same mechanics as the tags above.
  const [mealTypes, setMealTypes] = useState<Set<MealType>>(() => new Set(recipe?.mealTypes ?? []));
  const toggleMealType = (type: MealType) =>
    setMealTypes((current) => {
      const next = new Set(current);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  const [importUrl, setImportUrl] = useState(initialImportUrl);
  const hasNutrition = (r: RecipeDetail | undefined) =>
    r != null &&
    (r.caloriesPerServing != null ||
      r.proteinGramsPerServing != null ||
      r.carbsGramsPerServing != null ||
      r.fatGramsPerServing != null);
  const [showNutrition, setShowNutrition] = useState(() => hasNutrition(recipe));
  const [caloriesPerServing, setCaloriesPerServing] = useState(
    recipe?.caloriesPerServing != null ? String(recipe.caloriesPerServing) : "",
  );
  const [proteinGramsPerServing, setProteinGramsPerServing] = useState(
    recipe?.proteinGramsPerServing != null ? formatDecimal(recipe.proteinGramsPerServing, locale, 10) : "",
  );
  const [carbsGramsPerServing, setCarbsGramsPerServing] = useState(
    recipe?.carbsGramsPerServing != null ? formatDecimal(recipe.carbsGramsPerServing, locale, 10) : "",
  );
  const [fatGramsPerServing, setFatGramsPerServing] = useState(
    recipe?.fatGramsPerServing != null ? formatDecimal(recipe.fatGramsPerServing, locale, 10) : "",
  );

  // Every other household recipe can be added as a sub-recipe — a brand-new
  // recipe (no `recipe.id` yet) can't be anyone's own descendant, so nothing
  // needs excluding beyond itself in edit mode. The server re-validates for
  // real (see wouldCreateCycle in actions.ts); this only drives the picker.
  const componentCandidates = allRecipes.filter((candidate) => candidate.id !== recipe?.id);

  // MATCH-1: Save first previews the ingredient matches, and only shows
  // step 2 ("Match ingredients") when some row isn't confident.
  const [step, setStep] = useState<"recipe" | "review">("recipe");
  const [review, setReview] = useState<ReviewState | null>(null);
  const [reviewAttempted, setReviewAttempted] = useState(false);
  const updateReviewRow = (uid: string, patch: Partial<ReviewRow>) =>
    setReview((current) =>
      current && { ...current, rows: current.rows.map((row) => (row.uid === uid ? { ...row, ...patch } : row)) },
    );
  const resetReview = () => {
    setStep("recipe");
    setReview(null);
    setReviewAttempted(false);
  };

  // Keyboard and screen-reader users get told when the dialog changes under
  // them: a step change scrolls the form back to the top and focuses the
  // new title, and a blocked Save focuses the first row that needs a choice.
  // Requested from the action (or a click), and carried out once React has
  // rendered the result. `id` makes a repeated request for the same target
  // run again. A failed save's error line takes focus itself
  // (DialogFormError).
  const formRef = useRef<HTMLFormElement>(null);
  // UX-183b: a missing name or portions count is worded under the field in
  // the page's language (`noValidate`), not by the browser's own bubble.
  const req = useRequiredFields();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [focusRequest, setFocusRequest] = useState<{ target: "title" | "invalid"; id: number } | null>(null);
  const requestFocus = (target: "title" | "invalid") =>
    setFocusRequest((current) => ({ target, id: (current?.id ?? 0) + 1 }));
  const goBack = () => {
    setStep("recipe");
    requestFocus("title");
  };
  useEffect(() => {
    if (!focusRequest) return;
    if (focusRequest.target === "title") {
      formRef.current?.scrollTo({ top: 0 });
      titleRef.current?.focus();
      return;
    }
    const target = formRef.current?.querySelector<HTMLElement>('input[aria-invalid="true"]');
    target?.scrollIntoView({ block: "center" });
    target?.focus();
  }, [focusRequest]);

  // True only while the read-only preview runs, so the button says
  // "Checking ingredients…" then, and "Saving…" during the save itself.
  const [checking, setChecking] = useState(false);

  const action = mode === "create" ? createRecipeAction : updateRecipeAction;
  // UX-237: what a lost save says. Creating again would make a second recipe,
  // so that one asks to check the recipes first; an edit can be sent again.
  const saveFailedMessage = mode === "create" ? dict.recipesUnconfirmed : dict.prepConnectionError;
  const error = useDialogError(open);
  const [, formAction, pending] = useActionState(async (_prevState: null, formData: FormData) => {
    // A failure shows in the form, or as a toast once the form is closed. A
    // form opened again since is left alone.
    const { shown, fail } = error.attempt();
    // useActionState always runs the action from the latest committed
    // render, so `step`, `review` and `ingredients` here are current.
    const rows = ingredients;
    const filledRows = rows.filter((row) => row.name.trim());
    let decided = review;
    if (step === "recipe") {
      setChecking(true);
      const preview = await guardRequest(
        () =>
          previewIngredientMatchesAction(
            filledRows.map((row) => ({
              name: row.name.trim(),
              unit: row.unit.trim(),
              linkedItemId: currentLink(row),
              untracked: row.untracked && nameUnchanged(row),
            })),
          ),
        // Nothing has been saved yet, so trying again is always safe.
        { error: dict.prepConnectionError },
      );
      setChecking(false);
      if ("error" in preview) {
        fail(preview.error);
        return null;
      }
      decided = buildReview(filledRows, preview, review);
      if (decided.rows.some((row) => row.needsReview)) {
        if (!shown()) return null;
        setReview(decided);
        setReviewAttempted(false);
        setStep("review");
        requestFocus("title");
        return null;
      }
    } else if (review?.rows.some((row) => reviewRowError(row, review.items, dict.ingredientReview, locale))) {
      setReviewAttempted(true);
      requestFocus("invalid");
      return null;
    }
    appendDecisions(formData, rows, decided, locale);

    const result = await guardFormAction(action, saveFailedMessage)({}, formData);
    if (result.error) {
      fail(result.error);
    } else {
      // Rows the save can actually link: a chosen item, or a new item with
      // a name (the server leaves anything else unlinked).
      const linked =
        decided?.rows.filter((row) =>
          row.mode === "existing" ? row.selectedId : row.mode === "new" ? row.newName.trim() : false,
        ).length ?? 0;
      if (linked > 0) {
        toast.success(format(plural(linked, dict.ingredientReview.savedLinked), { count: linked }));
      }
      if (!shown()) return null;
      setOpen(false);
      resetReview();
      if (mode === "create") {
        setName("");
        setServings("4");
        setInstructions("");
        setSourceUrl("");
        setNotes("");
        setIngredients([blankRow()]);
        setPasteOpen(false);
        setPasteText("");
        closeRecipeText();
        setComponents([]);
        setTags(new Set());
        setMealTypes(new Set());
        setImportUrl("");
        setShowNutrition(false);
        setCaloriesPerServing("");
        setProteinGramsPerServing("");
        setCarbsGramsPerServing("");
        setFatGramsPerServing("");
        if (result.createdId) onCreated?.(result.createdId);
      }
    }
    return null;
  }, null);

  // Pre-fills the manual fields from a successful import, for the user to
  // review/edit before saving — never auto-saves. Mirrors the main form's
  // action wrapper above: state updates happen right after the action
  // resolves, not in a useEffect (which would set state synchronously
  // during a render pass).
  // Shared by the URL, photo (GAP-54) and pasted-text (GAP-100) imports: all
  // hand over this shape.
  const applyImportedRecipe = (recipe: {
    name: string;
    /** Only a file/Discover recipe or a pasted text carries servings; the
     * URL and photo imports leave the field as it is. */
    servings?: number | null;
    instructions: string;
    ingredients: ImportedRecipeIngredient[];
    tags?: RecipeTag[];
    /** GAP-70: the imported address (URL import, file or Discover recipe,
     * pasted text). */
    sourceUrl?: string | null;
    notes?: string | null;
  }) => {
    if (recipe.name) setName(recipe.name);
    if (recipe.servings) setServings(String(recipe.servings));
    if (recipe.instructions) setInstructions(recipe.instructions);
    if (recipe.sourceUrl) setSourceUrl(recipe.sourceUrl);
    if (recipe.notes) setNotes(recipe.notes);
    if (recipe.ingredients.length > 0) {
      setIngredients(
        // The parser splits the prep note off the name (MATCH-4) and
        // hands it over as `note`, which the row keeps as its own field.
        recipe.ingredients.map((ingredient) => ({
          uid: newUid(),
          name: ingredient.name,
          quantity: formatDecimal(ingredient.quantity, locale, 10),
          unit: ingredient.unit,
          unitTouched: true,
          linkedItemId: null,
          untracked: false,
          linkedName: "",
          // Clamped to the save action's caps, so an unusually long
          // imported line can't make the whole save fail.
          rawText: (ingredient.rawText ?? "").slice(0, MAX_RAW_TEXT_LENGTH),
          note: (ingredient.note ?? "").slice(0, MAX_NOTE_LENGTH),
        })),
      );
    }
    // Only ever adds: a page's own diet claim (GAP-29) pre-ticks chips
    // for review, but never un-ticks one the user already chose.
    if (recipe.tags && recipe.tags.length > 0) {
      const imported = recipe.tags;
      setTags((current) => new Set([...current, ...imported]));
    }
  };
  // Bumped each time the dialog opens or closes, so an answer that comes back
  // after that is dropped (the URL import, and "Review ingredient matches").
  const loadId = useRef(0);
  // The URL import's result line, once a pasted text has filled in the form
  // instead: "This site doesn't allow imports" no longer describes it.
  const [importResultStale, setImportResultStale] = useState(false);
  const [importState, importFormAction, importPending] = useActionState(async (
    prevState: ImportRecipeState,
    formData: FormData,
  ) => {
    const opening = loadId.current;
    const result = await guardFormAction(importRecipeFromUrlAction, dict.prepConnectionError)(prevState, formData);
    // The form it was meant for has closed: nothing to fill in or to say.
    if (opening !== loadId.current) return prevState;
    setImportResultStale(false);
    if (result.recipe) applyImportedRecipe(result.recipe);
    return result;
  }, initialImportState);

  // GAP-54: "Import from a photo". Resizes client-side (the same canvas
  // resize as the receipt scan), then the action reads the recipe off it.
  // A failure toasts and touches nothing; a success pre-fills like the URL
  // import and still saves nothing until the user submits.
  const photoInputRef = useRef<HTMLInputElement>(null);
  const [photoPending, setPhotoPending] = useState(false);
  const importFromPhoto = async (file: File) => {
    setPhotoPending(true);
    try {
      const result = await importRecipeFromPhotoAction(await fileToResizedDataUrl(file));
      if (result.recipe) {
        applyImportedRecipe(result.recipe);
        toast.success(dict.importPhotoSuccess);
      } else {
        toast.error(result.error ?? dict.importPhotoErrorFailed);
      }
    } catch {
      toast.error(dict.importPhotoErrorFailed);
    } finally {
      setPhotoPending(false);
    }
  };

  // GAP-100: "Paste a recipe". Read in the browser, with no request; a text
  // it can't read changes nothing and keeps the text for another try.
  useEffect(() => {
    if (recipeTextOpen) recipeTextRef.current?.focus();
  }, [recipeTextOpen]);
  const applyRecipeText = () => {
    const result = parseRecipeText(recipeText);
    if (!result.ok) {
      setRecipeTextError(
        result.error === "tooLong" ? dict.pasteRecipeErrorTooLong : dict.pasteRecipeErrorNoIngredients,
      );
      recipeTextRef.current?.focus();
      return;
    }
    applyImportedRecipe(result.recipe);
    setImportResultStale(true);
    closeRecipeText();
    nameInputRef.current?.focus();
    toast.success(dict.pasteRecipeSuccess);
  };

  // MATCH-5: "Review ingredient matches" runs the same read-only preview
  // Save does, over the rows as saved. A linked row is sent with its link
  // and a Don't-track row as untracked, so the matcher keeps both exactly
  // as they are (source "linked") and only a row with no link at all (its
  // item was deleted) is matched afresh. Saving then goes through the
  // normal save with these decisions, so a moved link is saved and learned
  // as in any edit, and an untouched row is saved as it was. `loadId`
  // drops a preview that returns after the dialog was closed or reopened.
  const [loadError, setLoadError] = useState<string | null>(null);
  const openAtReview = async (rows: IngredientRow[]) => {
    const id = ++loadId.current;
    const filledRows = rows.filter((row) => row.name.trim());
    setStep("review");
    setLoadError(null);
    const preview = await guardRequest(
      () =>
        previewIngredientMatchesAction(
          filledRows.map((row) => ({
            name: row.name.trim(),
            unit: row.unit.trim(),
            linkedItemId: row.linkedItemId,
            untracked: row.untracked,
          })),
        ),
      { error: dict.prepConnectionError },
    );
    if (id !== loadId.current) return;
    if ("error" in preview) {
      setLoadError(preview.error);
      return;
    }
    setReview(buildReview(filledRows, preview, null));
    requestFocus("title");
  };

  // GAP-67: a shared link belongs to the first open only. Once the dialog
  // closes it is spent, so reopening starts with an empty import field.
  const prefillImportUrl = useRef(initialImportUrl);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    loadId.current++;
    if (!next) prefillImportUrl.current = "";
    if (next) {
      error.clear();
      setImportResultStale(true);
      resetReview();
      setName(recipe?.name ?? "");
      setServings(String(recipe?.servings ?? 4));
      setInstructions(recipe?.instructions ?? "");
      setSourceUrl(recipe?.sourceUrl ?? "");
      setNotes(recipe?.notes ?? "");
      setIngredients(rowsFromRecipe(recipe, locale));
      setPasteOpen(false);
      setPasteText("");
      closeRecipeText();
      setComponents(componentRowsFromRecipe(recipe, locale));
      setTags(new Set(recipe?.tags ?? []));
      setMealTypes(new Set(recipe?.mealTypes ?? []));
      setImportUrl(prefillImportUrl.current);
      setShowNutrition(hasNutrition(recipe));
      setCaloriesPerServing(recipe?.caloriesPerServing != null ? String(recipe.caloriesPerServing) : "");
      setProteinGramsPerServing(
        recipe?.proteinGramsPerServing != null ? formatDecimal(recipe.proteinGramsPerServing, locale, 10) : "",
      );
      setCarbsGramsPerServing(
        recipe?.carbsGramsPerServing != null ? formatDecimal(recipe.carbsGramsPerServing, locale, 10) : "",
      );
      setFatGramsPerServing(recipe?.fatGramsPerServing != null ? formatDecimal(recipe.fatGramsPerServing, locale, 10) : "");
      // After the blank/edit seeding above, so it overrides those values in
      // the same batch. Create mode only: edit has its own recipe.
      if (mode === "create" && initialRecipe) applyImportedRecipe(initialRecipe);
      if (startAtReview && recipe) void openAtReview(rowsFromRecipe(recipe, locale));
    }
  };

  // A row added by the button, by Enter in the last row, or the first of a
  // paste gets focus once it has rendered, so typing a long recipe never
  // means reaching back for the mouse or scrolling up for a button.
  const [focusRowUid, setFocusRowUid] = useState<string | null>(null);
  useEffect(() => {
    if (!focusRowUid) return;
    // Uids are never reused, so each request runs once without a reset.
    document.getElementById(`ingredient-name-${focusRowUid}`)?.focus();
  }, [focusRowUid]);
  const addRow = () => {
    const row = blankRow();
    setIngredients((rows) => [...rows, row]);
    setFocusRowUid(row.uid);
  };
  // Enter in a row's unit: on to the next row's name, or a new row after
  // the last one — never a half-filled submit (UX-93).
  const nextRowOrAdd = (uid: string) => {
    const index = ingredients.findIndex((row) => row.uid === uid);
    const next = ingredients[index + 1];
    if (next) document.getElementById(`ingredient-name-${next.uid}`)?.focus();
    else addRow();
  };
  // Tapping `Use "X"` in a row's unit only accepts it: on to the next row's
  // name if there is one, but never a new blank row, which is Enter's job.
  const nextRowOrStay = (uid: string) => {
    const index = ingredients.findIndex((row) => row.uid === uid);
    const next = ingredients[index + 1];
    document.getElementById(next ? `ingredient-name-${next.uid}` : `ingredient-unit-${uid}`)?.focus();
  };
  useEffect(() => {
    if (pasteOpen) pasteRef.current?.focus();
  }, [pasteOpen]);
  const closePaste = () => {
    setPasteOpen(false);
    setPasteText("");
  };
  const applyPaste = () => {
    const pasted = rowsFromPastedText(pasteText, locale);
    if (pasted.length === 0) return;
    setIngredients((rows) => appendIngredientRows(rows, pasted));
    closePaste();
    setFocusRowUid(pasted[0].uid);
  };
  // UX-127: the same unit suggestions as the other forms — the common
  // units, then the ones the household's pantry already counts in.
  const unitOptions = withCommonUnits([...new Set(Object.values(ingredientUnits))].sort());
  const removeRow = (uid: string) =>
    setIngredients((rows) => (rows.length > 1 ? rows.filter((r) => r.uid !== uid) : rows));
  const updateRow = (uid: string, field: "name" | "quantity" | "unit", value: string) =>
    setIngredients((rows) =>
      rows.map((row) => {
        if (row.uid !== uid) return row;
        const r = { ...row, rawText: "" };
        if (field === "unit") return { ...r, unit: value, unitTouched: true };
        if (field === "name") {
          const matchedUnit = ingredientUnits[value.trim().toLowerCase()];
          if (!r.unitTouched && matchedUnit) return { ...r, name: value, unit: matchedUnit };
          return { ...r, name: value };
        }
        return { ...r, [field]: value };
      }),
    );

  // A fresh row always starts pointed at a real, not-yet-used recipe (never
  // an empty selection) — addComponentRow is a no-op once every candidate is
  // already in use, and the "Add sub-recipe" button is disabled to match.
  const usedComponentIds = new Set(components.map((c) => c.componentRecipeId));
  const hasAvailableComponentRecipe = componentCandidates.some((c) => !usedComponentIds.has(c.id));
  const addComponentRow = () => {
    const next = componentCandidates.find((c) => !usedComponentIds.has(c.id));
    if (!next) return;
    setComponents((rows) => [...rows, { uid: newUid(), componentRecipeId: next.id, quantity: "1" }]);
  };
  const removeComponentRow = (uid: string) =>
    setComponents((rows) => rows.filter((r) => r.uid !== uid));
  const updateComponentRow = (uid: string, field: "componentRecipeId" | "quantity", value: string) =>
    setComponents((rows) => rows.map((r) => (r.uid === uid ? { ...r, [field]: value } : r)));
  const optionsForComponentRow = (row: ComponentRow) =>
    componentCandidates.filter(
      (c) => c.id === row.componentRecipeId || !components.some((other) => other.uid !== row.uid && other.componentRecipeId === c.id),
    );

  return (
    <Dialog
      open={open}
      onOpenChange={handleOpenChange}
      onOpenChangeComplete={(isOpen) => {
        if (!isOpen) onClosed?.();
      }}
      longForm
      handle={handle}
    >
      <DialogContent
        className="sm:max-w-md"
        initialFocus={nameInputRef}
      >
        <DialogHeader>
          {step === "review" ? (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={dict.ingredientReview.back}
                onClick={goBack}
                disabled={pending}
              >
                <ArrowLeft className="size-4" />
              </Button>
              <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
                {dict.ingredientReview.title}
              </DialogTitle>
            </div>
          ) : (
            <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
              {mode === "create" ? dict.newRecipeDialogTitle : dict.editRecipeDialogTitle}
            </DialogTitle>
          )}
        </DialogHeader>
        {/* A sibling form, not nested inside the create/edit form below (HTML
            forms can't nest) — importing just populates the manual fields'
            state for review, it never saves anything itself. */}
        <form
          action={importFormAction}
          hidden={step === "review"}
          className="flex flex-col gap-2 rounded-md border border-dashed p-3"
        >
          <Label htmlFor="recipe-import-url">{dict.importUrlLabel}</Label>
          {/* M9: this row and the ones below wrap when large text leaves a
              field too narrow to read, instead of shrinking it (UX-238). */}
          <div className="flex flex-wrap items-center gap-2">
            <Input
              autoComplete="off"
              enterKeyHint="go"
              id="recipe-import-url"
              name="url"
              type="url"
              value={importUrl}
              onChange={(e) => setImportUrl(e.target.value)}
              placeholder={dict.importUrlPlaceholder}
              className="min-w-[min(8rem,100%)] flex-1"
            />
            <Button type="submit" variant="outline" className={wrappingButtonClass} disabled={importPending || !importUrl.trim()}>
              <Link2 className="size-3.5" />
              {importPending ? dict.importing : dict.importButton}
            </Button>
          </div>
          {/* UX-238: flex-auto, not flex-1, so each button starts at its
              label's width and the row wraps when both don't fit (most
              phones). flex-1 starts at 0, where the button's min-w-11 lets
              it shrink below its label instead. */}
          <div className="flex flex-wrap gap-2">
            {photoImportConfigured && (
              <>
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  aria-label={dict.importPhotoButton}
                  tabIndex={-1}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void importFromPhoto(file);
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  className={cn("flex-auto", wrappingButtonClass)}
                  disabled={photoPending}
                  onClick={() => photoInputRef.current?.click()}
                >
                  <Camera className="size-3.5" />
                  {/* Keeps its width while reading, or the row could unwrap. */}
                  <PendingLabel pending={photoPending} idle={dict.importPhotoButton} busy={dict.importPhotoReading} />
                </Button>
              </>
            )}
            <Button
              ref={recipeTextButtonRef}
              type="button"
              variant="outline"
              className={cn("flex-auto", wrappingButtonClass)}
              aria-expanded={recipeTextOpen}
              aria-controls="recipe-paste-text-panel"
              onClick={() => (recipeTextOpen ? closeRecipeText() : setRecipeTextOpen(true))}
            >
              <FileText className="size-3.5" />
              {dict.pasteRecipe}
            </Button>
          </div>
          {recipeTextOpen && (
            <div id="recipe-paste-text-panel" className="flex flex-col gap-2 pt-1">
              <Label htmlFor="recipe-paste-text">{dict.pasteRecipeLabel}</Label>
              {/* No `name`: the text is never posted. No `maxLength` either,
                  which would cut a long paste short without a word. */}
              <Textarea
                ref={recipeTextRef}
                id="recipe-paste-text"
                autoComplete="off"
                value={recipeText}
                onChange={(e) => {
                  setRecipeText(e.target.value);
                  setRecipeTextError(null);
                }}
                placeholder={dict.pasteRecipePlaceholder}
                rows={8}
                aria-invalid={recipeTextError ? true : undefined}
                aria-describedby={
                  recipeTextError
                    ? `${fieldErrorId("recipe-paste-text")} recipe-paste-text-hint`
                    : "recipe-paste-text-hint"
                }
              />
              <FieldError fieldId="recipe-paste-text">{recipeTextError}</FieldError>
              <p id="recipe-paste-text-hint" className="text-xs text-muted-foreground">
                {dict.pasteRecipeHint}
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    closeRecipeText();
                    recipeTextButtonRef.current?.focus();
                  }}
                >
                  {dict.pasteRecipeCancel}
                </Button>
                {/* Outline like the box's other imports: Save stays the
                    form's one primary action. */}
                <Button type="button" variant="outline" className={wrappingButtonClass} onClick={applyRecipeText} disabled={!recipeText.trim()}>
                  {dict.pasteRecipeApply}
                </Button>
              </div>
            </div>
          )}
          {!importResultStale && importState.error && <p role="alert" className="text-sm text-destructive">{importState.error}</p>}
          {/* Only a JSON-LD import is the site's own structured data; the
              Microdata and heading-heuristic fallbacks (GAP-31) are guesses,
              so they get a louder, explicit "review before saving" notice
              instead of the plain success line. */}
          {!importResultStale && !importState.error && importState.recipe && importState.recipe.source === "jsonld" && (
            <p className="text-sm text-success">{dict.importSuccess}</p>
          )}
          {!importResultStale && !importState.error && importState.recipe && importState.recipe.source !== "jsonld" && (
            <p
              role="status"
              className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/5 p-2 text-sm text-warning"
            >
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              {dict.importLowConfidence}
            </p>
          )}
        </form>

        {/* Not its own scroll container: DialogContent already scrolls, and
            a second scroller nested inside it (with the import form above
            pushing it past the sheet's height) left iOS Safari stuck — a
            swipe on the form never hands over to the sheet, so the bottom
            of the form and the save button couldn't be reached. */}
        <form
          ref={formRef}
          action={formAction}
          onSubmit={(event) => {
            // Step 2 (ingredient review) only submits after step 1 passed.
            if (step !== "recipe") return;
            req.check(event, [
              { name: "name", id: "recipe-name", message: dict.recipeNameRequired },
              { name: "servings", id: "recipe-servings", message: dict.servingsRequired, numeric: true },
            ]);
          }}
          onReset={keepFormOnReset}
          onInput={req.onInput}
          noValidate
          className="flex flex-col gap-4"
        >
          {mode === "edit" && recipe && (
            <input type="hidden" name="recipeId" value={recipe.id} />
          )}

          {step === "review" && review && (
            <IngredientReviewStep
              review={review}
              dict={dict}
              locale={locale}
              attempted={reviewAttempted}
              onRowChange={updateReviewRow}
              expandMatched={startAtReview}
            />
          )}
          {step === "review" && !review && !loadError && (
            <p role="status" className="text-sm text-muted-foreground">
              {dict.ingredientReview.checking}
            </p>
          )}
          {step === "review" && !review && loadError && (
            <PreviewError
              message={loadError}
              retryLabel={dict.prepRetry}
              onRetry={() => void openAtReview(rowsFromRecipe(recipe, locale))}
            />
          )}

          {/* Step 1 stays mounted (only hidden) while step 2 shows, so its
              fields are still part of the form that Save submits. */}
          <div hidden={step === "review"} className="flex flex-col gap-4">

          <div className="flex flex-wrap gap-3">
            <div className="flex min-w-[min(8rem,100%)] flex-1 flex-col gap-2">
              <Label htmlFor="recipe-name">{dict.recipeNameLabel}</Label>
              <Input
                autoComplete="off"
                ref={nameInputRef}
                id="recipe-name"
                name="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={120}
                aria-invalid={req.messageFor("name") ? true : undefined}
                aria-describedby={req.messageFor("name") ? fieldErrorId("recipe-name") : undefined}
              />
              <FieldError fieldId="recipe-name">{req.messageFor("name")}</FieldError>
            </div>
            <div className="flex w-24 shrink-0 flex-col gap-2">
              <Label htmlFor="recipe-servings">{dict.servingsLabel}</Label>
              <Input
                id="recipe-servings"
                name="servings"
                type="number"
                inputMode="numeric"
                min={1}
                max={1000}
                step={1}
                value={servings}
                onChange={(e) => setServings(e.target.value)}
                required
                aria-invalid={req.messageFor("servings") ? true : undefined}
                aria-describedby={req.messageFor("servings") ? fieldErrorId("recipe-servings") : undefined}
              />
              <FieldError fieldId="recipe-servings">{req.messageFor("servings")}</FieldError>
            </div>
          </div>
          <p className="-mt-2 text-xs text-muted-foreground">{dict.servingsHint}</p>

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label>{dict.ingredientsLabel}</Label>
              <Button
                ref={pasteButtonRef}
                type="button"
                variant="outline"
                size="xs"
                className={wrappingXsButtonClass}
                aria-expanded={pasteOpen}
                aria-controls="recipe-paste-ingredients-panel"
                onClick={() => (pasteOpen ? closePaste() : setPasteOpen(true))}
              >
                <ClipboardPaste className="size-3" />
                {dict.pasteIngredients}
              </Button>
            </div>
            {pasteOpen && (
              <div
                id="recipe-paste-ingredients-panel"
                className="flex flex-col gap-2 rounded-md border border-dashed p-3"
              >
                <Label htmlFor="recipe-paste-ingredients">{dict.pasteIngredientsLabel}</Label>
                {/* No `name`: the text is never posted, only the rows it
                    turns into once the user confirms. */}
                <Textarea
                  ref={pasteRef}
                  id="recipe-paste-ingredients"
                  autoComplete="off"
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder={dict.pasteIngredientsPlaceholder}
                  rows={5}
                  aria-describedby="recipe-paste-ingredients-hint"
                />
                <p id="recipe-paste-ingredients-hint" className="text-xs text-muted-foreground">
                  {dict.pasteIngredientsHint}
                </p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      closePaste();
                      pasteButtonRef.current?.focus();
                    }}
                  >
                    {dict.pasteIngredientsCancel}
                  </Button>
                  <Button type="button" className={wrappingButtonClass} onClick={applyPaste} disabled={!pasteText.trim()}>
                    {dict.pasteIngredientsAdd}
                  </Button>
                </div>
              </div>
            )}
            {/* max-sm:gap-4: each ingredient is two lines on a phone, so a
                wider gap between them than inside one keeps them grouped. */}
            <div className="flex flex-col gap-2 max-sm:gap-4">
              {ingredients.map((row) => (
                <div key={row.uid} className="flex flex-col gap-0.5">
                  {/* Phones: the name gets its own row and quantity, unit and
                      remove share the next, so the name isn't squeezed
                      beside three fixed-width controls. */}
                  <div className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap max-sm:gap-2 pointer-coarse:gap-2">
                    <div className="min-w-0 flex-1 basis-full sm:basis-0">
                      <ComboField
                        id={`ingredient-name-${row.uid}`}
                        name="ingredientName"
                        items={ingredientNames}
                        value={row.name}
                        onValueChange={(value) => updateRow(row.uid, "name", value)}
                        placeholder={dict.ingredientNamePlaceholder}
                        maxLength={120}
                        label={dict.ingredientNamePlaceholder}
                        dict={dict}
                        // Enter moves on to this row's quantity instead of
                        // submitting the recipe half-filled (UX-93).
                        onEnter={() => document.getElementById(`ingredient-quantity-${row.uid}`)?.focus()}
                      />
                    </div>
                    {/* M1: a 6rem quantity beside the unit on a phone,
                        the unit combobox taking the rest of the line. */}
                    <DecimalInput
                      id={`ingredient-quantity-${row.uid}`}
                      name="ingredientQuantity"
                      value={row.quantity}
                      onChange={(e) => updateRow(row.uid, "quantity", e.target.value)}
                      // Enter goes on to the unit: a plain input would
                      // otherwise submit the recipe half-filled (UX-93).
                      onKeyDown={(e) => {
                        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                        e.preventDefault();
                        document.getElementById(`ingredient-unit-${row.uid}`)?.focus();
                      }}
                      enterKeyHint="next"
                      placeholder={dict.ingredientQuantityPlaceholder}
                      aria-label={dict.ingredientQuantityLabel}
                      className="w-16 shrink-0 max-sm:w-24"
                    />
                    {/* UX-127: the shared unit combobox, so "dl" or "förp"
                        is picked rather than typed. */}
                    <div className="w-28 shrink-0 max-sm:w-auto max-sm:min-w-[min(7rem,100%)] max-sm:flex-1">
                      <ComboField
                        id={`ingredient-unit-${row.uid}`}
                        name="ingredientUnit"
                        items={unitOptions}
                        browseOnTap
                        value={row.unit}
                        onValueChange={(value) => updateRow(row.uid, "unit", value)}
                        placeholder={dict.ingredientUnitPlaceholder}
                        ariaLabel={dict.ingredientUnitLabel}
                        label={dict.ingredientUnitLabel}
                        maxLength={20}
                        dict={dict}
                        onEnter={() => nextRowOrAdd(row.uid)}
                        onUse={() => nextRowOrStay(row.uid)}
                      />
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="shrink-0 text-muted-foreground hover:text-destructive"
                      aria-label={dict.removeIngredientAriaLabel}
                      onClick={() => removeRow(row.uid)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                  {row.note && <p className="px-1 text-xs break-words text-muted-foreground">{row.note}</p>}
                </div>
              ))}
            </div>
            {/* Under the last row, where the next ingredient goes, so a long
                recipe never means scrolling back up for it. */}
            <Button type="button" variant="outline" size="xs" className={cn("self-start", wrappingXsButtonClass)} onClick={addRow}>
              <Plus className="size-3" />
              {dict.addIngredient}
            </Button>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label>{dict.componentsLabel}</Label>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className={wrappingXsButtonClass}
                onClick={addComponentRow}
                disabled={!hasAvailableComponentRecipe}
              >
                <Plus className="size-3" />
                {dict.addComponent}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">{dict.componentsHint}</p>
            {components.length === 0 && !hasAvailableComponentRecipe && (
              <p className="text-sm text-muted-foreground">{dict.noAvailableComponentRecipes}</p>
            )}
            <div className="flex flex-col gap-2">
              {components.map((row) => {
                const options = optionsForComponentRow(row);
                return (
                  <div key={row.uid} className="flex flex-wrap items-center gap-1.5 max-sm:gap-2 pointer-coarse:gap-2">
                    <Select
                      value={row.componentRecipeId}
                      onValueChange={(v) => updateComponentRow(row.uid, "componentRecipeId", String(v))}
                    >
                      <SelectTrigger className="min-w-[min(8rem,100%)] flex-1">
                        <SelectValue>
                          {(v: string) => options.find((o) => o.id === v)?.name ?? v}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {options.map((option) => (
                          <SelectItem key={option.id} value={option.id}>
                            {option.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <input type="hidden" name="componentRecipeId" value={row.componentRecipeId} />
                    <DecimalInput
                      name="componentQuantity"
                      value={row.quantity}
                      onChange={(e) => updateComponentRow(row.uid, "quantity", e.target.value)}
                      placeholder={dict.componentQuantityPlaceholder}
                      aria-label={dict.componentQuantityLabel}
                      className="w-20 shrink-0"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="shrink-0 text-muted-foreground hover:text-destructive"
                      aria-label={dict.removeComponentAriaLabel}
                      onClick={() => removeComponentRow(row.uid)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="recipe-instructions">{dict.instructionsLabel}</Label>
            <Textarea
              autoComplete="off"
              id="recipe-instructions"
              name="instructions"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder={dict.instructionsPlaceholder}
              maxLength={4000}
              rows={4}
              aria-describedby="recipe-instructions-hint"
            />
            <p id="recipe-instructions-hint" className="text-xs text-muted-foreground">
              {dict.instructionsHint}
            </p>
          </div>

          {/* GAP-70: where it came from, and the household's own tweaks. */}
          <div className="flex flex-col gap-2">
            <Label htmlFor="recipe-notes">{dict.recipeNotesLabel}</Label>
            <Textarea
              autoComplete="off"
              id="recipe-notes"
              name="notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={dict.recipeNotesPlaceholder}
              maxLength={2000}
              rows={3}
              aria-describedby="recipe-notes-hint"
            />
            <p id="recipe-notes-hint" className="text-xs text-muted-foreground">
              {dict.recipeNotesHint}
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="recipe-source-url">{dict.sourceUrlLabel}</Label>
            <Input
              id="recipe-source-url"
              name="sourceUrl"
              type="url"
              inputMode="url"
              autoComplete="off"
              value={sourceUrl}
              onChange={(e) => setSourceUrl(e.target.value)}
              placeholder={dict.sourceUrlPlaceholder}
              maxLength={2048}
              aria-describedby="recipe-source-url-hint"
            />
            <p id="recipe-source-url-hint" className="text-xs text-muted-foreground">
              {dict.sourceUrlHint}
            </p>
          </div>

          {mode === "edit" && onDelete && (
            <div className="border-t pt-4">
              {/* M2: not the last thing in the form. The tags and nutrition
                  below keep it clear of the sticky Save footer, where a slip
                  near Save would reach it. */}
              <Button
                type="button"
                variant="destructive"
                className="w-full justify-start"
                disabled={pending}
                onClick={() => {
                  setOpen(false);
                  // After the dialog has closed, so it unmounts shut.
                  requestAnimationFrame(onDelete);
                }}
              >
                <Trash2 className="size-4" />
                {dict.deleteAriaLabel}
              </Button>
            </div>
          )}

          {/* GAP-29: toggle chips (same look as the starter pickers) rather
              than checkboxes — the set is small enough to show whole. The
              hidden inputs are what's actually posted; the server re-parses
              them against RECIPE_TAGS, so these buttons are just UI. */}
          <div className="flex flex-col gap-2">
            <Label id="recipe-tags-label">{dict.recipeTagsLabel}</Label>
            <div role="group" aria-labelledby="recipe-tags-label" className="flex flex-wrap gap-2">
              {RECIPE_TAGS.map((tag) => {
                const isSelected = tags.has(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => toggleTag(tag)}
                    className={cn(
                      "rounded-full border px-4 py-1 text-sm transition-colors max-sm:min-h-11 pointer-coarse:min-h-11",
                      isSelected
                        ? "border-primary bg-primary/15 text-foreground"
                        : "border-input text-muted-foreground hover:border-primary/50",
                    )}
                  >
                    {dict.recipeTags[tag]}
                  </button>
                );
              })}
            </div>
            {RECIPE_TAGS.filter((tag) => tags.has(tag)).map((tag) => (
              <input key={tag} type="hidden" name="tags" value={tag} />
            ))}
            <p className="text-xs text-muted-foreground">{dict.recipeTagsHint}</p>
          </div>

          {/* GAP-72: the course chips, beside the tags. Posted as hidden
              `mealTypes` inputs and re-validated against the enum server-side. */}
          <div className="flex flex-col gap-2">
            <Label id="recipe-meal-types-label">{dict.recipeMealTypesLabel}</Label>
            <div role="group" aria-labelledby="recipe-meal-types-label" className="flex flex-wrap gap-2">
              {MEAL_TYPES.map((type) => {
                const isSelected = mealTypes.has(type);
                return (
                  <button
                    key={type}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => toggleMealType(type)}
                    className={cn(
                      "rounded-full border px-4 py-1 text-sm transition-colors max-sm:min-h-11 pointer-coarse:min-h-11",
                      isSelected
                        ? "border-primary bg-primary/15 text-foreground"
                        : "border-input text-muted-foreground hover:border-primary/50",
                    )}
                  >
                    {dict[mealTypeDictKey[type]]}
                  </button>
                );
              })}
            </div>
            {MEAL_TYPES.filter((type) => mealTypes.has(type)).map((type) => (
              <input key={type} type="hidden" name="mealTypes" value={type} />
            ))}
            <p className="text-xs text-muted-foreground">{dict.recipeMealTypesHint}</p>
          </div>

          <div className="flex flex-col gap-2">
            {!showNutrition ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className={cn("self-start", wrappingXsButtonClass)}
                onClick={() => setShowNutrition(true)}
              >
                <Plus className="size-3" />
                {dict.addNutritionInfo}
              </Button>
            ) : (
              <>
                <Label>{dict.nutritionSectionLabel}</Label>
                <div className="grid grid-cols-2 gap-2">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="recipe-calories" className="text-xs font-normal text-muted-foreground">
                      {dict.caloriesPerServingLabel}
                    </Label>
                    <Input
                      id="recipe-calories"
                      name="caloriesPerServing"
                      type="number"
                      inputMode="numeric"
                      min={0}
                      value={caloriesPerServing}
                      onChange={(e) => setCaloriesPerServing(e.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="recipe-protein" className="text-xs font-normal text-muted-foreground">
                      {dict.proteinGramsPerServingLabel}
                    </Label>
                    <DecimalInput
                      id="recipe-protein"
                      name="proteinGramsPerServing"
                      value={proteinGramsPerServing}
                      onChange={(e) => setProteinGramsPerServing(e.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="recipe-carbs" className="text-xs font-normal text-muted-foreground">
                      {dict.carbsGramsPerServingLabel}
                    </Label>
                    <DecimalInput
                      id="recipe-carbs"
                      name="carbsGramsPerServing"
                      value={carbsGramsPerServing}
                      onChange={(e) => setCarbsGramsPerServing(e.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="recipe-fat" className="text-xs font-normal text-muted-foreground">
                      {dict.fatGramsPerServingLabel}
                    </Label>
                    <DecimalInput
                      id="recipe-fat"
                      name="fatGramsPerServing"
                      value={fatGramsPerServing}
                      onChange={(e) => setFatGramsPerServing(e.target.value)}
                    />
                  </div>
                </div>
              </>
            )}
          </div>

          </div>

          <DialogFormError state={error.state} />
          <DialogFooter>
            {step === "review" && (
              <Button type="button" variant="outline" onClick={goBack} disabled={pending}>
                {dict.ingredientReview.back}
              </Button>
            )}
            {/* Nothing to save until the review has loaded: without its
                decisions the save would treat every row as undecided. */}
            <Button type="submit" disabled={pending || (step === "review" && !review)}>
              {pending
                ? checking
                  ? dict.ingredientReview.checking
                  : mode === "create"
                    ? dict.creating
                    : dict.saving
                : step === "recipe" && review?.rows.some((row) => row.needsReview)
                  ? dict.ingredientReview.next
                  : mode === "create"
                    ? dict.create
                    : dict.save}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
