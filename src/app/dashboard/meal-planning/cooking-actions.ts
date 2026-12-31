"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import { getDictionary, getLocale } from "@/lib/i18n/get-dictionary";
import { datedName } from "@/lib/i18n/format";
import { fail, toFriendlyError, v, zodFail } from "@/lib/actions/errors";
import type { ActionState } from "@/lib/actions/auth";
import { MEAL_TYPES, NEW_SHOPPING_LIST_SENTINEL } from "@/app/dashboard/meal-planning/meal-types";
import { getWeekStart, isDateKey, parseDateKey, toDateKey } from "@/app/dashboard/meal-planning/date-utils";
import {
  parseMissingIngredientsRange,
  type MissingIngredientsRange,
} from "@/app/dashboard/meal-planning/missing-ingredients";
import {
  loadMissingIngredients,
  type MissingIngredientsScope,
} from "@/app/dashboard/meal-planning/missing-for-range";
import type { MissingIngredientData } from "@/components/meal-planning/types";
import {
  MAX_INGREDIENT_QUANTITY,
  applyCookFixes,
  cookFixesUndoSchema,
  creditCookedIngredients,
  deductCookedIngredients,
  isEmptyFixesUndo,
  parseCookFixes,
  revertCookFixes,
  type CookFixesUndo,
  parseCookedRows,
  previewCookForRecipe,
  type CookPreview,
} from "@/app/dashboard/meal-planning/cook-inventory";
import { revalidateAutoAdded, type AutoAddedItem } from "@/lib/shopping/default-list";
import { createInventoryLinker } from "@/lib/shopping/inventory-link";
import {
  leftoverServingsSchema,
  leftoversChangeSchema,
  type LeftoversChange,
} from "@/app/dashboard/meal-planning/leftovers";
import { defaultBatchExpiry } from "@/app/dashboard/meal-planning/prepared-batch-calc";
import { findSessionMemberId } from "@/app/dashboard/meal-planning/prep-assign";
import { clearCookSoon } from "@/app/dashboard/meal-planning/cook-soon";
import { itemLineEstimate } from "@/lib/shopping/unit-price";
import { invalidateHome } from "@/lib/household-cache";
import { todayKey } from "@/lib/mcp/context";
import { INTERACTIVE_TX_OPTIONS } from "@/lib/db-transaction";
import { canonicalUnit, convertForItem } from "@/lib/units";
import { normalizeDecimal } from "@/lib/decimal-input";

const MEAL_PLANNING_PATH = "/dashboard/meal-planning";

const MAX_MISSING_INGREDIENT_NAME_LENGTH = 120;
const MAX_MISSING_INGREDIENT_UNIT_LENGTH = 20;
// GAP-62: ShoppingListItem.note's cap (SHOPPING_ITEM_NOTE_MAX_LENGTH in
// shopping-list/item-actions.ts, a "use server" file that can't export it). A
// longer ingredient note is cut rather than the row dropped.
const MAX_MISSING_INGREDIENT_NOTE_LENGTH = 200;
// The row cap follows the shopping-list side's 300 rather than a recipe's
// own 100: this submits a whole range's shortfall (up to
// MAX_MISSING_INGREDIENTS_RANGE_DAYS of meals), not one recipe's ingredients.
const MAX_MISSING_INGREDIENT_ROWS = 300;

// One reviewed row of "Add missing". Name, unit and note come from the
// recipes; the quantity is the user's (editable in the review dialog), so
// it's checked on its own and read like every other quantity field (a
// decimal comma included, UX-30).
const missingIngredientRowSchema = z.object({
  name: z.string().trim().min(1).max(MAX_MISSING_INGREDIENT_NAME_LENGTH),
  unit: z
    .string()
    .trim()
    .max(MAX_MISSING_INGREDIENT_UNIT_LENGTH)
    .transform((unit) => unit || "pcs"),
  note: z.string().transform((note) => note.trim().slice(0, MAX_MISSING_INGREDIENT_NOTE_LENGTH).trim() || null),
});
const missingIngredientQuantitySchema = z.preprocess(
  normalizeDecimal,
  z.coerce.number().finite().positive().max(MAX_INGREDIENT_QUANTITY),
);

// Sums and conversions drift (0.1 + 0.2); three decimals is finer than any
// unit a list row is read in.
const roundQuantity = (quantity: number) => Math.round(quantity * 1000) / 1000;

