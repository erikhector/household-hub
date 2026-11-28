// Inventory side of cooking, shared by "Mark as cooked" (cooking-actions.ts)
// and recording a prep batch. Lives in its own plain module because
// cooking-actions.ts is a "use server" file, which may only export async
// functions — not the constant and the sync parser below. Deliberately no
// `import "server-only"`: the existing action tests import this module
// unmocked and that guard throws outside the Next.js server bundle.
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { round2 } from "@/lib/math";
import { recordOutOfStockTransition } from "@/lib/notifications";
import { recordStockEvent } from "@/lib/inventory/stock-history";
import { addToDefaultListOnLowStock, type AutoAddedItem } from "@/lib/shopping/default-list";
import { computeCookedIngredients, type CookedIngredientNeed } from "@/app/dashboard/meal-planning/cooked-ingredients";
import { expandRecipeIngredients, portionsMultiplier } from "@/app/dashboard/meal-planning/recipe-expansion";
import type {
  CookPickerItemData,
  CookedIngredientData,
  NotCountedIngredientData,
} from "@/components/meal-planning/types";
import { normalizeDecimal } from "@/lib/decimal-input";
import { ingredientBaseName } from "@/lib/recipes/ingredient-match";
import { createItemResolver, isConfidentResolution } from "@/lib/item-resolve";
import { learnItemAlias } from "@/lib/item-alias";
import { normalizeItemName } from "@/lib/item-matching";
import { rememberItemUnitConversion } from "@/lib/inventory/item-units";

// Mirrors recipe-actions.ts's identical bound on an ingredient's quantity,
// kept as its own copy here (rather than imported) to keep this feature's
// action files self-contained.
export const MAX_INGREDIENT_QUANTITY = 1_000_000;

type CookedRow = { itemId: string; quantity: number };

// Inventory quantities are stored to at most 2 decimal places (matches the
// precision cooked-ingredients.ts already suggests in the confirm dialog).
// The helpers below apply round2 (src/lib/math.ts) to both the submitted
// decrement/increment amount and the resulting stored quantity, to keep
// float arithmetic (e.g. 0.1 - 0.03) from drifting into long repeating
// decimals like 0.06999999999999999.

// What the cook dialog shows: the items a cook would use up and how much,
// plus the ingredients it can't count ("Not counted") and the items to pick
// from for them. The picker is only filled when something isn't counted.
export type CookPreview = {
  items: CookedIngredientData[];
  notCounted: NotCountedIngredientData[];
  pickerItems: CookPickerItemData[];
};

// Read-only: which of a recipe's ingredients resolve to an inventory item, and
// how much of each a cook would use. No rows are written. Record prep reads
// only the items (previewCookedIngredientsForRecipe below); Mark as cooked
// reads the rest too.
export async function previewCookForRecipe(
  householdId: string,
  recipeId: string,
  portions: number,
  servings: number | null | undefined,
): Promise<CookPreview> {
  const expanded = await expandRecipeIngredients(
    householdId,
    recipeId,
    portionsMultiplier(portions, servings),
    new Set(),
  );

  // Same fallback as loadMissingIngredients (missing-for-range.ts): an
  // unlinked ingredient (imported without a confident match, or its item
  // deleted, the relation being `onDelete: SetNull`) goes through the
  // shared resolver (src/lib/item-resolve.ts) against the household's
  // items and learned aliases, and counts only on a confident hit, so
  // "eggs" deducts from the pantry's "Egg" but a fuzzy look-alike never
  // moves stock on the wrong item. One read for the whole recipe, and only
  // when something is unlinked.
  const hasLoose = expanded.some((ingredient) => !ingredient.inventoryItemId);
  const [looseItems, aliases] = hasLoose
    ? await Promise.all([
        prisma.inventoryItem.findMany({
          where: { householdId },
          include: { unitConversions: { select: { fromUnit: true, factor: true } } },
        }),
        prisma.itemAlias.findMany({
          where: { householdId },
          select: { normalizedName: true, inventoryItemId: true },
        }),
      ])
    : [[], []];
  const resolveLoose = createItemResolver(looseItems, aliases);

  const needs: CookedIngredientNeed[] = [];
  const notCounted = new Map<string, NotCountedIngredientData>();
  for (const ingredient of expanded) {
    if (ingredient.inventoryItemId) {
      needs.push({
        inventoryItemId: ingredient.inventoryItemId,
        name: ingredient.inventoryItemName ?? ingredient.name,
        onHandQuantity: ingredient.onHandQuantity ?? 0,
        onHandUnit: ingredient.onHandUnit ?? "pcs",
        requiredQuantity: ingredient.quantity,
        requiredUnit: ingredient.unit,
        conversions: ingredient.conversions,
      });
      continue;
    }
    const resolution = resolveLoose(ingredientBaseName(ingredient.name));
    const loose = resolution && isConfidentResolution(resolution) ? resolution.item : null;
    // No confident item: nothing to decrement on its own. It's listed as
    // "Not counted" for the cook to fix in place ("Same as…", with the
    // resolver's guess pre-picked, or "Don't track"); creating an item would
    // leave nothing to take off, so that isn't offered. Grouped by the
    // ingredient row, the thing a fix changes.
    if (!loose) {
      if (!ingredient.ingredientId) continue;
      const existing = notCounted.get(ingredient.ingredientId);
      if (existing) {
        existing.quantity = round2(existing.quantity + ingredient.quantity);
        continue;
      }
      notCounted.set(ingredient.ingredientId, {
        ingredientId: ingredient.ingredientId,
        name: ingredient.name,
        quantity: round2(ingredient.quantity),
        unit: ingredient.unit,
        guessItemId: resolution && resolution.alternatives.length === 0 ? resolution.item.id : null,
      });
      continue;
    }
    needs.push({
      inventoryItemId: loose.id,
      name: loose.name,
      onHandQuantity: loose.quantity,
      onHandUnit: loose.unit,
      requiredQuantity: ingredient.quantity,
      requiredUnit: ingredient.unit,
      conversions: loose.unitConversions,
    });
  }

  const notCountedRows = [...notCounted.values()].sort((a, b) => a.name.localeCompare(b.name));
  return {
    items: computeCookedIngredients(needs),
    notCounted: notCountedRows,
    pickerItems:
      notCountedRows.length > 0
        ? looseItems
            .map((item) => ({
              id: item.id,
              name: item.name,
              quantity: item.quantity,
              unit: item.unit,
              conversions: item.unitConversions,
            }))
            .sort((a, b) => a.name.localeCompare(b.name))
        : [],
  };
}

