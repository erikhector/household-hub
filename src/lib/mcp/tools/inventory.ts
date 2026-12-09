import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { dayKey } from "@/lib/mcp/context";
import { fromActionResult, runTool, toolError, toolOk } from "@/lib/mcp/result";
import {
  adjustQuantityAction,
  deleteInventoryItemAction,
  markItemEmptyAction,
  quickAddInventoryItemAction,
} from "@/app/dashboard/inventory/actions";

// MCP-1: pantry (inventory) tools. Writes reuse the inventory page's actions,
// so a change that takes an item below its low-stock level adds it to the
// shopping list exactly as a tap in the app would.

const MAX_RESULTS = 200;

export function registerInventoryTools(server: McpServer) {
  server.registerTool(
    "list_inventory",
    {
      title: "List pantry items",
      description:
        "Items in the household's pantry/inventory with quantity, unit, category, location, low-stock level and expiry date. Filter by a name search, category or location, or only those running low or out (below their low-stock level). At most 200 items; `total` counts all matches.",
      inputSchema: {
        search: z.string().optional(),
        category: z.string().optional(),
        location: z.string().optional(),
        lowStockOnly: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    ({ search, category, location, lowStockOnly }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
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
        };
        const [total, filtered] = await Promise.all([
          prisma.inventoryItem.count({ where }),
          prisma.inventoryItem.findMany({
            where,
            orderBy: { name: "asc" },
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
}