// --- Meal-plan → shopping-list bridge ---------------------------------------
//
// Diffs the planned recipe ingredients in a date range against current
// inventory and lets the user push the shortfall onto a shopping list.
// Defaults to the whole visible week (not a single day) — the competitor
// pattern (Mealime/Paprika/Plan to Eat/Whisk all diff a full week at once) —
// but since GAP-32 it takes any `[from, to)` range of up to
// MAX_MISSING_INGREDIENTS_RANGE_DAYS days, e.g. "this week and next" before a
// big trip. Freeform meal entries have no `recipeId` and therefore no
// ingredients, so they're naturally excluded by the `recipeId: { not: null }`
// filter below.
//
// This is a read-only preview — no rows are written — so the user can review
// suggested quantities before anything is committed via
// addMissingIngredientsToShoppingListAction below.
//
// Kitchen loop: the input can instead be one recipe at a portion count, the
// recipe sheet's "Add missing to list" for a household that cooks without
// planning. Same diff, same review dialog and same add action; only which
// meals are read differs (see loadMissingIngredients' scope).
export async function previewMissingIngredientsAction(
  input: MissingIngredientsInput,
): Promise<{ items: MissingIngredientPreview[] } | { error: string }> {
  const { household } = await requireHousehold();

  let scope: MissingIngredientsScope;
  if (typeof input === "object" && input !== null && "recipeId" in input) {
    const recipe = await loadRecipeAtPortions(household.id, input);
    if ("error" in recipe) return recipe;
    scope = recipe;
  } else {
    // Zod-validated and capped server-side (see missing-ingredients.ts) —
    // the dialog checks the same thing, but a Server Action is callable
    // directly.
    const parsed = parseMissingIngredientsRange(input);
    if (!parsed) {
      return await fail("invalidDateRange");
    }
    scope = parsed;
  }

  const result = await loadMissingIngredients(household.id, scope);
  if ("error" in result) return result;

  // What each linked row already has pending on every ACTIVE list, so the
  // review dialog can show "On the list: 1 l → 2 l" for whichever list is
  // picked without a round trip per pick. One query, household-scoped
  // through the list. Only linked rows: an unlinked recipe line's name can
  // still match an unlinked list row when it's added, it just gets no hint.
  const itemIds = [
    ...new Set(result.items.map((item) => inventoryIdOf(item.key)).filter((id): id is string => id !== null)),
  ];
  if (itemIds.length === 0) return result;
  const pending = await prisma.shoppingListItem.findMany({
    where: {
      purchased: false,
      inventoryItemId: { in: itemIds },
      shoppingList: { householdId: household.id, status: "ACTIVE" },
    },
    select: { shoppingListId: true, inventoryItemId: true, quantity: true, unit: true },
    orderBy: { createdAt: "asc" },
  });
  return {
    items: result.items.map((item) => {
      const id = inventoryIdOf(item.key);
      const onLists: PendingOnList[] = [];
      for (const row of pending) {
        // The oldest pending row per list is the one adding raises.
        if (row.inventoryItemId !== id || onLists.some((entry) => entry.listId === row.shoppingListId)) continue;
        onLists.push({ listId: row.shoppingListId, quantity: row.quantity, unit: row.unit });
      }
      return onLists.length > 0 ? { ...item, onLists } : item;
    }),
  };
}

/** What the review dialog previews: a date range, or one recipe (kitchen loop). */
export type MissingIngredientsInput = MissingIngredientsRange | RecipeAtPortions;
/** One recipe cooked at a portion count, not (yet) on the plan. */
export type RecipeAtPortions = { recipeId: string; portions: number };

// The recipe sheet's portions field. Same bounds as a planned meal's
// portions (planner-actions.ts).
const recipeAtPortionsSchema = z.object({
  recipeId: z.string().min(1).max(100),
  portions: z.coerce.number().int().min(1, v("portionsMin")).max(1_000),
});

// Validates an untrusted recipe + portions and looks the recipe up in the
// caller's household, for its own servings (what the portions scale against).
async function loadRecipeAtPortions(
  householdId: string,
  input: unknown,
): Promise<{ recipeId: string; portions: number; servings: number } | { error: string }> {
  const parsed = recipeAtPortionsSchema.safeParse(input);
  if (!parsed.success) return await zodFail(parsed.error);
  const recipe = await prisma.recipe.findFirst({
    where: { id: parsed.data.recipeId, householdId },
    select: { id: true, servings: true },
  });
  if (!recipe) return await fail("recipeNotFound");
  return { recipeId: recipe.id, portions: parsed.data.portions, servings: recipe.servings };
}

// computeMissingIngredients keys a row `<inventoryItemId>::<unit>`, or
// `name:<name>::<unit>` when the ingredient isn't linked.
function inventoryIdOf(key: string): string | null {
  return key.startsWith("name:") ? null : (key.split("::")[0] ?? null);
}

// UX-91: what a successful add returns, for the toast's count and "Open list".
// toppedUpCount: pending rows raised instead of duplicated.
export type AddMissingState = ActionState & { listId?: string; addedCount?: number; toppedUpCount?: number };

/** A row an ACTIVE list already has pending for a preview row's item. */
type PendingOnList = { listId: string; quantity: number; unit: string };
/** A preview row, plus what each list already has pending for it. */
export type MissingIngredientPreview = MissingIngredientData & { onLists?: PendingOnList[] };