export async function previewCookedIngredientsForRecipe(
  householdId: string,
  recipeId: string,
  portions: number,
  servings: number | null | undefined,
): Promise<CookedIngredientData[]> {
  return (await previewCookForRecipe(householdId, recipeId, portions, servings)).items;
}

// The cook dialog's fixes, posted next to the itemId/itemQuantity rows:
// "Same as…" (linkIngredientId + linkItemId pairs), "Don't track"
// (untrackIngredientId) and "Remember: 1 dl = N pcs" (rememberItemId +
// rememberFromUnit + rememberFactor triples). Malformed entries are dropped
// rather than failing the cook, like parseCookedRows; applyCookFixes checks
// every id against the household.
export type CookFixes = {
  links: { ingredientId: string; itemId: string }[];
  untracked: string[];
  conversions: { itemId: string; fromUnit: string; factor: number }[];
};

const MAX_COOK_FIXES = 200;

export function parseCookFixes(formData: FormData): CookFixes {
  const strings = (name: string) => formData.getAll(name).map((v) => String(v).trim());
  const linkItemIds = strings("linkItemId");
  const fromUnits = strings("rememberFromUnit");
  const factors = formData.getAll("rememberFactor").map((v) => Number(normalizeDecimal(v)));
  return {
    links: strings("linkIngredientId")
      .map((ingredientId, i) => ({ ingredientId, itemId: linkItemIds[i] ?? "" }))
      .filter((link) => link.ingredientId && link.itemId)
      .slice(0, MAX_COOK_FIXES),
    untracked: strings("untrackIngredientId").filter(Boolean).slice(0, MAX_COOK_FIXES),
    conversions: strings("rememberItemId")
      .map((itemId, i) => ({ itemId, fromUnit: (fromUnits[i] ?? "").slice(0, 20), factor: factors[i] }))
      .filter((conversion) => conversion.itemId && conversion.fromUnit && Number.isFinite(conversion.factor))
      .slice(0, MAX_COOK_FIXES),
  };
}

// Applies the fixes inside the cook's transaction, so they stick for next
// time: a "Same as…" ingredient is linked to the item (and its name learned
// as an alias, MATCH-5, the way the recipe review does), "Don't track" sets
// RecipeIngredient.untracked and remembers the name as untracked (the
// review's own rule, so the same name defaults to it in the next recipe),
// and a remembered amount is saved as an ItemUnitConversion. Anything not
// this household's is skipped, like deductCookedIngredients.
export async function applyCookFixes(
  tx: Prisma.TransactionClient,
  householdId: string,
  fixes: CookFixes,
): Promise<void> {
  const ingredientIds = [...new Set([...fixes.links.map((link) => link.ingredientId), ...fixes.untracked])];
  const itemIds = [
    ...new Set([...fixes.links.map((link) => link.itemId), ...fixes.conversions.map((c) => c.itemId)]),
  ];
  if (ingredientIds.length === 0 && itemIds.length === 0) return;
  const [ingredients, items] = await Promise.all([
    ingredientIds.length > 0
      ? tx.recipeIngredient.findMany({
          where: { id: { in: ingredientIds }, recipe: { householdId } },
          select: { id: true, name: true },
        })
      : [],
    itemIds.length > 0
      ? tx.inventoryItem.findMany({
          where: { id: { in: itemIds }, householdId },
          select: { id: true, name: true, unit: true },
        })
      : [],
  ]);
  const ingredientsById = new Map(ingredients.map((ingredient) => [ingredient.id, ingredient]));
  const itemsById = new Map(items.map((item) => [item.id, item]));

  for (const link of fixes.links) {
    const ingredient = ingredientsById.get(link.ingredientId);
    const item = itemsById.get(link.itemId);
    if (!ingredient || !item) continue;
    await tx.recipeIngredient.update({
      where: { id: ingredient.id },
      data: { inventoryItemId: item.id, untracked: false },
    });
    await learnItemAlias(tx, householdId, ingredientBaseName(ingredient.name), item);
  }
  for (const ingredientId of fixes.untracked) {
    const ingredient = ingredientsById.get(ingredientId);
    if (!ingredient) continue;
    await tx.recipeIngredient.update({
      where: { id: ingredient.id },
      data: { untracked: true, inventoryItemId: null },
    });
    const normalizedName = normalizeItemName(ingredientBaseName(ingredient.name));
    if (normalizedName) {
      await tx.itemAlias.upsert({
        where: { householdId_normalizedName: { householdId, normalizedName } },
        create: { householdId, normalizedName, inventoryItemId: null },
        update: { inventoryItemId: null },
      });
    }
  }
  for (const conversion of fixes.conversions) {
    const item = itemsById.get(conversion.itemId);
    if (item) await rememberItemUnitConversion(tx, item, conversion.fromUnit, conversion.factor);
  }
}

