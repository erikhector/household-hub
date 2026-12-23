// Inventory side of cooking, shared by "Mark as cooked" (cooking-actions.ts)
// and recording a prep batch. Lives in its own plain module because
// cooking-actions.ts is a "use server" file, which may only export async
// functions — not the constant and the sync parser below. Deliberately no
// `import "server-only"`: the existing action tests import this module
// unmocked and that guard throws outside the Next.js server bundle.
import { z } from "zod";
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
import { canonicalUnit } from "@/lib/units";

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

// What applyCookFixes changed, with the values from before, so the cook's
// Undo can put every one of them back (revertCookFixes): a "Don't track"
// tapped by mistake and undone must not silently drop the ingredient from
// every later missing list, auto-add and cook. `aliases[].inventoryItemId`
// is the alias's earlier target, null for an earlier untracked alias, and
// `existed: false` means there was none (Undo deletes it); a conversion's
// `factor: null` likewise means there was none.
export type CookFixesUndo = {
  ingredients: { ingredientId: string; untracked: boolean; inventoryItemId: string | null }[];
  aliases: { normalizedName: string; existed: boolean; inventoryItemId: string | null }[];
  conversions: { itemId: string; fromUnit: string; factor: number | null }[];
};

const emptyFixesUndo = (): CookFixesUndo => ({ ingredients: [], aliases: [], conversions: [] });

/** True when a cook changed nothing an Undo would have to put back. */
export function isEmptyFixesUndo(undo: CookFixesUndo): boolean {
  return undo.ingredients.length === 0 && undo.aliases.length === 0 && undo.conversions.length === 0;
}

// The Undo posts CookFixesUndo back from the client: bounded like the fixes
// themselves, and every id is checked against the household again in
// revertCookFixes.
const undoId = z.string().trim().min(1).max(64);
export const cookFixesUndoSchema = z.object({
  ingredients: z
    .array(z.object({ ingredientId: undoId, untracked: z.boolean(), inventoryItemId: undoId.nullable() }))
    .max(MAX_COOK_FIXES),
  aliases: z
    .array(z.object({ normalizedName: z.string().min(1).max(200), existed: z.boolean(), inventoryItemId: undoId.nullable() }))
    .max(MAX_COOK_FIXES * 2),
  conversions: z
    .array(z.object({ itemId: undoId, fromUnit: z.string().min(1).max(20), factor: z.number().positive().finite().nullable() }))
    .max(MAX_COOK_FIXES),
});