// Takes no date range of its own (GAP-32): it commits exactly the rows the
// user reviewed and left checked in the preview above, so whatever range the
// preview used is, by construction, the range that gets applied — there's
// no second meal-plan read here that could drift from it.
const addMissingIngredientsSchema = z.object({
  targetListId: z.string().min(1, v("chooseShoppingList")),
  newListName: z.string().trim().max(120).optional(),
});

export async function addMissingIngredientsToShoppingListAction(
  _prevState: AddMissingState,
  formData: FormData,
): Promise<AddMissingState> {
  const { household } = await requireHousehold();

  const parsed = addMissingIngredientsSchema.safeParse({
    targetListId: formData.get("targetListId"),
    newListName: formData.get("newListName") || undefined,
  });
  if (!parsed.success) {
    return await zodFail(parsed.error);
  }

  const names = formData.getAll("itemName").map((v) => String(v));
  if (names.length > MAX_MISSING_INGREDIENT_ROWS) {
    return await fail("selectAtMostIngredients", { max: MAX_MISSING_INGREDIENT_ROWS });
  }
  const quantities = formData.getAll("itemQuantity");
  const units = formData.getAll("itemUnit").map((v) => String(v));
  const notes = formData.getAll("itemNote").map((v) => String(v));

  // Name, unit and note come from the recipes, so a row whose name or unit
  // is out of bounds is dropped rather than failing the batch, as before.
  // The quantity is the user's own (the review dialog makes it editable),
  // so a bad one fails with the row named instead of the row quietly not
  // landing. Home's one-tap button posts the plan's own amounts, which
  // nobody can edit there (`quantitiesSuggested`): an error naming a row
  // would be one nobody could fix, so a too-large amount is capped and an
  // unusable one dropped, as names and units are.
  const suggested = formData.get("quantitiesSuggested") === "1";
  const rows: { name: string; quantity: number; unit: string; note: string | null }[] = [];
  for (const [i, rawName] of names.entries()) {
    const row = missingIngredientRowSchema.safeParse({ name: rawName, unit: units[i] ?? "", note: notes[i] ?? "" });
    if (!row.success) continue;
    const quantity = missingIngredientQuantitySchema.safeParse(quantities[i] ?? "");
    if (!quantity.success) {
      if (!suggested) return await fail("missingIngredientQuantityInvalid", { name: row.data.name });
      const raw = Number(normalizeDecimal(quantities[i] ?? ""));
      if (Number.isFinite(raw) && raw > MAX_INGREDIENT_QUANTITY) {
        rows.push({ ...row.data, quantity: MAX_INGREDIENT_QUANTITY });
      }
      continue;
    }
    rows.push({ ...row.data, quantity: quantity.data });
  }

  if (rows.length === 0) {
    return await fail("selectAtLeastOneIngredient");
  }

  let listId: string;
  let addedCount: number;
  let toppedUpCount = 0;
  try {
    if (parsed.data.targetListId === NEW_SHOPPING_LIST_SENTINEL) {
      const dict = await getDictionary();
      const list = await prisma.shoppingList.create({
        data: {
          householdId: household.id,
          name:
            parsed.data.newListName ||
            datedName(dict.shoppingList.defaultNamePrefix, await getLocale()),
        },
      });
      listId = list.id;
    } else {
      const list = await prisma.shoppingList.findFirst({
        where: { id: parsed.data.targetListId, householdId: household.id, status: "ACTIVE" },
      });
      if (!list) return await fail("shoppingListNotFound");
      listId = list.id;
    }

    // An item (or unlinked name) already pending (unpurchased) on the
    // target list isn't added a second time. Its row is raised to the
    // amount this row asks for when that's more, converted into the row's
    // unit, and left alone when it already covers it or the units don't
    // convert. Raised, not summed: the preview diffs the plan against the
    // pantry, not the list, so a second "Add missing" for the same week
    // (after planning one more meal) asks again for everything the first
    // one already put there, and summing would double it. The review
    // dialog shows the row's "1 l → 2 l" and its quantity is editable, so
    // wanting more than the plan needs is one edit. Smart add, an explicit
    // "add 2 l more", sums instead (smart-add-actions.ts).
    const pendingRows = await prisma.shoppingListItem.findMany({
      where: { shoppingListId: listId, purchased: false },
      select: { id: true, inventoryItemId: true, name: true, quantity: true, unit: true, estimatedPrice: true },
      orderBy: { createdAt: "asc" },
    });
    const pendingByItemId = new Map<string, (typeof pendingRows)[number]>();
    const pendingByName = new Map<string, (typeof pendingRows)[number]>();
    for (const row of pendingRows) {
      if (row.inventoryItemId) {
        if (!pendingByItemId.has(row.inventoryItemId)) pendingByItemId.set(row.inventoryItemId, row);
      } else {
        const key = row.name.trim().toLowerCase();
        if (!pendingByName.has(key)) pendingByName.set(key, row);
      }
    }

    // MATCH-1: link each row the same way a pasted list or template does
    // (exact name, the household's learned alias for it (MATCH-5), else one
    // clear fuzzy match) over one inventory fetch, and
    // leave the rest unlinked for "Resolve mappings" on the list. This used
    // to find-or-create an inventory item for every unmatched name, which
    // filled the pantry with zero-stock phantoms.
    const [inventoryItems, aliases] = await Promise.all([
      prisma.inventoryItem.findMany({
        where: { householdId: household.id },
        select: {
          id: true,
          name: true,
          unit: true,
          lastKnownPrice: true,
          unitConversions: { select: { fromUnit: true, factor: true } },
        },
      }),
      prisma.itemAlias.findMany({
        where: { householdId: household.id },
        select: { normalizedName: true, inventoryItemId: true },
      }),
    ]);
    const linkInventoryItem = createInventoryLinker(inventoryItems, aliases);

    const itemsToCreate: {
      shoppingListId: string;
      inventoryItemId: string | null;
      name: string;
      quantity: number;
      unit: string;
      note: string | null;
      estimatedPrice?: number;
      addedAutomatically: true;
    }[] = [];
    // Pending rows to raise, by id, with the amount they end up at.
    const raises = new Map<string, { quantity: number; estimatedPrice: number | null; from: number }>();
    // Items and names this batch has already added or raised: a second
    // row for one of them (only ever in a unit the preview couldn't merge)
    // is skipped, as before.
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    for (const row of rows) {
      const inventoryItem = linkInventoryItem(row.name);
      const nameKey = row.name.toLowerCase();
      if (inventoryItem ? seenIds.has(inventoryItem.id) : seenNames.has(nameKey)) continue;
      if (inventoryItem) seenIds.add(inventoryItem.id);
      else seenNames.add(nameKey);

      const pending = inventoryItem ? pendingByItemId.get(inventoryItem.id) : pendingByName.get(nameKey);
      if (pending) {
        // Saved per-item conversions are relative to the item's own unit,
        // so they only apply when the pending row is counted in it.
        const conversions =
          inventoryItem && canonicalUnit(pending.unit) === canonicalUnit(inventoryItem.unit)
            ? inventoryItem.unitConversions
            : [];
        const wanted = convertForItem(row.quantity, row.unit, { unit: pending.unit }, conversions);
        if (wanted !== null && roundQuantity(wanted) > pending.quantity) {
          raises.set(pending.id, {
            quantity: roundQuantity(wanted),
            estimatedPrice: pending.estimatedPrice,
            from: pending.quantity,
          });
        }
        continue;
      }

      itemsToCreate.push({
        shoppingListId: listId,
        inventoryItemId: inventoryItem?.id ?? null,
        name: row.name,
        quantity: row.quantity,
        unit: row.unit,
        note: row.note,
        // AUTO-4: same last-known-price default as the other add paths.
        estimatedPrice: inventoryItem
          ? itemLineEstimate(inventoryItem.lastKnownPrice, row.quantity, row.unit, inventoryItem, inventoryItem.unitConversions)
          : undefined,
        addedAutomatically: true,
      });
    }
    if (itemsToCreate.length > 0 || raises.size > 0) {
      await prisma.$transaction(async (tx) => {
        if (itemsToCreate.length > 0) await tx.shoppingListItem.createMany({ data: itemsToCreate });
        for (const [id, raise] of raises) {
          // Scoped to the (household-checked) list and still pending, so a
          // row ticked off since the read isn't bumped after the fact, and
          // only while it's still below the target, so a member who raised
          // it further in between keeps their amount. An estimate already
          // on the row scales with the amount.
          const { count } = await tx.shoppingListItem.updateMany({
            where: { id, shoppingListId: listId, purchased: false, quantity: { lt: raise.quantity } },
            data: {
              quantity: raise.quantity,
              ...(raise.estimatedPrice !== null && raise.from > 0
                ? { estimatedPrice: { multiply: raise.quantity / raise.from } }
                : {}),
            },
          });
          toppedUpCount += count;
        }
      }, INTERACTIVE_TX_OPTIONS);
    }
    addedCount = itemsToCreate.length;
  } catch (error) {
    return toFriendlyError(error);
  }

  invalidateHome(household.id);
  revalidatePath(MEAL_PLANNING_PATH);
  revalidatePath("/dashboard/shopping-list");
  revalidatePath(`/dashboard/shopping-list/${listId}`);
  revalidatePath("/dashboard");

  // UX-91: the toast says how many rows landed and how many pending rows
  // were raised (not how many were checked: some may have been covered
  // already) and links to the list.
  return { listId, addedCount, toppedUpCount };
}