// The review form's hidden itemId/itemQuantity pairs, rounded and dropped when
// blank, non-finite, negative or past the cap.
export function parseCookedRows(formData: FormData): CookedRow[] {
  const itemIds = formData.getAll("itemId").map((v) => String(v).trim());
  const quantities = formData.getAll("itemQuantity").map((v) => Number(normalizeDecimal(v)));

  return itemIds
    .map((itemId, i) => ({ itemId, quantity: round2(quantities[i]) }))
    .filter(
      (row) =>
        row.itemId &&
        Number.isFinite(row.quantity) &&
        row.quantity >= 0 &&
        row.quantity <= MAX_INGREDIENT_QUANTITY,
    );
}

// Decrements the rows' inventory items (this household's only; others are skipped),
// recording out-of-stock transitions and AUTO-8 auto-adds to "Next shop".
export async function deductCookedIngredients(
  tx: Prisma.TransactionClient,
  householdId: string,
  userId: string,
  rows: CookedRow[],
): Promise<AutoAddedItem[]> {
  const autoAdded: AutoAddedItem[] = [];
  if (rows.length > 0) {
    const items = await tx.inventoryItem.findMany({
      where: { id: { in: rows.map((r) => r.itemId) }, householdId },
    });
    const itemsById = new Map(items.map((item) => [item.id, item]));

    for (const row of rows) {
      const item = itemsById.get(row.itemId);
      if (!item) continue; // not this household's item — silently skip, mirrors bulkUpdateFieldAction
      const nextQuantity = round2(Math.max(0, item.quantity - row.quantity));
      await tx.inventoryItem.update({
        where: { id: item.id },
        data: { quantity: nextQuantity, updatedByUserId: userId },
      });
      // A second row for the same item (a "Not counted" ingredient linked
      // to an item the checklist already had) takes off this row's result,
      // not the stale read.
      itemsById.set(item.id, { ...item, quantity: nextQuantity });
      await recordOutOfStockTransition(tx, householdId, item.id, item.quantity, nextQuantity, userId);
      await recordStockEvent(tx, {
        householdId,
        itemId: item.id,
        userId,
        previousQuantity: item.quantity,
        nextQuantity,
        reason: "cooked",
      });
      const added = await addToDefaultListOnLowStock(tx, householdId, item.id, item.quantity, nextQuantity);
      if (added) autoAdded.push(added);
    }
  }
  return autoAdded;
}

// Reverses deductCookedIngredients: adds the same amounts back. Validates the
// rows itself because undo takes them from the client.
export async function creditCookedIngredients(
  tx: Prisma.TransactionClient,
  householdId: string,
  userId: string,
  rows: CookedRow[],
): Promise<void> {
  const validRows = rows
    .map((row) => ({ ...row, quantity: round2(row.quantity) }))
    .filter(
      (row) =>
        row.itemId &&
        Number.isFinite(row.quantity) &&
        row.quantity >= 0 &&
        row.quantity <= MAX_INGREDIENT_QUANTITY,
    );

  if (validRows.length > 0) {
    const items = await tx.inventoryItem.findMany({
      where: { id: { in: validRows.map((r) => r.itemId) }, householdId },
    });
    const itemsById = new Map(items.map((item) => [item.id, item]));

    for (const row of validRows) {
      const item = itemsById.get(row.itemId);
      if (!item) continue; // not this household's item — silently skip, mirrors deductCookedIngredients
      const nextQuantity = round2(item.quantity + row.quantity);
      await tx.inventoryItem.update({
        where: { id: item.id },
        data: { quantity: nextQuantity, ...(nextQuantity > 0 ? { everStocked: true } : {}), updatedByUserId: userId },
      });
      // Undoing a cook isn't a cook: "adjusted" keeps the journal honest.
      await recordStockEvent(tx, {
        householdId,
        itemId: item.id,
        userId,
        previousQuantity: item.quantity,
        nextQuantity,
        reason: "adjusted",
      });
    }
  }
}
