"use server";

// MAINT-3: the smart-add bar and the dialog that resolves its unmapped
// names, split out of the old actions.ts.

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { INTERACTIVE_TX_OPTIONS } from "@/lib/db-transaction";
import { round2 } from "@/lib/math";
import { requireHousehold } from "@/lib/session";
import type { ActionState } from "@/lib/actions/auth";
import { fail, toFriendlyError, zodFail } from "@/lib/actions/errors";
import { learnItemAlias } from "@/lib/item-alias";
import { createCategoryResolver, scheduleAiCategoryFallback } from "@/lib/inventory/category-resolver";
import { createSmartAddMatcher } from "@/lib/shopping/smart-add-suggestions";
import { itemLineEstimate } from "@/lib/shopping/unit-price";
import { invalidateHome } from "@/lib/household-cache";
import { canonicalUnit, convertForItem } from "@/lib/units";
import { listCreatedItemFields, listCreatedItemName } from "@/lib/shopping/list-created-item";

const smartAddSchema = z.object({
  listId: z.string().min(1),
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        quantity: z.coerce.number().min(0.01).max(100000),
        unit: z.string().trim().max(20).optional(),
        inventoryItemId: z.string().min(1).optional(),
      }),
    )
    .min(1)
    .max(50),
});

/** A pending row smart add topped up instead of duplicating, for the toast. */
export type SmartAddTopUp = { id: string; name: string; from: number; to: number; unit: string };

/** A new row linked on a fuzzy guess, for the "Linked mjöl to Mjölk, a best
 * guess · Change" toast: the row's id, the typed name and the item's. */
export type SmartAddGuessedLink = { id: string; typed: string; name: string };

// Sums of converted amounts drift (0.1 + 0.2); three decimals is finer than
// any unit a list row is read in.
const roundQuantity = (quantity: number) => Math.round(quantity * 1000) / 1000;

/**
 * The commit path behind the shopping list's smart add line (AUTO-1,
 * SmartAddBar): one or more rows, already split by parseSmartAddInput
 * (src/lib/shopping/smart-add-suggestions.ts — the same path a future voice
 * input is meant to feed), added in one round trip. Unlike
 * importShoppingListItemsAction, every row ends up linked, since this is the
 * everyday "add milk" path and an unlinked row is a chore left for later:
 *
 *   1. a picked suggestion's `inventoryItemId` (only if it's this
 *      household's — anything else is ignored, not trusted);
 *   2. otherwise the shared resolver's pick (createSmartAddMatcher,
 *      src/lib/item-resolve.ts) — an exact (normalized) name, the
 *      household's learned alias for it (MATCH-5) or a size fold ("mjölk" →
 *      "Mjölk 3%") links silently; a plural fold ("eggs" → "Egg") or a lone
 *      fuzzy hit is a guess: its new row is reported in `guessedLinks` so
 *      the bar says so and offers Change, never a silent link;
 *   3. otherwise a new InventoryItem (quantity 0, the row's unit, a
 *      capitalised name and a non-zero threshold from listCreatedItemFields,
 *      category guessed by AUTO-2's createCategoryResolver), shared by any
 *      later row in the same batch with the same case-insensitive name.
 *
 * A row whose item is already pending on this list — or earlier in the same
 * batch — tops that row up instead of adding a duplicate (unless its link is
 * a fuzzy guess, which always gets its own reported row): typing "2 l milk"
 * with "milk × 1 l" pending leaves one "milk × 3 l" row, reported back in
 * `toppedUp` so the toast can say "Milk: 1 l → 3 l". The amounts are summed
 * when the units are the same or convert (`convertForItem`, so a saved
 * per-item conversion counts too); a row with no typed unit is in the
 * pending row's unit. Only when they don't convert ("2 pcs" against a row in
 * litres) is the row skipped and named in `alreadyOnList`, as before. This
 * is an explicit add, so summing is what was asked for — unlike "Add
 * missing" (cooking-actions.ts), which re-runs over the same plan and so
 * only ever raises a row to the shortfall. `addedIds` lets the list briefly
 * highlight the new rows.
 */
export async function smartAddShoppingListItemsAction(
  listId: string,
  items: { name: string; quantity: number; unit?: string; inventoryItemId?: string }[],
): Promise<
  ActionState & {
    addedIds?: string[];
    alreadyOnList?: string[];
    toppedUp?: SmartAddTopUp[];
    guessedLinks?: SmartAddGuessedLink[];
  }