// --- Mark meal as cooked → inventory decrement ------------------------------
//
// Unlike the shopping-list bridge above (which only ever proposes additions),
// this actually mutates inventory quantities, so it's scoped to a single
// MealPlanEntry rather than a whole week, and is confirm-then-commit rather
// than automatic — see "Mark meal as cooked → inventory decrement" in
// REQUIREMENTS.md for why (competitor research, and the lack of a unit-
// conversion layer here making a silent auto-decrement risky).

async function loadCookableEntry(entryId: string, householdId: string) {
  return prisma.mealPlanEntry.findFirst({
    where: { id: entryId, mealPlan: { householdId } },
    select: {
      id: true,
      date: true,
      recipeId: true,
      portions: true,
      consumedAt: true,
      preparedBatchId: true,
      recipe: { select: { servings: true } },
    },
  });
}

// Read-only preview — no rows are written until markMealEntryCookedAction
// below is called. Reuses the exact same expansion/scaling/loose-match logic
// as previewMissingIngredientsAction, but (unlike that action) lists an
// ingredient that doesn't resolve to an existing InventoryItem apart, as
// "Not counted", for the dialog to fix in place (see previewCookForRecipe).
export async function previewCookedIngredientsAction(
  entryId: string,
): Promise<CookPreview | { error: string }> {
  const { household } = await requireHousehold();

  const entry = await loadCookableEntry(entryId, household.id);
  if (!entry) return await fail("mealNotFound");
  if (!entry.recipeId) return await fail("noRecipeLinked");

  return await previewCookForRecipe(household.id, entry.recipeId, entry.portions, entry.recipe?.servings);
}

