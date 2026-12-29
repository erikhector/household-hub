import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requireHousehold } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import {
  callRedirecting,
  fromActionResult,
  runTool,
  thrownErrorMessage,
  toFormData,
  toolError,
  toolOk,
} from "@/lib/mcp/result";
import { smartAddShoppingListItemsAction } from "@/app/dashboard/shopping-list/smart-add-actions";
import { putAwayItemsAction, togglePurchasedAction } from "@/app/dashboard/shopping-list/purchase-actions";
import {
  createInventoryItemFromShoppingListItemAction,
  deleteShoppingListItemAction,
  linkShoppingListItemAction,
  moveShoppingListItemAction,
  setShoppingListItemCategoryAction,
  unlinkShoppingListItemAction,
  updateShoppingListItemAction,
  updateShoppingListItemPriceAction,
} from "@/app/dashboard/shopping-list/item-actions";
import {
  announceGoingShoppingAction,
  archiveShoppingListAction,
  completeShoppingListAction,
  createShoppingListAction,
  deleteShoppingListAction,
  generateFromLowStockAction,
  renameShoppingListAction,
  unarchiveShoppingListAction,
  uncompleteShoppingListAction,
} from "@/app/dashboard/shopping-list/list-actions";
import {
  deleteShoppingListTemplateAction,
  saveAsTemplateAction,
} from "@/app/dashboard/shopping-list/template-actions";
import {
  addRepurchaseSuggestionAction,
  dismissRepurchaseSuggestionAction,
} from "@/app/dashboard/shopping-list/repurchase-actions";
import { createShareLinkAction, revokeShareLinkAction } from "@/app/dashboard/shopping-list/share-actions";
import { applyReceiptScanAction, registerReceiptAction } from "@/app/dashboard/shopping-list/receipt-actions";
import { loadRepurchaseSuggestions } from "@/lib/inventory/repurchase-suggestions";
import { HOUSEHOLD_BASE_CURRENCY } from "@/lib/currency";
import { dayKey } from "@/lib/mcp/context";
import { locales } from "@/lib/i18n/locales";
import { getDictionaryForLocale } from "@/lib/i18n/dictionaries";
import { format } from "@/lib/i18n/format";

// MCP-1: shopping-list tools. Writes go through the same Server Actions the
// list page calls, so smart add's matching to pantry items, the household's
// "count it on tick" setting and price history all behave as in the app.
//
// MCP-3: the rest of what the list pages can do — a list's lifecycle
// (rename, complete and reopen, archive, delete, "going shopping", low
// stock), put-away, item moves, prices, categories and pantry links,
// templates, repurchase suggestions, share links and typed-in receipts.
// Left out on purpose, as UI-only: the receipt photo itself (it's read on
// the device; an assistant passes the lines it read instead), dragging
// store sections into order, the −/+ stepper (update_shopping_list_item
// sets the amount) and the toasts' short-lived Undo actions other than
// reopening a completed list, which an assistant has a real use for.

/** The household's list with this id, any status, or null. */
async function findList(householdId: string, listId: string) {
  return prisma.shoppingList.findFirst({
    where: { id: listId, householdId },
    select: { id: true, name: true, status: true, completedAt: true },
  });
}

const NO_SUCH_LIST = "No such shopping list. Use list_shopping_lists (includeDone: true for finished ones) to find its id.";
const LIST_ARCHIVED = "That list is archived. Unarchive it first with set_shopping_list_archived.";
const LIST_NOT_ACTIVE =
  "That list isn't active. Reopen or unarchive it first, or leave listId out for the default list.";
const NO_SUCH_ITEM = "No such shopping-list item.";
const NO_ACTIVE_LIST = "No active shopping list found. Create one first.";

/** The list an assistant means when it names none: the household's default
 * list, else its oldest active one (the page opens on the same). A named
 * list must be active; a finished or archived one gets its own error, so
 * the assistant isn't told a list it can see doesn't exist. */
async function resolveListId(
  householdId: string,
  listId: string | undefined,
): Promise<{ id: string } | { error: string }> {
  if (listId) {
    const list = await findList(householdId, listId);
    if (!list) return { error: NO_SUCH_LIST };
    if (list.status !== "ACTIVE") return { error: LIST_NOT_ACTIVE };
    return { id: list.id };
  }
  const list = await prisma.shoppingList.findFirst({
    where: { householdId, status: "ACTIVE" },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    select: { id: true },
  });
  return list ? { id: list.id } : { error: NO_ACTIVE_LIST };
}

// How far a Groceries expense's creation may sit from its list's
// completedAt and still count as that completion's: both are written in
// the same database transaction, so in practice they're milliseconds apart.
const COMPLETION_EXPENSE_WINDOW_MS = 60 * 1000;

