import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { dayKey, todayKey } from "@/lib/mcp/context";
import { fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import { fail } from "@/lib/actions/errors";
import { STOCK_HISTORY_CAP } from "@/lib/inventory/stock-history";
import { getRecentPrices } from "@/lib/inventory/recent-prices";
import { loadCatalog } from "@/lib/inventory/catalog-data";
import { bulkEditableFields } from "@/lib/inventory/bulk-editable-fields";
import {
  addInventoryItemsToShoppingListAction,
  adjustQuantityAction,
  bulkCreateInventoryItemsAction,
  bulkSetInventoryQuantitiesAction,
  bulkUpdateFieldAction,
  deleteInventoryItemAction,
  freezeItemAction,
  markItemEmptyAction,
  markItemOpenedAction,
  quickAddInventoryItemAction,
  updateInventoryItemAction,
} from "@/app/dashboard/inventory/actions";
import {
  changeItemUnitAction,
  deleteUnitConversionAction,
  dismissDuplicatesAction,
  mergeInventoryItemsAction,
  previewMergeAction,
  removeItemAliasAction,
  saveUnitConversionAction,
} from "@/app/dashboard/inventory/items/actions";
import { findItemByBarcodeAction, linkBarcodeAction } from "@/lib/actions/barcode";
import { addDays, parseDateKey } from "@/app/dashboard/meal-planning/date-utils";

// MCP-1: pantry (inventory) tools. Writes reuse the inventory page's actions,
// so a change that takes an item below its low-stock level adds it to the
// shopping list exactly as a tap in the app would.
//
// MCP-4 adds the rest of the pantry: the item form's full edit, counted
// quantities, open/freeze, bulk edits, "Add to shopping list", the item
// page (history, prices, unit conversions, aliases, "Change unit…"), the
// item catalog's duplicates and merge, and barcode lookup and linking.
// Every write is the same Server Action the page calls. Left out on
// purpose: the toasts' Undo actions (they take a snapshot only the UI
// holds; update_inventory_item can put any field back), and anything that
// needs a camera (barcode scanning, the AI shelf photo, receipt scans).

const MAX_RESULTS = 200;

// A native date input's value, as the item form sends it.
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

async function itemNotFound() {
  return toolError((await fail("itemNotFound")).error!);
}

export function registerInventoryTools(server: McpServer) {
  server.registerTool(
    "list_inventory",
    {
      title: "List pantry items",
      description:
        "Items in the household's pantry/inventory with quantity, unit, category, location, low-stock level and expiry date (`expiresAtEstimated`: a guess, not a date someone entered, so say it probably expires then). Filter by a name search, category or location, only those running low or out (below their low-stock level), or only those expiring soon (`expiringWithinDays`); filters combine. Sorted by name, or soonest expiry first with `expiringWithinDays`. At most 200 items; `total` counts all matches.",
      inputSchema: {
        search: z.string().optional(),
        category: z.string().optional(),
        location: z.string().optional(),
        lowStockOnly: z.boolean().optional(),
        expiringWithinDays: z
          .number()
          .int()
          .min(0)
          .max(365)
          .optional()
          .describe(
            "Only items in stock whose expiry date is at most this many days from today (0 = today), already expired ones included.",
          ),
      },
      annotations: { readOnlyHint: true },
    },
    ({ search, category, location, lowStockOnly, expiringWithinDays }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        // The day after the last one that counts. Opened, frozen and
        // estimated dates carry a time of day, so "on or before that day"
        // has to mean "before the next midnight", not "at most midnight".
        const expiresBefore =
          expiringWithinDays === undefined ? null : addDays(parseDateKey(await todayKey()), expiringWithinDays + 1);
        const where = {
          householdId: household.id,
          ...(search ? { name: { contains: search, mode: "insensitive" as const } } : {}),
          ...(category ? { category: { equals: category, mode: "insensitive" as const } } : {}),
          ...(location ? { location: { equals: location, mode: "insensitive" as const } } : {}),
          // Low or out, as getStockStatus (src/lib/stock-status.ts) counts it:
          // under the item's own threshold, or none left.
          ...(lowStockOnly
            ? { OR: [{ quantity: { lt: prisma.inventoryItem.fields.lowStockThreshold } }, { quantity: { lte: 0 } }] }
            : {}),
          // In stock only, as the expiry alert (src/lib/notifications.ts)
          // counts them. An item with no date never matches `lt`.
          ...(expiresBefore ? { quantity: { gt: 0 }, expiresAt: { lt: expiresBefore } } : {}),
        };
        const [total, filtered] = await Promise.all([
          prisma.inventoryItem.count({ where }),
          prisma.inventoryItem.findMany({
            where,
            orderBy: expiresBefore ? [{ expiresAt: "asc" }, { name: "asc" }] : { name: "asc" },
            take: MAX_RESULTS,
            select: {
              id: true,
              name: true,
              quantity: true,
              unit: true,
              category: true,
              location: true,
              lowStockThreshold: true,
              expiresAt: true,
              expiresAtEstimated: true,
              openedAt: true,
              frozenAt: true,
            },
          }),
        ]);
        return toolOk({
          total,
          items: filtered.map((i) => ({
            ...i,
            expiresAt: dayKey(i.expiresAt),
            opened: i.openedAt !== null,
            frozen: i.frozenAt !== null,
            openedAt: undefined,
            frozenAt: undefined,
          })),
        });
      }),
  );

  server.registerTool(
    "add_inventory_item",
    {
      title: "Add a pantry item",
      description:
        "Adds a new item to the pantry. The category is guessed from the name when left out; the unit defaults to pcs.",
      inputSchema: {
        name: z.string().min(1),
        quantity: z.number().min(0).optional(),
        unit: z.string().optional(),
        category: z.string().optional(),
      },
    },
    (input) =>
      runTool(async () => {
        const result = await quickAddInventoryItemAction(input);
        return fromActionResult(result, { ok: true, name: result.name ?? input.name });
      }),
  );

  server.registerTool(
    "adjust_inventory_quantity",
    {
      title: "Change a pantry item's quantity",
      description:
        "Adds to (positive delta) or takes from (negative delta) a pantry item's quantity, in the item's own unit. Never goes below zero.",
      inputSchema: { itemId: z.string(), delta: z.number() },
    },
    ({ itemId, delta }) =>
      runTool(async () => {
        const result = await adjustQuantityAction(itemId, delta);
        if (result.error) return toolError(result.error);
        const { household } = await requireHousehold();
        const item = await prisma.inventoryItem.findFirst({
          where: { id: itemId, householdId: household.id },
          select: { id: true, name: true, quantity: true, unit: true },
        });
        return toolOk({ ok: true, item, autoAddedToShoppingList: result.autoAdded ?? [] });
      }),
  );

  server.registerTool(
    "mark_inventory_item_empty",
    {
      title: "Mark a pantry item as used up",
      description: "Sets a pantry item's quantity to zero, and optionally puts it on the shopping list.",
      inputSchema: { itemId: z.string(), addToShoppingList: z.boolean().optional() },
    },
    ({ itemId, addToShoppingList }) =>
      runTool(async () => {
        const result = await markItemEmptyAction(itemId, addToShoppingList ?? false);
        return fromActionResult(result, { ok: true, addedToList: result.listName ?? null });
      }),
  );

  server.registerTool(
    "delete_inventory_item",
    {
      title: "Delete a pantry item",
      description: "Deletes an item from the pantry altogether, with its history.",
      inputSchema: { itemId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ itemId }) => runTool(async () => fromActionResult(await deleteInventoryItemAction(itemId))),
  );

  server.registerTool(
    "get_inventory_item",
    {
      title: "Get a pantry item's details",
      description:
        "Everything the item page shows for one pantry item: its fields (including whether the expiry date is an estimate, opened/frozen state and barcode), saved unit conversions, learned aliases (other names that match it), the recipes that use it, pending shopping-list rows for it, its stock history (newest first, who changed it and why) and its recent purchase prices.",
      inputSchema: { itemId: z.string() },
      annotations: { readOnlyHint: true },
    },
    ({ itemId }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const [item, recipes, listRows, history, members, recentPrices] = await Promise.all([
          prisma.inventoryItem.findFirst({
            where: { id: itemId, householdId: household.id },
            select: {
              id: true,
              name: true,
              category: true,
              location: true,
              quantity: true,
              unit: true,
              lowStockThreshold: true,
              expiresAt: true,
              expiresAtEstimated: true,
              shelfLifeDays: true,
              openedAt: true,
              useWithinDaysOpened: true,
              frozenAt: true,
              useWithinDaysFrozen: true,
              barcode: true,
              everStocked: true,
              updatedAt: true,
              unitConversions: { select: { id: true, fromUnit: true, factor: true }, orderBy: { createdAt: "asc" } },
              aliases: { select: { id: true, normalizedName: true }, orderBy: { normalizedName: "asc" } },
            },
          }),
          prisma.recipeIngredient.findMany({
            where: { inventoryItemId: itemId, recipe: { householdId: household.id } },
            select: { quantity: true, unit: true, recipe: { select: { id: true, name: true } } },
          }),
          prisma.shoppingListItem.findMany({
            where: { inventoryItemId: itemId, purchased: false, shoppingList: { householdId: household.id, status: "ACTIVE" } },
            select: { id: true, quantity: true, unit: true, shoppingList: { select: { id: true, name: true } } },
          }),
          // As the item page reads it (GAP-66): scoped by household too.
          prisma.inventoryItemEvent.findMany({
            where: { itemId, householdId: household.id },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: STOCK_HISTORY_CAP,
            select: { reason: true, delta: true, userId: true, createdAt: true },
          }),
          prisma.householdMember.findMany({
            where: { householdId: household.id },
            select: { userId: true, user: { select: { displayName: true } } },
          }),
          getRecentPrices(itemId),
        ]);
        if (!item) return itemNotFound();
        const names = new Map(members.map((m) => [m.userId, m.user.displayName]));
        const { unitConversions, aliases, shelfLifeDays, openedAt, frozenAt, expiresAt, ...fields } = item;
        return toolOk({
          ...fields,
          expiresAt: dayKey(expiresAt),
          neverExpires: shelfLifeDays === -1,
          openedAt: dayKey(openedAt),
          frozenAt: dayKey(frozenAt),
          // "1 fromUnit = factor × the item's unit".
          unitConversions,
          aliases: aliases.map((a) => ({ id: a.id, name: a.normalizedName })),
          usedInRecipes: recipes.map((r) => ({ recipeId: r.recipe.id, recipe: r.recipe.name, quantity: r.quantity, unit: r.unit })),
          onShoppingLists: listRows.map((r) => ({
            rowId: r.id,
            listId: r.shoppingList.id,
            list: r.shoppingList.name,
            quantity: r.quantity,
            unit: r.unit,
          })),
          history: history.map((e) => ({
            at: e.createdAt.toISOString(),
            reason: e.reason,
            change: e.delta,
            by: e.userId ? (names.get(e.userId) ?? null) : null,
          })),
          recentPrices: recentPrices.map((p) => ({
            date: dayKey(p.date),
            store: p.store,
            price: p.price,
            quantity: p.quantity,
            unit: p.unit,
            unitPrice: p.unitPrice,
          })),
        });
      }),
  );

  server.registerTool(
    "update_inventory_item",
    {
      title: "Edit a pantry item",
      description:
        "Changes any of a pantry item's fields, as the item's edit form does; fields left out keep their value. expiresAt is YYYY-MM-DD, or null to clear it (a date set here is a real one, not an estimate). neverExpires: true stops tracking expiry altogether. useWithinDaysOpened is how many days the item keeps once opened (null to stop tracking that). location null clears it; an empty category files it under Uncategorized. The unit can only be renamed here while the item has no stock and no unit conversions; otherwise use change_inventory_item_unit, which converts the amounts. Lowering the quantity below the low-stock level can add the item to the shopping list.",
      inputSchema: {
        itemId: z.string(),
        name: z.string().min(1).optional(),
        category: z.string().optional(),
        location: z.string().nullable().optional(),
        quantity: z.number().min(0).optional(),
        unit: z.string().min(1).optional(),
        lowStockThreshold: z.number().min(0).optional(),
        expiresAt: isoDate.nullable().optional(),
        neverExpires: z.boolean().optional(),
        useWithinDaysOpened: z.number().int().positive().nullable().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ itemId, ...input }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const item = await prisma.inventoryItem.findFirst({
          where: { id: itemId, householdId: household.id },
          select: {
            name: true,
            category: true,
            location: true,
            quantity: true,
            unit: true,
            lowStockThreshold: true,
            expiresAt: true,
            shelfLifeDays: true,
            useWithinDaysOpened: true,
          },
        });
        if (!item) return itemNotFound();
        const pick = <T>(value: T | undefined, current: T) => (value === undefined ? current : value);
        // The whole form, as the edit dialog posts it: today's values for
        // every field the assistant didn't name. A new date lifts "doesn't
        // expire", as a date set in the bulk bar does. Like the dialog, the
        // unnamed fields are what was just read, so a +/- tap landing in the
        // few milliseconds between this read and the write is overwritten;
        // the dialog's own window is however long it stays open.
        const neverExpires = input.neverExpires ?? (input.expiresAt ? false : item.shelfLifeDays === -1);
        const result = await updateInventoryItemAction(
          {},
          toFormData({
            itemId,
            name: pick(input.name, item.name),
            category: pick(input.category, item.category),
            location: pick(input.location, item.location) ?? "",
            quantity: pick(input.quantity, item.quantity),
            unit: pick(input.unit, item.unit),
            lowStockThreshold: pick(input.lowStockThreshold, item.lowStockThreshold),
            expiresAt: pick(input.expiresAt, dayKey(item.expiresAt)) ?? "",
            neverExpires,
            useWithinDaysOpened: pick(input.useWithinDaysOpened, item.useWithinDaysOpened) ?? "",
          }),
        );
        return fromActionResult(result, { ok: true, autoAddedToShoppingList: result.autoAdded ?? [] });
      }),
  );

  server.registerTool(
    "add_inventory_items",
    {
      title: "Add several pantry items",
      description:
        "Adds up to 300 new items to the pantry at once, e.g. after unpacking the shopping. Names the pantry already has (ignoring case) are skipped, not duplicated: use set_inventory_quantities or adjust_inventory_quantity for those. An optional category and location apply to the whole batch; without a batch category each item uses its own, else one guessed from its name. A barcode on an item is remembered for lookup_barcode.",
      inputSchema: {
        items: z
          .array(
            z.object({
              name: z.string().min(1),
              quantity: z.number().min(0).optional(),
              unit: z.string().optional(),
              category: z.string().optional(),
              barcode: z.string().optional(),
            }),
          )
          .min(1)
          .max(300),
        category: z.string().optional(),
        location: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ items, category, location }) =>
      runTool(async () => {
        const result = await bulkCreateInventoryItemsAction(items, { category, location });
        return fromActionResult(result, { ok: true, added: result.added ?? 0, skippedAsAlreadyInPantry: result.skipped ?? 0 });
      }),
  );

  server.registerTool(
    "set_inventory_quantities",
    {
      title: "Set counted pantry quantities",
      description:
        "Takes stock: sets each listed pantry item's quantity to the amount just counted (in the item's own unit), replacing what was on record rather than adding to it. Up to 300 items; ids that aren't this household's items are skipped. Items that drop below their low-stock level can be added to the shopping list.",
      inputSchema: {
        updates: z.array(z.object({ itemId: z.string(), quantity: z.number().min(0) })).min(1).max(300),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ updates }) =>
      runTool(async () => {
        const result = await bulkSetInventoryQuantitiesAction(updates);
        return fromActionResult(result, {
          ok: true,
          updated: result.updated ?? 0,
          autoAddedToShoppingList: result.autoAdded ?? [],
        });
      }),
  );

  server.registerTool(
    "set_inventory_items_field",
    {
      title: "Set one field on many pantry items",
      description:
        "The inventory's bulk edit: sets one field to one value on every listed item (up to 1000), e.g. move a batch to location \"Freezer\" or re-file them under a category. field is one of category, location, unit, quantity, lowStockThreshold, expiresAt. value is a string or number; empty or null clears location and expiresAt (YYYY-MM-DD) and resets category to Uncategorized. A unit change skips items that hold stock or have unit conversions (`skipped` counts them).",
      inputSchema: {
        itemIds: z.array(z.string()).min(1),
        field: z.enum(bulkEditableFields),
        value: z.union([z.string(), z.number()]).nullable(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ itemIds, field, value }) =>
      runTool(async () => {
        const result = await bulkUpdateFieldAction(itemIds, field, value === null ? "" : String(value));
        return fromActionResult(result, {
          ok: true,
          updated: result.updated ?? 0,
          skipped: result.skipped ?? 0,
          autoAddedToShoppingList: result.autoAdded ?? [],
        });
      }),
  );

  server.registerTool(
    "add_inventory_items_to_shopping_list",
    {
      title: "Put pantry items on the shopping list",
      description:
        "Adds pantry items to the default shopping list without touching their stock (to buy more before running out). Items already pending on that list aren't added twice; `alreadyOnList` counts them.",
      inputSchema: { itemIds: z.array(z.string()).min(1).max(200) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ itemIds }) =>
      runTool(async () => {
        const result = await addInventoryItemsToShoppingListAction(itemIds);
        return fromActionResult(result, {
          ok: true,
          list: result.listName,
          added: result.added ?? 0,
          alreadyOnList: result.alreadyOnList ?? 0,
        });
      }),
  );

  server.registerTool(
    "mark_inventory_item_opened",
    {
      title: "Mark a pantry item as opened",
      description:
        "Starts an item's opened clock: its expiry date moves in to today plus its use-within-days-once-opened (useWithinDaysOpened, set with update_inventory_item), unless it already expires sooner. Refused when the item is already opened or has no use-within days set.",
      inputSchema: { itemId: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ itemId }) =>
      runTool(async () => {
        const result = await markItemOpenedAction(itemId);
        return fromActionResult(result, { ok: true, openedAt: dayKey(result.openedAt), expiresAt: dayKey(result.expiresAt) });
      }),
  );

  server.registerTool(
    "freeze_inventory_item",
    {
      title: "Freeze a pantry item",
      description:
        "Marks an item as frozen: its expiry date moves out to today plus its freezer keeping time, so it stops counting as expiring soon. Refused when it's already frozen or has no expiry date.",
      inputSchema: { itemId: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ itemId }) =>
      runTool(async () => {
        const result = await freezeItemAction(itemId);
        return fromActionResult(result, { ok: true, frozenAt: dayKey(result.frozenAt), expiresAt: dayKey(result.expiresAt) });
      }),
  );

  server.registerTool(
    "change_inventory_item_unit",
    {
      title: "Change a pantry item's unit",
      description:
        "Switches an item to another unit and converts everything measured in the old one: stock, low-stock level, stock history, unit conversions and chores that use it up. factor is how many new units one old unit is (from pcs to g where one piece weighs 400 g: factor 400; from g to kg: 0.001). The old unit is kept as a conversion.",
      inputSchema: { itemId: z.string(), unit: z.string().min(1), factor: z.number().positive() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ itemId, unit, factor }) =>
      runTool(async () => fromActionResult(await changeItemUnitAction({}, toFormData({ itemId, unit, factor })))),
  );

  server.registerTool(
    "save_inventory_unit_conversion",
    {
      title: "Save a unit conversion for a pantry item",
      description:
        "Teaches an item how another unit compares to its own, so recipes and the shopping list can convert: one fromUnit is factor of the item's unit (item in g, fromUnit \"cup\", factor 120: one cup is 120 g). Replaces the item's existing conversion for that unit; pass conversionId (from get_inventory_item) to edit a specific one.",
      inputSchema: {
        itemId: z.string(),
        fromUnit: z.string().min(1),
        factor: z.number().positive(),
        conversionId: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (input) => runTool(async () => fromActionResult(await saveUnitConversionAction({}, toFormData(input)))),
  );

  server.registerTool(
    "delete_inventory_unit_conversion",
    {
      title: "Delete a pantry item's unit conversion",
      description: "Removes one of an item's saved unit conversions (its id comes from get_inventory_item).",
      inputSchema: { conversionId: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    ({ conversionId }) => runTool(async () => fromActionResult(await deleteUnitConversionAction(conversionId))),
  );

  server.registerTool(
    "remove_inventory_item_alias",
    {
      title: "Forget another name for a pantry item",
      description:
        "Removes a learned alias (from get_inventory_item), so that name no longer matches the item when recipes or lists are matched to the pantry.",
      inputSchema: { aliasId: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    ({ aliasId }) => runTool(async () => fromActionResult(await removeItemAliasAction(aliasId))),
  );

  server.registerTool(
    "find_inventory_item_issues",
    {
      title: "Find pantry items to tidy up",
      description:
        "The item catalog's clean-up view: groups of items that are probably the same thing (each group's first member is the suggested one to keep; merge with merge_inventory_items or keep apart with dismiss_inventory_duplicates), items never stocked, and items recipes use in a unit they can't convert to (fix with save_inventory_unit_conversion). At most 200 of each.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const { rows, groups } = await loadCatalog(household.id);
        return toolOk({
          duplicateGroups: groups.slice(0, MAX_RESULTS).map((group) => ({
            members: group.members.map((m) => ({ id: m.id, name: m.name, quantity: m.quantity, unit: m.unit })),
          })),
          neverStocked: rows
            .filter((row) => row.neverStocked)
            .slice(0, MAX_RESULTS)
            .map((row) => ({ id: row.id, name: row.name })),
          unitProblems: rows
            .filter((row) => row.unitProblems.length > 0)
            .slice(0, MAX_RESULTS)
            .map((row) => ({ id: row.id, name: row.name, unit: row.unit, recipeUnitsWithoutConversion: row.unitProblems })),
        });
      }),
  );

  server.registerTool(
    "dismiss_inventory_duplicates",
    {
      title: "Mark pantry items as not duplicates",
      description:
        "Tells the catalog that these items (2 to 50) are different things, so they're never suggested as duplicates of each other again.",
      inputSchema: { itemIds: z.array(z.string()).min(2).max(50) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ itemIds }) => runTool(async () => fromActionResult(await dismissDuplicatesAction(itemIds))),
  );

  server.registerTool(
    "preview_inventory_merge",
    {
      title: "Preview merging pantry items",
      description:
        "Shows what merge_inventory_items would combine, without changing anything: the item to keep and each item to merge into it, with their stock, units, conversions and how many recipes, list rows, templates, prices and aliases would move. Show this to the user before merging.",
      inputSchema: { keeperId: z.string(), mergeIds: z.array(z.string()).min(1).max(10) },
      annotations: { readOnlyHint: true },
    },
    ({ keeperId, mergeIds }) =>
      runTool(async () => {
        const result = await previewMergeAction(keeperId, mergeIds);
        if ("error" in result) return toolError(result.error);
        return toolOk(result.preview);
      }),
  );

  server.registerTool(
    "merge_inventory_items",
    {
      title: "Merge pantry items",
      description:
        "Merges up to 10 items into the one kept: their stock is converted and added to it, recipes, shopping-list rows, templates, prices and aliases move to it, and the merged items are deleted. There is no undo, so confirm with the user first (preview_inventory_merge). When an item's unit can't be converted to the kept item's, give its factor: how many of the kept item's units one of its units is.",
      inputSchema: {
        keeperId: z.string(),
        merge: z.array(z.object({ id: z.string(), factor: z.number().positive().optional() })).min(1).max(10),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    (input) => runTool(async () => fromActionResult(await mergeInventoryItemsAction(input))),
  );

  server.registerTool(
    "lookup_barcode",
    {
      title: "Look up a barcode",
      description:
        "Finds what a product barcode (EAN/UPC digits) is: the household's pantry item it's linked to when there is one, otherwise a product name and category from Open Food Facts (either may be null when unknown).",
      inputSchema: { barcode: z.string().min(1) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ barcode }) =>
      runTool(async () => {
        const result = await findItemByBarcodeAction(barcode);
        if (result.kind === "error") return toolError(result.error);
        return toolOk(result);
      }),
  );

  server.registerTool(
    "link_barcode_to_inventory_item",
    {
      title: "Link a barcode to a pantry item",
      description:
        "Remembers a product barcode on a pantry item, so lookup_barcode and scans in the app find it. If another item had the code, it moves here. Optionally changes the stock by delta at the same time (1 for one put away).",
      inputSchema: { barcode: z.string().min(1), itemId: z.string(), delta: z.number().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ barcode, itemId, delta }) =>
      runTool(async () => {
        const result = await linkBarcodeAction(barcode, itemId, delta ?? 0);
        if (result.kind === "error") return toolError(result.error);
        return toolOk({ ok: true, item: result.kind === "applied" ? result.item : null });
      }),
  );
}