// Kitchen loop: the same preview for "I cooked this" on the recipe sheet,
// before any meal exists. markRecipeCookedTodayAction below creates the
// meal only when the household confirms.
export async function previewCookedRecipeAction(
  input: RecipeAtPortions,
): Promise<CookPreview | { error: string }> {
  const { household } = await requireHousehold();

  const recipe = await loadRecipeAtPortions(household.id, input);
  if ("error" in recipe) return recipe;

  return await previewCookForRecipe(household.id, recipe.recipeId, recipe.portions, recipe.servings);
}

// What a cook's Undo needs back from it: the amounts that actually came off
// each item (`taken`: deductCookedIngredients stops at 0, so it can be less
// than what was posted) and the in-place fixes it saved, with their earlier
// values (`fixes`, CookFixesUndo).
export type CookedUndo = { taken: { itemId: string; quantity: number }[]; fixes?: CookFixesUndo };

// GAP-114: which day a planned meal was cooked, its planned day or today.
// Never a date: the day itself is read from the entry. Left out means today.
const cookDaySchema = z.enum(["planned", "today"]).nullable();

// Thrown inside markMealEntryCookedAction's transaction to roll it back
// when another cook has already claimed the entry.
class AlreadyCookedError extends Error {}

export async function markMealEntryCookedAction(
  _prevState: ActionState,
  formData: FormData,
): Promise<
  ActionState & {
    autoAdded?: AutoAddedItem[];
    leftovers?: LeftoversChange;
    undo?: CookedUndo;
    /** UX-237: this call cooked nothing, an earlier one had (a retry after
     * its answer was lost). It knows nothing of what that one took, so the
     * app offers no Undo: it would un-cook the meal and credit nothing. */
    alreadyCooked?: true;
  }