/**
 * Whether `transactionId` is the expense completing `list` logged, and if
 * not, why. Nothing links the two in the schema (a
 * `Transaction.shoppingListId` would be the real fix), so it's matched the
 * way completeShoppingListAction wrote it: this household's EXPENSE, in the
 * household's shopping expense category, created with the list's
 * completion, described as `From "<list name>"` in one of the app's
 * languages. Another list of the same name completed in the same window
 * makes it ambiguous, and that's refused too. Keeps reopen_shopping_list
 * from deleting any other transaction an assistant passes it, including a
 * second list's expense from the same minute.
 */
async function completionExpenseCheck(
  householdId: string,
  list: { id: string; name: string; completedAt: Date | null },
  transactionId: string,
): Promise<"ok" | "notThisList" | "ambiguous"> {
  if (!list.completedAt) return "notThisList";
  const [household, transaction] = await Promise.all([
    prisma.household.findUnique({ where: { id: householdId }, select: { shoppingExpenseCategoryId: true } }),
    prisma.transaction.findFirst({
      where: { id: transactionId, householdId, type: "EXPENSE" },
      select: { categoryId: true, createdAt: true, description: true },
    }),
  ]);
  if (!transaction || !household?.shoppingExpenseCategoryId) return "notThisList";
  if (transaction.categoryId !== household.shoppingExpenseCategoryId) return "notThisList";
  const createdAt = transaction.createdAt.getTime();
  if (Math.abs(createdAt - list.completedAt.getTime()) > COMPLETION_EXPENSE_WINDOW_MS) return "notThisList";
  // The completer's language decided the wording, so any language's counts.
  const descriptions = locales.map((locale) =>
    format(getDictionaryForLocale(locale).shoppingList.expenseDescription, { name: list.name }),
  );
  if (!transaction.description || !descriptions.includes(transaction.description)) return "notThisList";
  const twins = await prisma.shoppingList.count({
    where: {
      householdId,
      id: { not: list.id },
      name: list.name,
      completedAt: {
        gte: new Date(createdAt - COMPLETION_EXPENSE_WINDOW_MS),
        lte: new Date(createdAt + COMPLETION_EXPENSE_WINDOW_MS),
      },
    },
  });
  return twins > 0 ? "ambiguous" : "ok";
}

/**
 * Which of `itemIds` aren't rows complete_shopping_list could have carried
 * over: those are moved to the household's active default list, so any id
 * not on that list (a row on another list, another household's, a typo) is
 * refused rather than handed to the action, which would pull it off
 * whatever list of the household it's on. A row on the default list that
 * someone has since bought is allowed through: the action leaves it there,
 * as the toast's Undo does.
 */
async function foreignCarriedIds(householdId: string, itemIds: string[]): Promise<string[]> {
  const unique = [...new Set(itemIds)];
  const rows = await prisma.shoppingListItem.findMany({
    where: { id: { in: unique }, shoppingList: { householdId, status: "ACTIVE", isDefault: true } },
    select: { id: true },
  });
  const found = new Set(rows.map((row) => row.id));
  return unique.filter((id) => !found.has(id));
}

// register_receipt's retry guard: a completed list this recent with the
// same lines and total is taken to be the same receipt sent again.
const RECEIPT_DUPLICATE_WINDOW_MS = 5 * 60 * 1000;

type ReceiptLine = { name: string; quantity: number; price: number };

/**
 * A receipt list registered in the last few minutes with exactly these
 * lines (names and quantities), the same total when it's in the base
 * currency (what the rows store), the same list name when one was given,
 * and the same store when one was given and a line was priced into the
 * pantry (the only place the store is kept). Null when there's none.
 */
async function findRecentReceiptList(
  householdId: string,
  input: { listName?: string; currency: string; store?: string; items: ReceiptLine[] },
): Promise<string | null> {
  const since = new Date(Date.now() - RECEIPT_DUPLICATE_WINDOW_MS);
  const listName = input.listName?.trim();
  const candidates = await prisma.shoppingList.findMany({
    where: { householdId, status: "COMPLETED", completedAt: { gte: since }, ...(listName ? { name: listName } : {}) },
    orderBy: { completedAt: "desc" },
    select: {
      id: true,
      items: { select: { name: true, quantity: true, estimatedPrice: true, purchased: true, inventoryItemId: true } },
    },
  });
  const key = (line: { name: string; quantity: number }) => `${line.name.trim().toLowerCase()}|${line.quantity}`;
  const wanted = input.items.map(key).sort().join("\n");
  const wantedTotal = input.items.reduce((sum, line) => sum + line.price, 0);
  const sameCurrency = input.currency.toUpperCase() === HOUSEHOLD_BASE_CURRENCY;
  const store = input.store?.trim();
  for (const candidate of candidates) {
    if (candidate.items.some((row) => !row.purchased)) continue;
    if (candidate.items.map(key).sort().join("\n") !== wanted) continue;
    const total = candidate.items.reduce((sum, row) => sum + (row.estimatedPrice ?? 0), 0);
    if (sameCurrency && Math.abs(total - wantedTotal) > 0.005) continue;
    const linked = candidate.items.flatMap((row) => (row.inventoryItemId ? [row.inventoryItemId] : []));
    if (store && linked.length > 0) {
      const priced = await prisma.priceHistory.count({
        where: { inventoryItemId: { in: linked }, inventoryItem: { householdId }, store, date: { gte: since } },
      });
      if (priced === 0) continue;
    }
    return candidate.id;
  }
  return null;
}

