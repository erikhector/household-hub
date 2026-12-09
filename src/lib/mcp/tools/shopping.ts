import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { callRedirecting, fromActionResult, runTool, toFormData, toolError, toolOk } from "@/lib/mcp/result";
import { smartAddShoppingListItemsAction } from "@/app/dashboard/shopping-list/smart-add-actions";
import { togglePurchasedAction } from "@/app/dashboard/shopping-list/purchase-actions";
import {
  deleteShoppingListItemAction,
  updateShoppingListItemAction,
} from "@/app/dashboard/shopping-list/item-actions";
import { createShoppingListAction } from "@/app/dashboard/shopping-list/list-actions";

// MCP-1: shopping-list tools. Writes go through the same Server Actions the
// list page calls, so smart add's matching to pantry items, the household's
// "count it on tick" setting and price history all behave as in the app.

/** The list an assistant means when it names none: the household's default
 * list, else its oldest active one (the page opens on the same). */
async function resolveListId(householdId: string, listId: string | undefined): Promise<string | null> {
  const list = await prisma.shoppingList.findFirst({
    where: listId
      ? { id: listId, householdId, status: "ACTIVE" }
      : { householdId, status: "ACTIVE" },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    select: { id: true },
  });
  return list?.id ?? null;
}

export function registerShoppingTools(server: McpServer) {
  server.registerTool(
    "list_shopping_lists",
    {
      title: "List shopping lists",
      description:
        "The household's active shopping lists with how many items are still to buy. Set includeDone to also list completed and archived ones.",
      inputSchema: { includeDone: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ includeDone }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const lists = await prisma.shoppingList.findMany({
          where: { householdId: household.id, ...(includeDone ? {} : { status: "ACTIVE" }) },
          orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
          select: {
            id: true,
            name: true,
            status: true,
            isDefault: true,
            _count: { select: { items: { where: { purchased: false } } } },
          },
        });
        return toolOk(
          lists.map((l) => ({ id: l.id, name: l.name, status: l.status, isDefault: l.isDefault, toBuy: l._count.items })),
        );
      }),
  );

  server.registerTool(
    "get_shopping_list",
    {
      title: "Get a shopping list",
      description:
        "The items on a shopping list (the default list when listId is left out): name, quantity, unit, note, urgent, and whether it's ticked off.",
      inputSchema: { listId: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ listId }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const list = await prisma.shoppingList.findFirst({
          where: listId ? { id: listId, householdId: household.id } : { householdId: household.id, status: "ACTIVE" },
          orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
          select: {
            id: true,
            name: true,
            status: true,
            items: {
              orderBy: { createdAt: "asc" },
              select: {
                id: true,
                name: true,
                quantity: true,
                unit: true,
                note: true,
                urgent: true,
                purchased: true,
                estimatedPrice: true,
                inventoryItemId: true,
              },
            },
          },
        });
        if (!list) return toolError("No such shopping list.");
        return toolOk(list);
      }),
  );

  server.registerTool(
    "add_shopping_list_items",
    {
      title: "Add items to a shopping list",
      description:
        "Adds items to a shopping list (the default list when listId is left out), like the list's add box: an item already on the list is topped up instead of repeated, and names are matched to pantry items.",
      inputSchema: {
        listId: z.string().optional(),
        items: z
          .array(
            z.object({
              name: z.string().min(1),
              quantity: z.number().positive().optional(),
              unit: z.string().optional(),
            }),
          )
          .min(1)
          .max(50),
      },
    },
    ({ listId, items }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const id = await resolveListId(household.id, listId);
        if (!id) return toolError("No active shopping list found. Create one first.");
        const result = await smartAddShoppingListItemsAction(
          id,
          items.map((item) => ({ name: item.name, quantity: item.quantity ?? 1, unit: item.unit })),
        );
        return fromActionResult(result, {
          listId: id,
          addedIds: result.addedIds ?? [],
          alreadyOnList: result.alreadyOnList ?? [],
          toppedUp: result.toppedUp ?? [],
        });
      }),
  );

  server.registerTool(
    "set_shopping_item_purchased",
    {
      title: "Tick or untick a shopping-list item",
      description:
        "Marks a shopping-list item bought (purchased: true) or not bought. Like ticking it in the app, this can update the pantry depending on the household's settings.",
      inputSchema: { itemId: z.string(), purchased: z.boolean() },
    },
    ({ itemId, purchased }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const item = await prisma.shoppingListItem.findFirst({
          where: { id: itemId, shoppingList: { householdId: household.id } },
          select: { purchased: true },
        });
        if (!item) return toolError("No such shopping-list item.");
        // The action toggles; only call it when the state has to change, so
        // repeating the request is harmless.
        if (item.purchased === purchased) return toolOk({ ok: true, purchased });
        const result = await togglePurchasedAction(itemId);
        return fromActionResult(result, { ok: true, purchased, autoAdded: result.autoAdded ?? [] });
      }),
  );

  server.registerTool(
    "update_shopping_list_item",
    {
      title: "Edit a shopping-list item",
      description: "Changes a shopping-list item's name, quantity, unit, note or urgent flag. Fields left out keep their value.",
      inputSchema: {
        itemId: z.string(),
        name: z.string().optional(),
        quantity: z.number().positive().optional(),
        unit: z.string().optional(),
        note: z.string().optional(),
        urgent: z.boolean().optional(),
      },
    },
    ({ itemId, ...changes }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const item = await prisma.shoppingListItem.findFirst({
          where: { id: itemId, shoppingList: { householdId: household.id } },
          select: { name: true, quantity: true, unit: true, note: true, urgent: true },
        });
        if (!item) return toolError("No such shopping-list item.");
        const result = await updateShoppingListItemAction(itemId, {
          name: changes.name ?? item.name,
          quantity: changes.quantity ?? item.quantity,
          unit: changes.unit ?? item.unit,
          note: changes.note ?? item.note ?? undefined,
          urgent: changes.urgent ?? item.urgent,
        });
        return fromActionResult(result);
      }),
  );

  server.registerTool(
    "delete_shopping_list_item",
    {
      title: "Remove a shopping-list item",
      description: "Removes an item from its shopping list.",
      inputSchema: { itemId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ itemId }) => runTool(async () => fromActionResult(await deleteShoppingListItemAction(itemId))),
  );

  server.registerTool(
    "create_shopping_list",
    {
      title: "Create a shopping list",
      description: "Creates a new, empty shopping list and returns its id.",
      inputSchema: { name: z.string().min(1).max(120) },
    },
    ({ name }) =>
      runTool(async () => {
        const { result, redirectTo } = await callRedirecting(() =>
          createShoppingListAction({}, toFormData({ name, start: "blank" })),
        );
        if (result?.error) return toolError(result.error);
        // On success the action redirects to the new list's page.
        const id = redirectTo?.match(/\/dashboard\/shopping-list\/([^/?#]+)/)?.[1];
        return toolOk({ ok: true, id: id ?? null, name: name.trim() });
      }),
  );
}
