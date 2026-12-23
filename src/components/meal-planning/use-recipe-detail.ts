import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { DialogHandle } from "@/components/ui/dialog";
import { openLazyDialog, useLazyDialogErrorMessage } from "@/components/ui/lazy-dialog";
import { getRecipeDetailAction } from "@/app/dashboard/meal-planning/recipe-actions";
import type { RecipeDetail } from "@/components/meal-planning/types";

// PERF-42: the page's recipe rows carry no instructions, notes or imported
// ingredient lines, so a view that shows them reads the recipe when it opens.
// Nothing is cached between opens: a save (here or by another member) must
// never be followed by a form seeded with the text from before it.

/** One recipe with its text, or `null` after a toast saying it failed. A
 * request that `isCurrent` no longer vouches for fails silently: the user has
 * already moved on from what asked for it. */
async function fetchRecipeDetail(
  recipeId: string,
  fallbackMessage: string | null,
  isCurrent: () => boolean,
): Promise<RecipeDetail | null> {
  let message = fallbackMessage;
  try {
    const result = await getRecipeDetailAction(recipeId);
    if (result.recipe) return result.recipe;
    message = result.error ?? message;
  } catch {
    // Offline or a dropped connection rejects the call itself (M8).
  }
  if (isCurrent() && message) toast.error(message);
  return null;
}

type RecipeText =
  | { status: "idle" | "failed" }
  // `reading` lets Cook wait for the read already on its way.
  | { status: "loading"; reading: Promise<RecipeDetail | null> }
  | { status: "ready"; recipe: RecipeDetail };

/** The text a recipe's sheet shows inline. `load` on every open (and to
 * retry), which first drops the previous read, or `reset` when the recipe has
 * no text to read; `cancel` on close, which leaves the text in place while
 * the sheet animates out. */
export function useRecipeText(recipeId: string) {
  const [text, setText] = useState<RecipeText>({ status: "idle" });
  const request = useRef(0);
  const errorMessage = useLazyDialogErrorMessage();

  const load = useCallback((): Promise<RecipeDetail | null> => {
    const id = ++request.current;
    const isCurrent = () => id === request.current;
    const reading = fetchRecipeDetail(recipeId, errorMessage, isCurrent).then((recipe) => {
      if (!isCurrent()) return null;
      setText(recipe ? { status: "ready", recipe } : { status: "failed" });
      return recipe;
    });
    setText({ status: "loading", reading });
    return reading;
  }, [recipeId, errorMessage]);
  const cancel = useCallback(() => {
    request.current++;
  }, []);
  useEffect(() => cancel, [cancel]);
  // Without it, a recipe whose text was just deleted would show the old read.
  const reset = useCallback(() => {
    cancel();
    setText({ status: "idle" });
  }, [cancel]);

  return { text, load, reset, cancel };
}

/**
 * Opens a dialog that needs the recipe's text (cook mode, the edit form):
 * reads the recipe first and only then opens it, with that recipe in
 * `opened`. Until the read is back `pending` holds the dialog's handle, for
 * the button that asked; if it fails nothing opens, so the edit form can
 * never be saved over text it hasn't got. The host renders the dialog from
 * `opened.recipe`, never from the page's row.
 */
export function useOpenWithRecipe(recipeId: string) {
  const [opened, setOpened] = useState<{ handle: DialogHandle; recipe: RecipeDetail } | null>(null);
  const [pending, setPending] = useState<DialogHandle | null>(null);
  const request = useRef(0);
  const errorMessage = useLazyDialogErrorMessage();

  // The edit form seeds its fields as it opens, from its latest render, so
  // the recipe is committed first and the dialog opened after (the Discover
  // form in recipe-manager.tsx does the same). A new object every time, so
  // reopening the same dialog runs this again.
  useEffect(() => {
    if (opened) openLazyDialog(opened.handle);
  }, [opened]);

  /** Drops an open still waiting for its recipe (the sheet it was asked from
   * closed, or another action won). */
  const cancel = useCallback(() => {
    request.current++;
    setPending(null);
  }, []);
  // Unmounted (the row was deleted or the page left): nothing may open or toast.
  useEffect(() => cancel, [cancel]);

  const openAfter = useCallback(
    async (
      handle: DialogHandle,
      read: (isCurrent: () => boolean) => Promise<RecipeDetail | null>,
      onReady?: () => void,
    ) => {
      const id = ++request.current;
      const isCurrent = () => id === request.current;
      setPending(handle);
      const recipe = await read(isCurrent);
      if (!isCurrent()) return;
      setPending(null);
      if (!recipe) return;
      onReady?.();
      setOpened({ handle, recipe });
    },
    [],
  );

  /** `onReady` runs as the dialog opens, to close the sheet that asked. */
  const openWithRecipe = useCallback(
    (handle: DialogHandle, onReady?: () => void) =>
      openAfter(handle, (isCurrent) => fetchRecipeDetail(recipeId, errorMessage, isCurrent), onReady),
    [openAfter, recipeId, errorMessage],
  );

  // For Cook only, which shows the text and saves nothing: these two use the
  // open sheet's read. The edit form always goes through `openWithRecipe`,
  // for the text as it is now.

  /** Waits for a read already on its way. Next sends actions one at a time,
   * so a second read would double the wait. */
  const openWhenRead = useCallback(
    (handle: DialogHandle, reading: Promise<RecipeDetail | null>, onReady?: () => void) =>
      openAfter(handle, () => reading, onReady),
    [openAfter],
  );
  /** Already read: opens at once. */
  const openLoaded = useCallback(
    (handle: DialogHandle, recipe: RecipeDetail) => {
      cancel();
      setOpened({ handle, recipe });
    },
    [cancel],
  );

  return { opened, pending, openWithRecipe, openWhenRead, openLoaded, cancel };
}