type TickResult = { itemId: string } & (
  | { status: "changed" | "unchanged" }
  | { status: "failed"; message: string }
);

/**
 * GAP-102: sets several rows to `purchased`, one at a time through the
 * list's own toggle, and says what happened to each, so one bad id doesn't
 * hide what was done. The query up front only finds the unknown ids: the
 * action flips whatever the row holds when it runs, so each row's state is
 * read again right before its own toggle. A state read before the loop could
 * untick a row another member ticked meanwhile. The short gap that's left,
 * between the re-read and the action's own read, is why the tool's
 * description warns against resending a call that hasn't answered.
 * replayTickAction does the same for one row, but answers `{}` for a skipped
 * and a missing row alike.
 */
async function setItemsPurchased(householdId: string, itemIds: string[], purchased: boolean) {
  const unique = [...new Set(itemIds)];
  const known = new Set(
    (
      await prisma.shoppingListItem.findMany({
        where: { id: { in: unique }, shoppingList: { householdId } },
        select: { id: true },
      })
    ).map((row) => row.id),
  );
  const results: TickResult[] = [];
  const autoAdded: NonNullable<Awaited<ReturnType<typeof togglePurchasedAction>>["autoAdded"]> = [];
  for (const itemId of unique) {
    if (!known.has(itemId)) {
      results.push({ itemId, status: "failed", message: NO_SUCH_ITEM });
      continue;
    }
    // Caught per row: a throw here must not lose the answer for the rows
    // already done.
    try {
      const row = await prisma.shoppingListItem.findFirst({
        where: { id: itemId, shoppingList: { householdId } },
        select: { purchased: true },
      });
      if (!row) {
        results.push({ itemId, status: "failed", message: NO_SUCH_ITEM });
        continue;
      }
      if (row.purchased === purchased) {
        results.push({ itemId, status: "unchanged" });
        continue;
      }
      const result = await togglePurchasedAction(itemId);
      if (result.error) {
        results.push({ itemId, status: "failed", message: result.error });
        continue;
      }
      results.push({ itemId, status: "changed" });
      autoAdded.push(...(result.autoAdded ?? []));
    } catch (error) {
      results.push({ itemId, status: "failed", message: thrownErrorMessage(error) });
    }
  }
  return { results, autoAdded };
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
        "The items on a shopping list (the default list when listId is left out): name, quantity, unit, note, urgent, estimated price, whether it's ticked off (purchased), and whether a ticked row still awaits put-away into the pantry (awaitingPutAway). inventoryItemId and category are the linked pantry item's; null means the row isn't linked yet. Also the list's active share link, if any.",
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
                putAwayAt: true,
                inventoryItem: { select: { category: true } },
              },
            },
            shareLinks: { where: { revokedAt: null }, select: { id: true }, take: 1 },
          },
        });
        if (!list) return toolError("No such shopping list.");
        const { items, shareLinks, ...rest } = list;
        return toolOk({
          ...rest,
          hasShareLink: shareLinks.length > 0,
          items: items.map(({ putAwayAt, inventoryItem, ...item }) => ({
            ...item,
            category: inventoryItem?.category ?? null,
            awaitingPutAway: item.purchased && putAwayAt === null,
          })),
        });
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
        const target = await resolveListId(household.id, listId);
        if ("error" in target) return toolError(target.error);
        const { id } = target;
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
    "set_shopping_items_purchased",
    {
      title: "Tick or untick several shopping-list items",
      description:
        "Marks several shopping-list items bought (purchased: true) or not bought in one call, each exactly as set_shopping_item_purchased would. Answers per item: changed, unchanged (it already was) or failed with a message; a failed item doesn't stop the others. Once the call has answered, repeating it is safe; if it timed out, it may still be running, so check get_shopping_list before sending it again.",
      inputSchema: { itemIds: z.array(z.string()).min(1).max(100), purchased: z.boolean() },
    },
    ({ itemIds, purchased }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const { results, autoAdded } = await setItemsPurchased(household.id, itemIds, purchased);
        return toolOk({ ok: results.every((row) => row.status !== "failed"), purchased, results, autoAdded });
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
      description:
        'Creates a new shopping list and returns its id. Empty by default; or start it from a saved template (templateId, from list_shopping_list_templates; the name defaults to the template\'s) or as a copy of another list (copyFromListId, from list_shopping_lists; copyItems "unbought" copies only what\'s still to buy, the default, "all" every row). Copied rows start unticked.',
      inputSchema: {
        name: z.string().max(120).optional(),
        templateId: z.string().optional(),
        copyFromListId: z.string().optional(),
        copyItems: z.enum(["unbought", "all"]).optional(),
      },
    },
    ({ name, templateId, copyFromListId, copyItems }) =>
      runTool(async () => {
        if (templateId && copyFromListId) return toolError("Give templateId or copyFromListId, not both.");
        // The New list sheet's own "start" values (createShoppingListAction).
        const start = templateId ? `template:${templateId}` : copyFromListId ? `list:${copyFromListId}` : "blank";
        const { result, redirectTo } = await callRedirecting(() =>
          createShoppingListAction({}, toFormData({ name, start, items: copyFromListId ? copyItems : undefined })),
        );
        if (result?.error) return toolError(result.error);
        // On success the action redirects to the new list's page.
        const id = redirectTo?.match(/\/dashboard\/shopping-list\/([^/?#]+)/)?.[1] ?? null;
        const { household } = await requireHousehold();
        const created = id
          ? await prisma.shoppingList.findFirst({
              where: { id, householdId: household.id },
              select: { name: true, _count: { select: { items: true } } },
            })
          : null;
        return toolOk({ ok: true, id, name: created?.name ?? name?.trim() ?? null, items: created?._count.items ?? 0 });
      }),
  );

  registerListLifecycleTools(server);
  registerItemTools(server);
  registerTemplateTools(server);
  registerExtraTools(server);
}

// MCP-3: a list's lifecycle (list-actions.ts) and put-away (purchase-actions.ts).
function registerListLifecycleTools(server: McpServer) {
  server.registerTool(
    "rename_shopping_list",
    {
      title: "Rename a shopping list",
      description: "Renames a shopping list (any status). listId from list_shopping_lists.",
      inputSchema: { listId: z.string(), name: z.string().min(1).max(120) },
    },
    ({ listId, name }) =>
      runTool(async () => fromActionResult(await renameShoppingListAction({}, toFormData({ listId, name })))),
  );

  server.registerTool(
    "complete_shopping_list",
    {
      title: "Finish a shopping trip",
      description:
        '"Done shopping": marks an active list completed and logs a Groceries expense in the budget for the estimated prices of its ticked (purchased) rows. amount replaces that sum with the real total; amount null logs no expense. carryOverUnbought moves the rows nobody bought to the household\'s default list. Rows ticked but still awaiting put-away keep waiting (see put_away_shopping_items). Returns transactionId and carriedOver, which reopen_shopping_list takes to undo this.',
      inputSchema: {
        listId: z.string(),
        amount: z.number().positive().nullable().optional(),
        carryOverUnbought: z.boolean().optional(),
      },
    },
    ({ listId, amount, carryOverUnbought }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const list = await findList(household.id, listId);
        if (!list) return toolError(NO_SUCH_LIST);
        // Checked here too, so an archived list gets its own message.
        if (list.status === "COMPLETED") return toolOk({ ok: true, alreadyCompleted: true });
        if (list.status !== "ACTIVE") return toolError(LIST_ARCHIVED);
        const result = await completeShoppingListAction(list.id, amount, carryOverUnbought);
        // Someone else completed it since the check above.
        if (result.alreadyCompleted) return toolOk({ ok: true, alreadyCompleted: true });
        return fromActionResult(result, {
          ok: true,
          transactionId: result.transactionId ?? null,
          expenseLogged: result.expenseLoggedMessage ?? null,
          carriedOver: result.carriedOver ?? null,
          unlinkedNotice: result.unresolvedNotice ?? null,
        });
      }),
  );

  server.registerTool(
    "reopen_shopping_list",
    {
      title: "Reopen a completed shopping list",
      description:
        'Puts a completed list back to active, like the Undo after "Done shopping". Pass the transactionId complete_shopping_list returned to also remove the Groceries expense it logged, and its carriedOver.itemIds as carriedItemIds to bring back the rows it moved (only those still unbought come back). Leave them out to keep the expense and the moved rows. Nothing changes, with an error, when transactionId isn\'t the shopping expense logged when this list was completed (or can\'t be told apart from another same-named list completed at the same moment), or when a carriedItemIds entry isn\'t a row on the household\'s default list; delete other transactions with the budget tools.',
      inputSchema: {
        listId: z.string(),
        transactionId: z.string().optional(),
        carriedItemIds: z.array(z.string()).max(300).optional(),
      },
      annotations: { destructiveHint: true },
    },
    ({ listId, transactionId, carriedItemIds }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const list = await findList(household.id, listId);
        if (!list) return toolError(NO_SUCH_LIST);
        if (list.status === "ARCHIVED") return toolError(LIST_ARCHIVED);
        // The action deletes whatever household expense id it's handed (the
        // toast only ever passes its own); an assistant's id is checked first.
        if (list.status === "COMPLETED" && transactionId) {
          const check = await completionExpenseCheck(household.id, list, transactionId);
          if (check === "notThisList") {
            return toolError(
              "That transactionId isn't the shopping expense logged when this list was completed. Leave it out to reopen the list and keep the expense.",
            );
          }
          if (check === "ambiguous") {
            return toolError(
              "Another list with the same name was completed at the same moment, so that expense can't safely be matched to this list. Reopen without transactionId, then ask the user which expense to delete.",
            );
          }
        }
        // Likewise the carried rows: the action moves any household row it's
        // handed back to this list.
        if (list.status === "COMPLETED" && carriedItemIds && carriedItemIds.length > 0) {
          const foreign = await foreignCarriedIds(household.id, carriedItemIds);
          if (foreign.length > 0) {
            return toolError(
              `These carriedItemIds aren't rows on the household's default list, where completing carries rows to: ${foreign.join(", ")}. Pass only the carriedOver.itemIds complete_shopping_list returned.`,
            );
          }
        }
        return fromActionResult(await uncompleteShoppingListAction(list.id, transactionId, carriedItemIds), {
          ok: true,
          status: "ACTIVE",
        });
      }),
  );

  server.registerTool(
    "set_shopping_list_archived",
    {
      title: "Archive or unarchive a shopping list",
      description:
        "Archives a list (archived: true), hiding it from the active lists, or brings an archived one back as active (archived: false). Archiving the default list means a fresh default is started when something is next added automatically.",
      inputSchema: { listId: z.string(), archived: z.boolean() },
    },
    ({ listId, archived }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const list = await findList(household.id, listId);
        if (!list) return toolError(NO_SUCH_LIST);
        // State-setter: only call the action when the state must change.
        if (archived) {
          if (list.status === "ARCHIVED") return toolOk({ ok: true, status: "ARCHIVED" });
          return fromActionResult(await archiveShoppingListAction(list.id), { ok: true, status: "ARCHIVED" });
        }
        if (list.status !== "ARCHIVED") return toolOk({ ok: true, status: list.status });
        return fromActionResult(await unarchiveShoppingListAction(list.id), { ok: true, status: "ACTIVE" });
      }),
  );

  server.registerTool(
    "delete_shopping_list",
    {
      title: "Delete a shopping list",
      description:
        "Deletes a shopping list and every row on it, for good. set_shopping_list_archived keeps its history instead. Confirm with the user first.",
      inputSchema: { listId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ listId }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const list = await findList(household.id, listId);
        if (!list) return toolError(NO_SUCH_LIST);
        // Ends on a redirect to the lists page once it has deleted.
        const { result } = await callRedirecting(() => deleteShoppingListAction(list.id));
        if (result?.error) return toolError(result.error);
        return toolOk({ ok: true, deleted: list.name });
      }),
  );

  server.registerTool(
    "announce_going_shopping",
    {
      title: "Tell the household you're going shopping",
      description:
        "Sends the other household members a push notification that the user is heading out with this active list, so they can add what's missing. A repeat within half an hour sends nothing. told: false means there's no one else in the household.",
      inputSchema: { listId: z.string() },
    },
    ({ listId }) =>
      runTool(async () => {
        const result = await announceGoingShoppingAction(listId);
        return fromActionResult(result, { ok: true, told: result.told ?? false });
      }),
  );

  server.registerTool(
    "add_low_stock_to_shopping_list",
    {
      title: "Add everything that's low in the pantry",
      description:
        "Adds every pantry item at or below its low-stock threshold to an active list (the default list when listId is left out), enough to reach the threshold. Items already on the list, or bought and not yet put away, are skipped. Returns how many rows were added.",
      inputSchema: { listId: z.string().optional() },
    },
    ({ listId }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const target = await resolveListId(household.id, listId);
        if ("error" in target) return toolError(target.error);
        const { id } = target;
        const result = await generateFromLowStockAction(id);
        return fromActionResult(result, { ok: true, listId: id, added: result.added ?? 0 });
      }),
  );

  server.registerTool(
    "put_away_shopping_items",
    {
      title: "Put bought items away in the pantry",
      description:
        'The put-away step after a trip: counts ticked rows into the pantry (stock, price history, expiry, location). The rows are those get_shopping_list shows with awaitingPutAway: true, on an active or completed list. Leave items out to put all of them away at their listed amounts, or give per row: quantity (what actually came home), expiresAt (YYYY-MM-DD), location, notBought (un-ticks it instead), perUnit (how many of the pantry item\'s unit one of the row\'s unit is, when the units don\'t convert), and for an unlinked row link {kind: "new"} to add it to the pantry or {kind: "existing", inventoryItemId} to count it as that pantry item. Rows whose unit couldn\'t be converted come back in uncounted, still waiting: ask the user for perUnit.',
      inputSchema: {
        listId: z.string(),
        items: z
          .array(
            z.object({
              itemId: z.string(),
              quantity: z.number().positive().optional(),
              expiresAt: z.string().optional(),
              location: z.string().max(120).optional(),
              notBought: z.boolean().optional(),
              perUnit: z.number().positive().optional(),
              link: z
                .discriminatedUnion("kind", [
                  z.object({ kind: z.literal("new") }),
                  z.object({ kind: z.literal("existing"), inventoryItemId: z.string() }),
                ])
                .optional(),
            }),
          )
          .min(1)
          .max(300)
          .optional(),
      },
    },
    ({ listId, items }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        let entries = items;
        if (!entries) {
          // "All done": every row still waiting, at its listed amount.
          const waiting = await prisma.shoppingListItem.findMany({
            where: { shoppingListId: listId, shoppingList: { householdId: household.id }, purchased: true, putAwayAt: null },
            select: { id: true },
          });
          if (waiting.length === 0) return toolOk({ ok: true, putAway: 0, notBought: 0, uncounted: [] });
          entries = waiting.map((row) => ({ itemId: row.id }));
        }
        const result = await putAwayItemsAction(listId, entries);
        return fromActionResult(result, {
          ok: true,
          putAway: result.putAway ?? 0,
          notBought: result.notBought ?? 0,
          uncounted: result.uncounted ?? [],
          autoAdded: result.autoAdded ?? [],
        });
      }),
  );
}