> {
  const { household, userId } = await requireHousehold();

  const parsed = smartAddSchema.safeParse({ listId, items });
  if (!parsed.success) {
    return await zodFail(parsed.error);
  }

  const list = await prisma.shoppingList.findFirst({
    where: { id: parsed.data.listId, householdId: household.id, status: "ACTIVE" },
  });
  if (!list) return await fail("listNotEditable");

  const addedIds: string[] = [];
  const alreadyOnList: string[] = [];
  const toppedUp: SmartAddTopUp[] = [];
  const guessedLinks: SmartAddGuessedLink[] = [];
  let createdInventory = false;
  try {
    const [inventoryItems, aliases, pending] = await Promise.all([
      prisma.inventoryItem.findMany({
        where: { householdId: household.id },
        include: { unitConversions: { select: { fromUnit: true, factor: true } } },
      }),
      prisma.itemAlias.findMany({
        where: { householdId: household.id },
        select: { normalizedName: true, inventoryItemId: true },
      }),
      prisma.shoppingListItem.findMany({
        where: { shoppingListId: list.id, purchased: false, inventoryItemId: { not: null } },
        select: { id: true, inventoryItemId: true, quantity: true, unit: true, estimatedPrice: true },
        orderBy: { createdAt: "asc" },
      }),
    ]);
    const inventoryById = new Map(inventoryItems.map((item) => [item.id, item]));
    const matchItem = createSmartAddMatcher(inventoryItems, aliases);
    // The oldest pending row per item is the one a repeat tops up; a list
    // that somehow holds two leaves the second as it is.
    const pendingByItem = new Map<string, (typeof pending)[number]>();
    for (const row of pending) {
      if (row.inventoryItemId && !pendingByItem.has(row.inventoryItemId)) pendingByItem.set(row.inventoryItemId, row);
    }

    // Planned up front, outside the transaction, so category guesses (which
    // may query) don't hold it open — same split as
    // resolveShoppingListMappingsAction. A new item is keyed by its
    // lowercased name until the transaction gives it an id.
    const resolveCategory = createCategoryResolver(household.id, inventoryItems);
    const newItems = new Map<string, { name: string; category: string }>();
    type PlannedRow = {
      name: string;
      quantity: number;
      unit: string;
      inventoryItemId?: string;
      newKey?: string;
      /** The linked item, for the default estimate (itemLineEstimate). */
      priceItem?: { unit: string; lastKnownPrice: number | null; unitConversions: { fromUnit: string; factor: number }[] };
      /** The item's name when the link was a fuzzy guess. */
      guessedName?: string;
    };
    const rows: PlannedRow[] = [];
    // The row already planned for an item (by id) or a new name (by
    // "new:" + key), so a repeat in the same batch adds to it.
    const plannedByKey = new Map<string, PlannedRow>();
    // Top-ups of pending rows, by row id, so two repeats of one item land
    // as one write.
    const topUps = new Map<string, SmartAddTopUp>();
    // AUTO-2b(a): every new item whose guess misses here is a candidate for
    // the AI fallback, scheduled once (batched) after the transaction below
    // actually creates the rows.
    const aiCandidates: string[] = [];

    for (const row of parsed.data.items) {
      let match = row.inventoryItemId ? inventoryById.get(row.inventoryItemId) : undefined;
      let linkGuessed = false;
      if (!match) {
        const matched = matchItem(row.name);
        match = matched?.item;
        linkGuessed = matched?.guessed ?? false;
      }

      if (match) {
        const existing = match;
        // Saved per-item conversions are relative to the item's own unit,
        // so they only apply when the row being added to is counted in it.
        const addedIn = (unit: string) =>
          convertForItem(
            row.quantity,
            row.unit || unit,
            { unit },
            canonicalUnit(unit) === canonicalUnit(existing.unit) ? existing.unitConversions : [],
          );

        // A guess is never merged into a row that's already there (pending,
        // or planned earlier in this batch): a top-up says nothing about
        // the guess, so "mjöl" would silently raise the pending "Mjölk". It
        // gets its own row, reported in guessedLinks with Change, and isn't
        // a row a later repeat merges into either.
        const pendingRow = linkGuessed ? undefined : pendingByItem.get(existing.id);
        if (pendingRow) {
          const added = addedIn(pendingRow.unit);
          if (added === null) {
            alreadyOnList.push(existing.name);
            continue;
          }
          const topUp = topUps.get(pendingRow.id) ?? {
            id: pendingRow.id,
            name: existing.name,
            from: pendingRow.quantity,
            to: pendingRow.quantity,
            unit: pendingRow.unit,
          };
          topUp.to = roundQuantity(topUp.to + added);
          topUps.set(pendingRow.id, topUp);
          continue;
        }

        const planned = linkGuessed ? undefined : plannedByKey.get(existing.id);
        if (planned) {
          const added = addedIn(planned.unit);
          if (added === null) alreadyOnList.push(existing.name);
          else planned.quantity = roundQuantity(planned.quantity + added);
          continue;
        }
        const next: PlannedRow = {
          name: row.name,
          quantity: row.quantity,
          unit: row.unit || existing.unit || "pcs",
          inventoryItemId: existing.id,
          priceItem: existing,
          guessedName: linkGuessed ? existing.name : undefined,
        };
        if (!linkGuessed) plannedByKey.set(existing.id, next);
        rows.push(next);
        continue;
      }

      const newKey = row.name.toLowerCase();
      const planned = plannedByKey.get(`new:${newKey}`);
      if (planned) {
        const added = convertForItem(row.quantity, row.unit || planned.unit, { unit: planned.unit });
        if (added === null) alreadyOnList.push(newItems.get(newKey)!.name);
        else planned.quantity = roundQuantity(planned.quantity + added);
        continue;
      }
      const guessed = await resolveCategory(row.name);
      if (!guessed) aiCandidates.push(row.name);
      newItems.set(newKey, { name: listCreatedItemName(row.name), category: guessed || "Uncategorized" });
      const next: PlannedRow = { name: row.name, quantity: row.quantity, unit: row.unit || "pcs", newKey };
      plannedByKey.set(`new:${newKey}`, next);
      rows.push(next);
    }

    if (rows.length > 0 || topUps.size > 0) {
      await prisma.$transaction(async (tx) => {
        const createdIds = new Map<string, string>();
        for (const row of rows) {
          if (!row.newKey) continue;
          const item = newItems.get(row.newKey)!;
          // The row's unit, and a threshold from its final amount (after
          // any repeat in the batch was added to it).
          const fields = listCreatedItemFields(row);
          const created = await tx.inventoryItem.create({
            data: {
              householdId: household.id,
              name: item.name,
              category: item.category,
              unit: fields.unit,
              quantity: 0,
              lowStockThreshold: fields.lowStockThreshold,
              createdFromList: true,
            },
          });
          createdIds.set(row.newKey, created.id);
        }
        for (const row of rows) {
          const created = await tx.shoppingListItem.create({
            data: {
              shoppingListId: list.id,
              addedByUserId: userId,
              inventoryItemId: row.inventoryItemId ?? createdIds.get(row.newKey!) ?? null,
              name: row.name,
              quantity: row.quantity,
              unit: row.unit,
              // AUTO-4: same last-known-price default as the other create
              // paths — a brand-new item has no price yet, so this only
              // ever fires for a matched one.
              // lastKnownPrice is per one of the item's unit, and the row
              // can be in another ("500 g" of an item counted in kg).
              estimatedPrice: row.priceItem
                ? itemLineEstimate(
                    row.priceItem.lastKnownPrice,
                    row.quantity,
                    row.unit,
                    row.priceItem,
                    row.priceItem.unitConversions,
                  )
                : undefined,
            },
          });
          addedIds.push(created.id);
          if (row.guessedName) guessedLinks.push({ id: created.id, typed: row.name, name: row.guessedName });
        }
        for (const topUp of topUps.values()) {
          // Re-read inside the transaction, scoped to this
          // (household-checked) list and still pending, so a row ticked off
          // in the meantime isn't bumped after the fact, and another
          // member's edit since the read above is what's added to (the
          // amount added, not the total read above). An estimate already
          // on the row scales with the amount, from this same read, so it
          // stays in step with the quantity it's for; a null stays null.
          const current = await tx.shoppingListItem.findFirst({
            where: { id: topUp.id, shoppingListId: list.id, purchased: false },
            select: { quantity: true, estimatedPrice: true },
          });
          if (!current) continue;
          const to = roundQuantity(current.quantity + (topUp.to - topUp.from));
          const { count } = await tx.shoppingListItem.updateMany({
            where: { id: topUp.id, shoppingListId: list.id, purchased: false, quantity: current.quantity },
            data: {
              quantity: to,
              ...(current.estimatedPrice !== null && current.quantity > 0
                ? { estimatedPrice: round2((current.estimatedPrice * to) / current.quantity) }
                : {}),
            },
          });
          if (count > 0) {
            toppedUp.push({ id: topUp.id, name: topUp.name, from: current.quantity, to, unit: topUp.unit });
          }
        }
      }, INTERACTIVE_TX_OPTIONS);
      createdInventory = newItems.size > 0;
      if (aiCandidates.length > 0) scheduleAiCategoryFallback(household.id, aiCandidates);
    }
  } catch (error) {
    return toFriendlyError(error);
  }

  invalidateHome(household.id);
  if (addedIds.length > 0 || toppedUp.length > 0) revalidatePath(`/dashboard/shopping-list/${list.id}`);
  if (createdInventory) revalidatePath("/dashboard/inventory");
  return { addedIds, alreadyOnList, toppedUp, ...(guessedLinks.length > 0 ? { guessedLinks } : {}) };
}