> {
  const { household, userId } = await requireHousehold();

  const entryId = String(formData.get("entryId") ?? "");
  const entry = await loadCookableEntry(entryId, household.id);
  if (!entry) return await fail("mealNotFound");
  // Idempotent no-op — a stale button re-click or a double-submit shouldn't
  // decrement inventory twice, mirroring RecurringTemplateAck's
  // repeat-click idempotency elsewhere in this app. This early return only
  // saves the work for the common, sequential case: two cooks in flight at
  // once both get past it, so the transaction below claims the entry
  // before it deducts anything.
  if (entry.consumedAt) {
    // The page that asked may still show it as uncooked.
    revalidatePath(MEAL_PLANNING_PATH);
    return { alreadyCooked: true };
  }

  // GAP-49: a meal eaten from a prepared batch was cooked at prep time —
  // its ingredients came out then, and its portions out of the batch when
  // it was planned. Marking it eaten only records that, whatever rows or
  // leftovers a stale dialog still posts.
  const fromBatch = !!entry.preparedBatchId;

  // GAP-8: optional "servings left over". Validated up front, before
  // anything is written — a bad value rejects the whole cook rather than
  // decrementing ingredients and silently dropping the leftovers.
  const parsedLeftovers = leftoverServingsSchema.safeParse(formData.get("leftoverServings"));
  if (!fromBatch && !parsedLeftovers.success) {
    const dict = await getDictionary();
    return { error: dict.mealPlanning.leftoverServingsInvalid };
  }
  const leftoverServings = !fromBatch && parsedLeftovers.success ? parsedLeftovers.data : 0;

  // GAP-114: a meal logged after its day dates its leftovers by the day it
  // was planned for, when the cook says that's when it was made. Only a day
  // before the user's own today counts: today's meal keeps the time of the
  // tap, and nobody has cooked a future one on its day yet.
  const parsedCookDay = cookDaySchema.safeParse(formData.get("cookDay"));
  if (!parsedCookDay.success) return await fail("invalidValue");
  const earlierCookDay =
    parsedCookDay.data === "planned" && leftoverServings > 0 && toDateKey(entry.date) < (await todayKey())
      ? entry.date
      : null;

  const rows = fromBatch ? [] : parseCookedRows(formData);
  // The dialog's in-place fixes ("Same as…", "Don't track", "Remember"),
  // saved with the cook so the next one needs none of them.
  const fixes = fromBatch ? null : parseCookFixes(formData);

  // Returned so MarkCookedDialog's existing Undo can take these rows back
  // off "Next shop" along with crediting inventory — one Undo for the whole
  // cook, rather than a second toast competing with it.
  const autoAdded: AutoAddedItem[] = [];
  // Set inside the transaction when leftovers were recorded — returned so
  // the same toast Undo can reverse them (see LeftoversChange).
  let leftovers: LeftoversChange | undefined;
  const taken: CookedUndo["taken"] = [];
  let fixesUndo: CookFixesUndo | null = null;
  try {
    await prisma.$transaction(async (tx) => {
      // The claim: only the cook that flips consumedAt from null deducts.
      // A second cook in flight at the same time (a double tap, or an
      // assistant retrying cook_meal after a lost response) waits on this
      // row's lock, then matches nothing once the first commits, and rolls
      // back without touching the pantry. First in the transaction, so the
      // loser has written nothing yet.
      // One timestamp for the claim and any leftovers batch below: the
      // MCP record_prep retry guard (recentPrep) recognises a cook's
      // leftovers by exactly this match, so a real prep made seconds after
      // a cook isn't mistaken for them. (Leftovers dated to an earlier day
      // are too old for that guard to look at.) Always the moment of the
      // tap: cook_recipe's own retry guard (recentCook) reads consumedAt.
      const cookedAt = new Date();
      const claimed = await tx.mealPlanEntry.updateMany({
        where: { id: entry.id, consumedAt: null },
        data: { consumedAt: cookedAt },
      });
      if (claimed.count === 0) throw new AlreadyCookedError();

      if (fixes) fixesUndo = await applyCookFixes(tx, household.id, fixes);
      autoAdded.push(...(await deductCookedIngredients(tx, household.id, userId, rows, taken)));

      // GAP-8: leftovers, in the same transaction as the cook so the two
      // can never disagree (a cook that rolls back never leaves a stray
      // batch behind). Only when the household typed a number — never
      // inferred from servings vs portions, per the Guardrails. Since
      // GAP-49 they're a PreparedBatch of the recipe, the same thing a prep
      // session records, so they can be planned portion by portion and show
      // on the planner's batch list, instead of a "Leftovers: …" inventory
      // row nothing could plan from.
      if (leftoverServings > 0 && entry.recipeId) {
        const batchCookedAt = earlierCookDay ?? cookedAt;
        const batch = await tx.preparedBatch.create({
          data: {
            householdId: household.id,
            recipeId: entry.recipeId,
            cookedByMemberId: await findSessionMemberId(tx, household.id, userId),
            totalPortions: leftoverServings,
            remainingPortions: leftoverServings,
            cookedAt: batchCookedAt,
            expiryDate: defaultBatchExpiry(batchCookedAt),
          },
          select: { id: true },
        });
        leftovers = { batchId: batch.id };
      }

      // GAP-51: cooked, so it's off the Cook soon shelf.
      await clearCookSoon(tx, household.id, entry.recipeId);
    });
  } catch (error) {
    // Lost the claim: another cook got there first, so this one is the
    // same no-op an already-cooked entry gets above, and its page is just
    // as likely to still show the meal as uncooked.
    if (error instanceof AlreadyCookedError) {
      revalidatePath(MEAL_PLANNING_PATH);
      return { alreadyCooked: true };
    }
    return toFriendlyError(error);
  }

  invalidateHome(household.id);
  revalidatePath(MEAL_PLANNING_PATH);
  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
  revalidateAutoAdded(autoAdded);
  // Re-typed: TypeScript can't see the transaction callback assign it.
  const savedFixes = fixesUndo as CookFixesUndo | null;
  return {
    ...(autoAdded.length > 0 ? { autoAdded } : {}),
    ...(leftovers ? { leftovers } : {}),
    ...(taken.length > 0 || (savedFixes && !isEmptyFixesUndo(savedFixes))
      ? { undo: { taken, ...(savedFixes && !isEmptyFixesUndo(savedFixes) ? { fixes: savedFixes } : {}) } }
      : {}),
  };
}