// MCP-3: one row's price, category, list and pantry link (item-actions.ts).
function registerItemTools(server: McpServer) {
  server.registerTool(
    "set_shopping_item_price",
    {
      title: "Set a shopping-list item's price",
      description:
        "Sets the estimated price of a whole shopping-list row (the line, not per unit) in the household's currency. Completing the list sums these into the Groceries expense. itemId from get_shopping_list.",
      inputSchema: { itemId: z.string(), price: z.number().min(0) },
    },
    ({ itemId, price }) => runTool(async () => fromActionResult(await updateShoppingListItemPriceAction(itemId, price))),
  );

  server.registerTool(
    "set_shopping_item_category",
    {
      title: "Change a shopping-list item's category",
      description:
        "Re-files the pantry item a shopping-list row is linked to under another category (the store section it's grouped under); later adds of the same name follow it. Blank means uncategorized. The row must be linked to a pantry item first (link_shopping_item_to_pantry or create_pantry_item_from_shopping_item).",
      inputSchema: { itemId: z.string(), category: z.string().max(60) },
    },
    ({ itemId, category }) =>
      runTool(async () => fromActionResult(await setShoppingListItemCategoryAction(itemId, category))),
  );

  server.registerTool(
    "move_shopping_list_item",
    {
      title: "Move an item to another list",
      description:
        "Moves an unbought row to another active shopping list (targetListId from list_shopping_lists), keeping its note, price and urgency. If the same pantry item is already on the target list, its amount is added to that row instead and merged is set; moving back then won't split them again.",
      inputSchema: { itemId: z.string(), targetListId: z.string() },
    },
    ({ itemId, targetListId }) =>
      runTool(async () => {
        const result = await moveShoppingListItemAction(itemId, targetListId);
        return fromActionResult(result, {
          ok: true,
          fromListId: result.sourceListId ?? null,
          toListName: result.listName ?? null,
          merged: result.merged ? { intoItemId: result.merged.targetItemId, quantity: result.merged.quantity } : null,
        });
      }),
  );

  server.registerTool(
    "link_shopping_item_to_pantry",
    {
      title: "Link a shopping-list item to a pantry item",
      description:
        "Links a shopping-list row (itemId from get_shopping_list) to an existing pantry item (inventoryItemId from list_inventory), so buying it counts into that item's stock. The household learns the row's name as another name for the item.",
      inputSchema: { itemId: z.string(), inventoryItemId: z.string() },
    },
    ({ itemId, inventoryItemId }) =>
      runTool(async () => fromActionResult(await linkShoppingListItemAction(itemId, inventoryItemId))),
  );

  server.registerTool(
    "create_pantry_item_from_shopping_item",
    {
      title: "Add a shopping-list item to the pantry",
      description:
        "Creates a new pantry item from an unlinked shopping-list row's name and unit (inventoryItemId null in get_shopping_list), at quantity 0, and links the row to it. category is guessed from the name when left out. For a row that should count as an item the pantry already has, use link_shopping_item_to_pantry instead.",
      inputSchema: { itemId: z.string(), category: z.string().max(60).optional() },
    },
    ({ itemId, category }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const item = await prisma.shoppingListItem.findFirst({
          where: { id: itemId, shoppingList: { householdId: household.id } },
          select: { inventoryItemId: true },
        });
        if (!item) return toolError("No such shopping-list item.");
        // The UI only offers this for an unlinked row; on a linked one it
        // would make a second pantry item of the same name.
        if (item.inventoryItemId) {
          return toolError(
            "That row is already linked to a pantry item. Use unlink_shopping_item_from_pantry first, or link_shopping_item_to_pantry to relink it.",
          );
        }
        return fromActionResult(await createInventoryItemFromShoppingListItemAction(itemId, category ?? ""));
      }),
  );

  server.registerTool(
    "unlink_shopping_item_from_pantry",
    {
      title: "Unlink a shopping-list item from the pantry",
      description: "Removes a shopping-list row's pantry link, for a row linked to the wrong item. The pantry item itself is kept.",
      inputSchema: { itemId: z.string() },
    },
    ({ itemId }) => runTool(async () => fromActionResult(await unlinkShoppingListItemAction(itemId))),
  );
}