export type MappingResolution =
  | { itemId: string; kind: "existing"; inventoryItemId: string }
  | { itemId: string; kind: "new"; category: string };

/**
 * Resolves several unlinked shopping-list items' inventory mappings in one
 * round trip — the batch counterpart to linkShoppingListItemAction /
 * createInventoryItemFromShoppingListItemAction (item-actions.ts), for the "resolve N
 * items" review dialog (ResolveMappingsDialog) that appears once a list has
 * enough unmapped items that going through them one at a time would be
 * tedious. Silently skips any resolution whose item doesn't belong to the
 * caller's household, is already linked, or names an inventory item outside
 * the household — rather than failing the whole batch over one stale/bad
 * row — and reports back how many actually resolved. An "existing" link
 * teaches an alias the same way linkShoppingListItemAction does (MATCH-5).
 */
export async function resolveShoppingListMappingsAction(
  resolutions: MappingResolution[],
): Promise<ActionState & { resolvedCount?: number }> {
  const { household } = await requireHousehold();
  if (resolutions.length === 0) return { resolvedCount: 0 };

  const items = await prisma.shoppingListItem.findMany({
    where: { id: { in: resolutions.map((r) => r.itemId) }, shoppingList: { householdId: household.id } },
  });
  const itemsById = new Map(items.map((item) => [item.id, item]));

  let shoppingListId: string | null = null;
  let resolvedCount = 0;

  try {
    // Categories for "new" rows left blank are guessed up front (AUTO-2) so
    // the transaction below stays writes-only.
    const resolveCategory = createCategoryResolver(household.id);
    const guessedCategories = new Map<string, string>();
    for (const resolution of resolutions) {
      const item = itemsById.get(resolution.itemId);
      if (resolution.kind !== "new" || !item || item.inventoryItemId !== null || resolution.category.trim()) continue;
      const guess = await resolveCategory(item.name);
      if (guess) guessedCategories.set(item.id, guess);
    }
    // AUTO-2b(a): "new" rows whose category is still blank after the guess
    // above are AI fallback candidates, scheduled (batched) once the
    // transaction below actually creates them.
    const aiCandidates = resolutions
      .map((resolution) => {
        const item = itemsById.get(resolution.itemId);
        if (resolution.kind !== "new" || !item || item.inventoryItemId !== null) return null;
        return resolution.category.trim() || guessedCategories.has(item.id) ? null : item.name;
      })
      .filter((name): name is string => name !== null);

    // Per-row writes are parallelized with Promise.all rather than a
    // sequential for-await loop (SCALE-C) — the rows being written already
    // don't overlap (each resolution targets its own shoppingListItem/
    // inventoryItem), so this only cuts wall-clock transaction hold time,
    // it doesn't change which rows end up written. Results are collected
    // and folded into shoppingListId/resolvedCount afterward, in the same
    // input order the old loop used, so both end up identical to before —
    // including shoppingListId being set for an attempted-but-not-found
    // "existing" resolution even though it didn't increment resolvedCount.
    await prisma.$transaction(async (tx) => {
      const results = await Promise.all(
        resolutions.map(async (resolution) => {
          const item = itemsById.get(resolution.itemId);
          if (!item || item.inventoryItemId !== null) return null;

          if (resolution.kind === "existing") {
            const inventoryItem = await tx.inventoryItem.findFirst({
              where: { id: resolution.inventoryItemId, householdId: household.id },
            });
            if (!inventoryItem) return { shoppingListId: item.shoppingListId, resolved: false };
            await tx.shoppingListItem.update({
              where: { id: item.id },
              data: { inventoryItemId: inventoryItem.id },
            });
            await learnItemAlias(tx, household.id, item.name, inventoryItem);
            return { shoppingListId: item.shoppingListId, resolved: true };
          }

          const trimmedCategory = resolution.category.trim().slice(0, 60);
          // The row's unit, a capitalised name and a non-zero threshold,
          // like smart add's own creates (listCreatedItemFields).
          const inventoryItem = await tx.inventoryItem.create({
            data: {
              householdId: household.id,
              ...listCreatedItemFields(item),
              category: trimmedCategory || guessedCategories.get(item.id) || "Uncategorized",
              quantity: 0,
              createdFromList: true,
            },
          });
          await tx.shoppingListItem.update({
            where: { id: item.id },
            data: { inventoryItemId: inventoryItem.id },
          });
          return { shoppingListId: item.shoppingListId, resolved: true };
        }),
      );

      for (const result of results) {
        if (!result) continue;
        shoppingListId = result.shoppingListId;
        if (result.resolved) resolvedCount++;
      }
    }, INTERACTIVE_TX_OPTIONS);
    if (aiCandidates.length > 0) scheduleAiCategoryFallback(household.id, aiCandidates);
  } catch (error) {
    return toFriendlyError(error);
  }

  invalidateHome(household.id);
  if (shoppingListId) {
    revalidatePath(`/dashboard/shopping-list/${shoppingListId}`);
    revalidatePath("/dashboard/inventory");
  }
  return { resolvedCount };
}