// --- Undo mark-as-cooked (short-lived toast action) --------------------------
//
// Reverses the exact decrement markMealEntryCookedAction just applied.
// Deliberately not a permanent unmark control — REQUIREMENTS.md's "No undo"
// rationale for this feature still holds (a meal plan can diverge from what
// was actually cooked, and a stale undo could drift inventory the other
// way). This only covers the fat-finger case: MarkCookedDialog surfaces it
// as an "Undo" action on the confirmation toast for a few seconds, then it's
// gone and the entry is final again, same as before.
//
// `rows` are the amounts the cook actually took off (its `undo.taken`), and
// `fixesUndo` the in-place fixes it saved with their earlier values: Undo
// puts every one of them back too (revertCookFixes), so a mistaken "Don't
// track", "Same as…" or remembered amount doesn't outlive the cook it came
// with.
export async function undoMarkMealEntryCookedAction(
  entryId: string,
  rows: { itemId: string; quantity: number }[],
  leftoversChange?: LeftoversChange,
  fixesUndo?: CookFixesUndo,
): Promise<ActionState> {
  const { household, userId } = await requireHousehold();
  // Malformed, it's skipped like a malformed leftovers payload below.
  const parsedFixes = fixesUndo === undefined ? null : cookFixesUndoSchema.safeParse(fixesUndo);
  const fixesToRevert = parsedFixes?.success ? parsedFixes.data : null;

  // A malformed payload just skips the leftovers part of the undo rather
  // than failing the whole thing — crediting the ingredients back is still
  // the more important half of the fat-finger fix.
  const parsedLeftovers = leftoversChange === undefined ? null : leftoversChangeSchema.safeParse(leftoversChange);
  const leftovers = parsedLeftovers?.success ? parsedLeftovers.data : null;

  const entry = await prisma.mealPlanEntry.findFirst({
    where: { id: entryId, mealPlan: { householdId: household.id } },
    select: { id: true, consumedAt: true, preparedBatchId: true },
  });
  if (!entry) return await fail("mealNotFound");
  // Idempotent no-op — a stale/double-clicked undo shouldn't credit
  // inventory back twice, mirroring markMealEntryCookedAction's own guard.
  if (!entry.consumedAt) return {};
  // GAP-49: marking a meal from a batch eaten changed nothing but
  // consumedAt, so that's all its undo puts back.
  const fromBatch = !!entry.preparedBatchId;

  try {
    await prisma.$transaction(async (tx) => {
      if (!fromBatch) await creditCookedIngredients(tx, household.id, userId, rows);
      if (!fromBatch && fixesToRevert) await revertCookFixes(tx, household.id, fixesToRevert);

      // GAP-8: reverse the leftovers batch too — undoing the cook should
      // undo everything it caused, same as the AUTO-8 auto-add rows. Once
      // "Plan leftovers" has put a portion on the plan the batch is real,
      // so, like undoRecordPrepAction, it stays and only this part of the
      // undo is skipped. deleteMany carries householdId in the filter so a
      // tampered batchId from another household simply matches nothing.
      if (!fromBatch && leftovers) {
        const planned = await tx.mealPlanEntry.count({
          where: { preparedBatchId: leftovers.batchId, mealPlan: { householdId: household.id } },
        });
        if (planned === 0) {
          await tx.preparedBatch.deleteMany({ where: { id: leftovers.batchId, householdId: household.id } });
        }
      }

      await tx.mealPlanEntry.update({
        where: { id: entry.id },
        data: { consumedAt: null },
      });
    });
  } catch (error) {
    return toFriendlyError(error);
  }

  invalidateHome(household.id);
  revalidatePath(MEAL_PLANNING_PATH);
  revalidatePath("/dashboard/inventory");
  revalidatePath("/dashboard");
  return {};
}

// --- "I cooked this" from the recipe sheet (kitchen loop) --------------------
//
// A household that cooks without planning still gets the decrement: this
// records today's meal of the recipe and marks it cooked through
// markMealEntryCookedAction itself, so the checklist rows, idempotency,
// leftovers, low-stock auto-add and Cook soon clearing are the planner's own,
// not a copy. The meal is created only on confirm (not when the dialog
// opens), so closing the dialog leaves nothing behind. It lands on today's
// plan in the slot for the time of day the browser sends (mealTypeForHour in
// meal-types.ts), and counts towards the recipe's "Cooked N times" like any
// planned meal.
const cookRecipeTodaySchema = recipeAtPortionsSchema.extend({
  // The browser's own calendar day, not the server's UTC one: at 00:30 in
  // Stockholm the server would still say yesterday.
  date: z.string().refine((key) => isDateKey(key) && toDateKey(parseDateKey(key)) === key, v("invalidDate")),
  mealType: z.enum(MEAL_TYPES),
});