// MCP-3: saved list templates (template-actions.ts). Starting a list from
// one is create_shopping_list's templateId.
function registerTemplateTools(server: McpServer) {
  server.registerTool(
    "list_shopping_list_templates",
    {
      title: "List shopping-list templates",
      description:
        "The household's saved shopping-list templates with their items. Start a list from one with create_shopping_list's templateId.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const templates = await prisma.shoppingListTemplate.findMany({
          where: { householdId: household.id },
          orderBy: { name: "asc" },
          select: {
            id: true,
            name: true,
            items: { orderBy: { position: "asc" }, select: { name: true, quantity: true, unit: true } },
          },
        });
        return toolOk(templates);
      }),
  );

  server.registerTool(
    "save_shopping_list_as_template",
    {
      title: "Save a shopping list as a template",
      description:
        "Saves a list's current items (listId from list_shopping_lists) as a reusable template under a new name, and returns its id. A name already in use is refused.",
      inputSchema: { listId: z.string(), name: z.string().min(1).max(120) },
    },
    ({ listId, name }) =>
      runTool(async () => {
        const result = await saveAsTemplateAction({}, toFormData({ listId, name }));
        if (result.error) return toolError(result.error);
        const { household } = await requireHousehold();
        const template = await prisma.shoppingListTemplate.findFirst({
          where: { householdId: household.id, name: name.trim() },
          select: { id: true },
        });
        return toolOk({ ok: true, id: template?.id ?? null });
      }),
  );

  server.registerTool(
    "delete_shopping_list_template",
    {
      title: "Delete a shopping-list template",
      description: "Deletes a saved template (templateId from list_shopping_list_templates). Lists made from it are kept.",
      inputSchema: { templateId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ templateId }) =>
      runTool(async () => fromActionResult(await deleteShoppingListTemplateAction(templateId), { ok: true })),
  );
}