// Applies the fixes inside the cook's transaction, so they stick for next
// time: a "Same as…" ingredient is linked to the item (and its name learned
// as an alias, MATCH-5, the way the recipe review does), "Don't track" sets
// RecipeIngredient.untracked and remembers the name as untracked (the
// review's own rule, so the same name defaults to it in the next recipe),
// and a remembered amount is saved as an ItemUnitConversion. Anything not
// this household's is skipped, like deductCookedIngredients. Returns what
// it changed, with the earlier values (CookFixesUndo).
export async function applyCookFixes(
  tx: Prisma.TransactionClient,
  householdId: string,
  fixes: CookFixes,
): Promise<CookFixesUndo> {
  const undo = emptyFixesUndo();
  const ingredientIds = [...new Set([...fixes.links.map((link) => link.ingredientId), ...fixes.untracked])];
  const itemIds = [
    ...new Set([...fixes.links.map((link) => link.itemId), ...fixes.conversions.map((c) => c.itemId)]),
  ];
  if (ingredientIds.length === 0 && itemIds.length === 0) return undo;
  const [ingredients, items] = await Promise.all([
    ingredientIds.length > 0
      ? tx.recipeIngredient.findMany({
          where: { id: { in: ingredientIds }, recipe: { householdId } },
          select: { id: true, name: true, untracked: true, inventoryItemId: true },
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

  // The earliest value wins: a second fix of the same row or name in one
  // cook must not record the first fix's result as "before".
  const rememberIngredient = (ingredient: (typeof ingredients)[number]) => {
    if (undo.ingredients.some((entry) => entry.ingredientId === ingredient.id)) return;
    undo.ingredients.push({
      ingredientId: ingredient.id,
      untracked: ingredient.untracked,
      inventoryItemId: ingredient.inventoryItemId,
    });
  };
  const rememberAlias = async (normalizedName: string) => {
    if (!normalizedName || undo.aliases.some((entry) => entry.normalizedName === normalizedName)) return;
    const before = await tx.itemAlias.findUnique({
      where: { householdId_normalizedName: { householdId, normalizedName } },
      select: { inventoryItemId: true },
    });
    undo.aliases.push({ normalizedName, existed: before !== null, inventoryItemId: before?.inventoryItemId ?? null });
  };

  for (const link of fixes.links) {
    const ingredient = ingredientsById.get(link.ingredientId);
    const item = itemsById.get(link.itemId);
    if (!ingredient || !item) continue;
    rememberIngredient(ingredient);
    await tx.recipeIngredient.update({
      where: { id: ingredient.id },
      data: { inventoryItemId: item.id, untracked: false },
    });
    const baseName = ingredientBaseName(ingredient.name);
    // learnItemAlias skips a name that is the item's own.
    if (normalizeItemName(baseName) !== normalizeItemName(item.name)) await rememberAlias(normalizeItemName(baseName));
    await learnItemAlias(tx, householdId, baseName, item);
  }
  for (const ingredientId of fixes.untracked) {
    const ingredient = ingredientsById.get(ingredientId);
    if (!ingredient) continue;
    rememberIngredient(ingredient);
    await tx.recipeIngredient.update({
      where: { id: ingredient.id },
      data: { untracked: true, inventoryItemId: null },
    });
    const normalizedName = normalizeItemName(ingredientBaseName(ingredient.name));
    if (normalizedName) {
      await rememberAlias(normalizedName);
      await tx.itemAlias.upsert({
        where: { householdId_normalizedName: { householdId, normalizedName } },
        create: { householdId, normalizedName, inventoryItemId: null },
        update: { inventoryItemId: null },
      });
    }
  }
  for (const conversion of fixes.conversions) {
    const item = itemsById.get(conversion.itemId);
    if (!item) continue;
    const fromUnit = canonicalUnit(conversion.fromUnit);
    const before = await tx.itemUnitConversion.findUnique({
      where: { inventoryItemId_fromUnit: { inventoryItemId: item.id, fromUnit } },
      select: { factor: true },
    });
    if (await rememberItemUnitConversion(tx, item, conversion.fromUnit, conversion.factor)) {
      if (!undo.conversions.some((entry) => entry.itemId === item.id && entry.fromUnit === fromUnit)) {
        undo.conversions.push({ itemId: item.id, fromUnit, factor: before?.factor ?? null });
      }
    }
  }
  return undo;
}

// Puts back what applyCookFixes changed (the cook's Undo). The payload comes
// from the client, so every id is checked against the household again:
// an ingredient outside it, or an earlier target item that isn't (or no
// longer is) this household's, is skipped rather than written.
export async function revertCookFixes(
  tx: Prisma.TransactionClient,
  householdId: string,
  undo: CookFixesUndo,
): Promise<void> {
  const itemIds = [
    ...new Set([
      ...undo.ingredients.map((entry) => entry.inventoryItemId),
      ...undo.aliases.map((entry) => entry.inventoryItemId),
      ...undo.conversions.map((entry) => entry.itemId),
    ]),
  ].filter((id): id is string => id !== null);
  const [ingredients, items] = await Promise.all([
    undo.ingredients.length > 0
      ? tx.recipeIngredient.findMany({
          where: { id: { in: undo.ingredients.map((entry) => entry.ingredientId) }, recipe: { householdId } },
          select: { id: true },
        })
      : [],
    itemIds.length > 0
      ? tx.inventoryItem.findMany({ where: { id: { in: itemIds }, householdId }, select: { id: true } })
      : [],
  ]);
  const ownIngredients = new Set(ingredients.map((ingredient) => ingredient.id));
  const ownItems = new Set(items.map((item) => item.id));
  // An earlier target: none (null) or one of this household's items.
  const ownTarget = (id: string | null) => id === null || ownItems.has(id);

  for (const entry of undo.ingredients) {
    if (!ownIngredients.has(entry.ingredientId) || !ownTarget(entry.inventoryItemId)) continue;
    await tx.recipeIngredient.update({
      where: { id: entry.ingredientId },
      data: { untracked: entry.untracked, inventoryItemId: entry.inventoryItemId },
    });
  }
  for (const entry of undo.aliases) {
    if (!entry.existed) {
      await tx.itemAlias.deleteMany({ where: { householdId, normalizedName: entry.normalizedName } });
      continue;
    }
    if (!ownTarget(entry.inventoryItemId)) continue;
    await tx.itemAlias.upsert({
      where: { householdId_normalizedName: { householdId, normalizedName: entry.normalizedName } },
      create: { householdId, normalizedName: entry.normalizedName, inventoryItemId: entry.inventoryItemId },
      update: { inventoryItemId: entry.inventoryItemId },
    });
  }
  for (const entry of undo.conversions) {
    if (!ownItems.has(entry.itemId)) continue;
    if (entry.factor === null) {
      await tx.itemUnitConversion.deleteMany({ where: { inventoryItemId: entry.itemId, fromUnit: entry.fromUnit } });
    } else {
      await tx.itemUnitConversion.upsert({
        where: { inventoryItemId_fromUnit: { inventoryItemId: entry.itemId, fromUnit: entry.fromUnit } },
        create: { inventoryItemId: entry.itemId, fromUnit: entry.fromUnit, factor: entry.factor },
        update: { factor: entry.factor },
      });
    }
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
// `taken`, when given, collects what actually came off per item: less than
// the row asked for when the stock ran out (it stops at 0), so an Undo
// credits back what was taken, not what was posted.
export async function deductCookedIngredients(
  tx: Prisma.TransactionClient,
  householdId: string,
  userId: string,
  rows: CookedRow[],
  taken?: CookedRow[],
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
      if (taken) {
        const amount = round2(item.quantity - nextQuantity);
        const earlier = taken.find((entry) => entry.itemId === item.id);
        if (earlier) earlier.quantity = round2(earlier.quantity + amount);
        else taken.push({ itemId: item.id, quantity: amount });
      }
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