export async function markRecipeCookedTodayAction(
  prevState: ActionState,
  formData: FormData,
): Promise<
  ActionState & {
    autoAdded?: AutoAddedItem[];
    leftovers?: LeftoversChange;
    undo?: CookedUndo;
    alreadyCooked?: true;
    entryId?: string;
    entryCreated?: boolean;
  }
> {
  const { household } = await requireHousehold();

  const parsed = cookRecipeTodaySchema.safeParse({
    recipeId: formData.get("recipeId"),
    portions: formData.get("portions"),
    date: formData.get("date"),
    mealType: formData.get("mealType"),
  });
  if (!parsed.success) return await zodFail(parsed.error);
  const recipe = await loadRecipeAtPortions(household.id, parsed.data);
  if ("error" in recipe) return recipe;

  const day = parseDateKey(parsed.data.date);
  let entryId: string;
  let entryCreated = false;
  try {
    // The same recipe already planned for today and not cooked yet: that's
    // the meal being cooked, so it's the one marked. A second, new entry
    // would leave the planned one to be cooked again later (taking the
    // ingredients off twice) and count the cook twice. A meal eaten from a
    // prep batch isn't this cook (its ingredients came off at prep time).
    const planned = await prisma.mealPlanEntry.findFirst({
      where: {
        mealPlan: { householdId: household.id },
        date: day,
        recipeId: recipe.recipeId,
        consumedAt: null,
        preparedBatchId: null,
      },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    if (planned) {
      entryId = planned.id;
    } else {
      const weekStartDate = getWeekStart(day);
      const plan = await prisma.mealPlan.upsert({
        where: { householdId_weekStartDate: { householdId: household.id, weekStartDate } },
        update: {},
        create: { householdId: household.id, weekStartDate },
        select: { id: true },
      });
      const entry = await prisma.mealPlanEntry.create({
        data: {
          mealPlanId: plan.id,
          date: day,
          mealType: parsed.data.mealType,
          recipeId: recipe.recipeId,
          portions: recipe.portions,
        },
        select: { id: true },
      });
      entryId = entry.id;
      entryCreated = true;
    }
  } catch (error) {
    return toFriendlyError(error);
  }

  formData.set("entryId", entryId);
  // GAP-114: `date` is the day it was cooked (cook_recipe can name an
  // earlier one), so any leftovers are dated by it. Today's keeps the tap.
  formData.set("cookDay", "planned");
  const result = await markMealEntryCookedAction(prevState, formData);
  if (result.error) {
    // A planned meal stays planned: only a meal this cook created goes.
    if (!entryCreated) return result;
    // The cook didn't happen (a bad leftovers count, a failed write), so
    // neither did the meal: take it back off today's plan. Best effort: if
    // this fails too, the household sees an uncooked meal on today's plan,
    // which they can cook or delete there.
    await prisma.mealPlanEntry
      .deleteMany({ where: { id: entryId, mealPlan: { householdId: household.id }, consumedAt: null } })
      .catch(() => undefined);
    return result;
  }
  // `entryCreated` tells the toast's Undo which undo to use: a meal this
  // cook created goes again (undoMarkRecipeCookedTodayAction), a planned
  // meal it cooked only goes back to uncooked (undoMarkMealEntryCookedAction).
  return { ...result, entryId, entryCreated };
}

// The toast's Undo for the action above: the ordinary undo (credits the
// rows back, removes the leftovers batch), then the meal it created, so an
// undone "I cooked this" leaves no trace on the plan or the cooked count.
// Only an uncooked entry is deleted, so an undo that failed half-way never
// deletes a meal that still counts as cooked.
export async function undoMarkRecipeCookedTodayAction(
  entryId: string,
  rows: { itemId: string; quantity: number }[],
  leftoversChange?: LeftoversChange,
  fixesUndo?: CookFixesUndo,
): Promise<ActionState> {
  const { household } = await requireHousehold();

  // A second tap on a stale toast: the meal is already gone, so there's
  // nothing left to undo (rather than "Meal not found").
  const exists = await prisma.mealPlanEntry.findFirst({
    where: { id: entryId, mealPlan: { householdId: household.id } },
    select: { id: true },
  });
  if (!exists) return {};

  const undone = await undoMarkMealEntryCookedAction(entryId, rows, leftoversChange, fixesUndo);
  if (undone.error) return undone;

  try {
    await prisma.mealPlanEntry.deleteMany({
      where: { id: entryId, mealPlan: { householdId: household.id }, consumedAt: null },
    });
  } catch (error) {
    return toFriendlyError(error);
  }
  return {};
}