const receiptCurrency = z
  .string()
  .min(1)
  .max(10)
  .optional()
  .describe(`The receipt's currency code; ${HOUSEHOLD_BASE_CURRENCY} when left out. Others are converted at today's rate.`);

// MCP-3: repurchase suggestions (repurchase-actions.ts), share links
// (share-actions.ts) and receipts the assistant read (receipt-actions.ts).
function registerExtraTools(server: McpServer) {
  server.registerTool(
    "get_repurchase_suggestions",
    {
      title: "Things the household usually buys about now",
      description:
        'Pantry items due to be bought again by the household\'s own purchase rhythm ("usually every 12 days"), most overdue first. Items already on an active list, or dismissed, are left out. Add one with add_repurchase_suggestion or dismiss it with dismiss_repurchase_suggestion.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const suggestions = await loadRepurchaseSuggestions(household.id, new Date());
        return toolOk(
          suggestions.map((s) => ({
            inventoryItemId: s.inventoryItemId,
            name: s.name,
            usuallyEveryDays: s.intervalDays,
            lastBought: dayKey(s.lastPurchasedAt),
          })),
        );
      }),
  );

  server.registerTool(
    "add_repurchase_suggestion",
    {
      title: "Add a repurchase suggestion to a list",
      description:
        "Puts a suggested item (inventoryItemId from get_repurchase_suggestions) on an active list (the default list when listId is left out), in the amount bought last time. Nothing is added when it's already on that list.",
      inputSchema: { inventoryItemId: z.string(), listId: z.string().optional() },
    },
    ({ inventoryItemId, listId }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const target = await resolveListId(household.id, listId);
        if ("error" in target) return toolError(target.error);
        const { id } = target;
        const result = await addRepurchaseSuggestionAction(id, inventoryItemId);
        return fromActionResult(result, { ok: true, listId: id, itemId: result.itemId ?? null });
      }),
  );

  server.registerTool(
    "dismiss_repurchase_suggestion",
    {
      title: "Dismiss a repurchase suggestion",
      description:
        "Stops suggesting an item (inventoryItemId from get_repurchase_suggestions) for one of its usual intervals.",
      inputSchema: { inventoryItemId: z.string() },
    },
    ({ inventoryItemId }) =>
      runTool(async () => fromActionResult(await dismissRepurchaseSuggestionAction(inventoryItemId))),
  );

  server.registerTool(
    "share_shopping_list",
    {
      title: "Get a share link for a shopping list",
      description:
        "Returns a public link to a shopping list that anyone with it can open and tick off without signing in (the same link each time while it's active). Only share it where the user asked; stop_sharing_shopping_list turns it off.",
      inputSchema: { listId: z.string() },
    },
    ({ listId }) =>
      runTool(async () => {
        const result = await createShareLinkAction(listId);
        return fromActionResult(result, { ok: true, url: result.url });
      }),
  );

  server.registerTool(
    "stop_sharing_shopping_list",
    {
      title: "Turn off a shopping list's share link",
      description: "Revokes a list's public share link, so it stops working. Harmless when the list has none.",
      inputSchema: { listId: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ listId }) =>
      runTool(async () => {
        const { household } = await requireHousehold();
        const links = await prisma.shoppingListShareLink.findMany({
          where: { shoppingListId: listId, revokedAt: null, shoppingList: { householdId: household.id } },
          select: { id: true },
        });
        for (const link of links) {
          const result = await revokeShareLinkAction(link.id);
          if (result.error) return toolError(result.error);
        }
        return toolOk({ ok: true, revoked: links.length });
      }),
  );

  server.registerTool(
    "apply_receipt_to_shopping_list",
    {
      title: "Apply a receipt to a shopping list",
      description:
        "For a receipt the user shows you after a trip: each line you matched to a row of an active list (itemId from get_shopping_list), with the line's total price and, when it differs from the row's, its quantity. Each matched row gets that price and is ticked off (and counted into the pantry if the household counts on tick). Rows already counted are skipped. The expense is logged when the list is completed.",
      inputSchema: {
        listId: z.string(),
        currency: receiptCurrency,
        store: z.string().max(120).optional(),
        lines: z
          .array(z.object({ itemId: z.string(), price: z.number().positive(), quantity: z.number().positive().optional() }))
          .min(1)
          .max(300),
      },
    },
    ({ listId, currency, store, lines }) =>
      runTool(async () => {
        const result = await applyReceiptScanAction(
          listId,
          currency ?? HOUSEHOLD_BASE_CURRENCY,
          lines.map((line) => ({ shoppingListItemId: line.itemId, price: line.price, quantity: line.quantity })),
          store,
        );
        return fromActionResult(result, {
          ok: true,
          itemsUpdated: result.itemsUpdated ?? 0,
          totalAmount: result.totalAmount ?? 0,
          uncounted: result.uncounted ?? [],
        });
      }),
  );

  server.registerTool(
    "register_receipt",
    {
      title: "Register a receipt without a list",
      description:
        'For a shop made without a list: creates a completed list from the receipt\'s lines, counts them into the pantry and logs the total as a Groceries expense, all in one step. Per line: name, quantity, unit, total price, and either inventoryItemId (from list_inventory) to count it as that pantry item or newItemCategory (may be "") to create a new pantry item; with neither it\'s matched by name and left unlinked when unsure. Returns the new listId. Safe to retry: if the same receipt (same lines, total, list name and store) was registered in the last 5 minutes, nothing is created again and that list\'s listId comes back with duplicate: true.',
      inputSchema: {
        listName: z.string().max(120).optional(),
        currency: receiptCurrency,
        store: z.string().max(120).optional(),
        items: z
          .array(
            z.object({
              name: z.string().min(1).max(120),
              quantity: z.number().positive(),
              unit: z.string().max(20).optional(),
              price: z.number().positive(),
              inventoryItemId: z.string().optional(),
              newItemCategory: z.string().max(60).optional(),
            }),
          )
          .min(1)
          .max(300),
      },
    },
    ({ listName, currency, store, items }) =>
      runTool(async () => {
        // A retry (the answer timed out, the assistant sent it again) would
        // log the expense and count the stock a second time.
        const { household } = await requireHousehold();
        const receiptCurrencyCode = currency ?? HOUSEHOLD_BASE_CURRENCY;
        const earlier = await findRecentReceiptList(household.id, { listName, currency: receiptCurrencyCode, store, items });
        if (earlier) return toolOk({ ok: true, duplicate: true, listId: earlier });
        const result = await registerReceiptAction(listName, receiptCurrencyCode, items, store);
        return fromActionResult(result, {
          ok: true,
          duplicate: false,
          listId: result.listId ?? null,
          itemsAdded: result.itemsAdded ?? 0,
          totalAmount: result.totalAmount ?? 0,
          expenseLogged: result.expenseLoggedMessage ?? null,
          unlinkedNotice: result.unresolvedNotice ?? null,
        });
      }),
  );
}
