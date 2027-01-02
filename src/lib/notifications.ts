// Persisted alerts for the notification bell (nav — see
// `src/components/notifications/`). Backed by the `Notification` table (see
// its doc comment in prisma/schema.prisma) — unlike the fully live-computed
// design this replaced, alerts are created once, at the moment a trigger
// condition happens, and stick around until a user dismisses them (see
// dismissNotificationAction in src/lib/actions/notifications.ts).
//
// Seven triggers exist:
// - Out-of-stock: an existing InventoryItem's quantity crossing from > 0
//   into <= 0 — see `recordOutOfStockTransition`, called from every action
//   that can *decrease* an existing item's quantity (adjustQuantityAction,
//   markItemEmptyAction, updateInventoryItemAction, bulkUpdateFieldAction,
//   markMealEntryCookedAction, togglePurchasedAction). Deliberately never
//   called from anything that *creates* an item (createInventoryItemAction,
//   quickAddInventoryItemAction, addStarterKitItemsAction,
//   createInventoryItemFromShoppingListItemAction)
//   — those items often start at quantity 0, which is not a depletion event.
//   Every one of those call sites also runs AUTO-8's sibling
//   `addToDefaultListOnLowStock` (src/lib/shopping/default-list.ts), which
//   fires one step earlier — on the crossing into *low* — and puts the item
//   on the household's default list instead of raising an alert.
// - Meal not logged: a past MealPlanEntry whose `consumedAt` is still null —
//   synced by `syncMealNotLoggedNotifications` below, run for every
//   household by the `/api/cron/sync-notifications` route (see that route's
//   file) on a schedule, not on the read path. It used to run inline inside
//   `getActiveNotifications` on every bell fetch, which meant opening the
//   bell could trigger an unbounded number of writes and push sends on what
//   should've been a pure read. User-facing effect of the change: a new
//   alert now appears with a delay of up to the cron interval (see
//   DEPLOYMENT.md's "Scheduled jobs" section) instead of instantly on the
//   next bell-open.
// - Expiring soon: an in-stock InventoryItem with `expiresAt` set, within
//   EXPIRY_WARNING_DAYS of that date or already past it — synced by
//   `syncExpiringSoonNotifications` below, on the same cron schedule as
//   meal-not-logged.
// - List cleared (good news): a ShoppingList's unpurchased item count
//   crossing from >0 to 0 — see `recordListClearedTransition`, called from
//   togglePurchasedAction and deleteShoppingListItemAction (and their
//   share-link equivalents).
// - Price spike (GAP-9): a price just written to PriceHistory that's
//   materially above that item's trailing median per unit — see
//   `recordPriceSpikes` below, called after the transaction commits from
//   every action that writes PriceHistory (togglePurchasedAction,
//   toggleItemViaShareTokenAction, applyReceiptScanAction,
//   registerReceiptAction). The decision itself is the pure
//   `detectPriceSpike` (src/lib/price-spike.ts).
// - Put away your shopping: ticked shopping-list rows that were never put
//   away (the two-phase ON_PUT_AWAY flow — see putAwayItemsAction), a few
//   hours after the trip — synced by `syncPutAwayReminders` below, on the
//   same cron schedule as meal-not-logged. Pushed to whoever ticked the rows
//   rather than the whole household where that's known.
// - Tonight's dinner (GAP-57, opt-in): one entry per household per day
//   listing that day's planned meals that aren't cooked yet — synced by
//   `syncTonightsDinnerNudge` below on the same cron run, and only for
//   households where at least one member turned on
//   `User.tonightsDinnerNudge`. Off by default.
// - Tasks due today (GAP-74, opt-in): the same shape for the open tasks due
//   today or overdue — `syncTaskDueNudge` below, gated on
//   `User.taskDueNudge`. The bell entry is household-wide; the push goes to
//   opted-in members who have a listed task assigned to them.
//
// Calendar event reminders (GAP-88a) run in the same cron pass but are push
// only, with no bell entry, so they live in src/lib/event-reminders.ts.
//
// There used to be another, good-news "restocked" trigger (the inverse of
// out-of-stock, firing when an item crossed back above its low-stock
// threshold) — removed by product decision; nobody wanted a notification for
// that. `RESTOCKED` still exists as a `NotificationKind` enum value (see
// prisma/schema.prisma) purely so any rows already in the database keep
// deserializing; nothing creates new ones and `getActiveNotifications` below
// no longer surfaces them.
//
// Callers must resolve `householdId` from their own `requireHousehold()`
// call first — this trusts its argument the same way
// `resolveShoppingExpenseCategory` does.
//
// Every trigger below that stems from a specific user action (as opposed to
// the lazy background syncs, which have no single actor) takes an optional
// `actingUserId` and passes it through to `sendPushToHousehold` as the user
// to exclude — by product decision, the person who just performed the
// action that caused the notification shouldn't be pushed a notification
// about their own action; their other household members still get it.
//
// Every push is worded in each recipient's own language (UX-246): the
// triggers pass push.ts a builder over the dictionary, never finished text.
// The sentences are the bell's (`notifications`), and what only a push
// needs, mostly its title, is under `push`.

import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { isUniqueViolation } from "@/lib/prisma-errors";
import { getWeekStart, toDateKey } from "@/app/dashboard/meal-planning/date-utils";
import { isTaskOpen, startOfLocalDay } from "@/app/dashboard/tasks/recurrence";
import { getTaskDueDay, todayDayNumber } from "@/app/dashboard/tasks/task-due";
import { isTimeZone } from "@/lib/time-zone";
import { after } from "next/server";
import { sendPushesToHousehold, sendPushToHousehold, sendPushToHouseholdMembers, type PushBuilder } from "@/lib/push";
import { INCOMING_MAX_AGE_DAYS } from "@/lib/incoming-stock";
import { selectPutAwayReminders } from "@/lib/shopping/put-away-calc";
import { EXPIRY_WARNING_DAYS } from "@/lib/inventory/expiry";
import { loadIncomingByItem, loadIncomingQuantity } from "@/lib/incoming-stock";
import { logger } from "@/lib/logger";
import { format, plural } from "@/lib/i18n/format";
import { eventReminderCandidateWhere } from "@/lib/event-reminders";
import {
  PRICE_SPIKE_COOLDOWN_DAYS,
  PRICE_SPIKE_MAX_AGE_DAYS,
  detectPriceSpike,
  type PricePoint,
} from "@/lib/price-spike";

type OutOfStockNotification = {
  id: string;
  kind: "outOfStock";
  itemId: string;
  name: string;
};

type MealNotLoggedNotification = {
  id: string;
  kind: "mealNotLogged";
  entryId: string;
  dateKey: string;
  weekStartKey: string;
  name: string;
};

type ExpiringSoonNotification = {
  id: string;
  kind: "expiringSoon";
  itemId: string;
  name: string;
  // AUTO-7: the item's expiry is a shelf-life estimate, not a date the
  // household actually entered — the bell softens its wording for these
  // ("probably", see notification-bell.tsx's notificationLabel) rather than
  // stating a guess as fact.
  estimated: boolean;
};

type ListClearedNotification = {
  id: string;
  kind: "listCleared";
  shoppingListId: string;
  name: string;
};

type PriceSpikeNotification = {
  id: string;
  kind: "priceSpike";
  itemId: string;
  name: string;
  // Null only if a row somehow lacks it; the bell then drops the number
  // rather than the alert.
  increasePercent: number | null;
};

type PutAwayReminderNotification = {
  id: string;
  kind: "putAwayReminder";
  shoppingListId: string;
  name: string;
};

type TonightsDinnerNotification = {
  id: string;
  kind: "tonightsDinner";
  // Monday of the nudge's day, for the link into the planner's week view.
  weekStartKey: string;
  names: string[];
};

// One listed task. `assignee` is null for an unassigned task; `name` is the
// assignee's display name as it is now, or null once they've left the
// household or deleted their account (the bell then says "former member").
type TaskDueLine = { title: string; assignee: { name: string | null } | null };

type TaskDueNotification = {
  id: string;
  kind: "taskDue";
  lines: TaskDueLine[];
};

export type NotificationItem =
  | OutOfStockNotification
  | MealNotLoggedNotification
  | ExpiringSoonNotification
  | ListClearedNotification
  | PriceSpikeNotification
  | PutAwayReminderNotification
  | TonightsDinnerNotification
  | TaskDueNotification;

// A history-list entry: the same shape as the bell's NotificationItem, plus
// the timestamps the notification center page needs to show "when" and
// whether it's still unread — `getActiveNotifications` below has no need for
// either since it only ever returns undismissed rows.
export type NotificationHistoryItem = NotificationItem & {
  createdAt: Date;
  dismissedAt: Date | null;
};

type DbClient = typeof prisma | Prisma.TransactionClient;

type NotificationRow = Prisma.NotificationGetPayload<{
  include: {
    inventoryItem: { select: { name: true; expiresAtEstimated: true } };
    mealPlanEntry: { select: { date: true; freeformName: true; recipe: { select: { name: true } } } };
    shoppingList: { select: { name: true } };
  };
}>;

// TASK_DUE rows store assignee user ids, never names (see the Notification
// model's comment in prisma/schema.prisma): this looks the names up, for
// every TASK_DUE row being read, in one query. Only *current* members of
// this household are matched, so a member who left (their HouseholdMember
// row is deleted) or deleted their account (cascades the same row) simply
// isn't in the map, and their lines read "former member". Scoping by
// householdId also keeps a user id from resolving through some other
// household they belong to.
async function resolveTaskDueAssignees(householdId: string, rows: NotificationRow[]): Promise<Map<string, string>> {
  const userIds = [
    ...new Set(rows.flatMap((row) => (row.kind === "TASK_DUE" ? row.taskAssigneeIds.filter(Boolean) : []))),
  ];
  if (userIds.length === 0) return new Map();
  const members = await prisma.householdMember.findMany({
    where: { householdId, userId: { in: userIds } },
    select: { userId: true, user: { select: { displayName: true } } },
  });
  return new Map(members.map((member) => [member.userId, member.user.displayName]));
}

// Shared by getActiveNotifications and getNotificationHistory below — maps
// one Notification row (with its related-record names already joined in) to
// the discriminated-union shape the bell and the history page both render.
// Returns [] for a row whose related record is gone (see the inline comments
// this replaces) or a retired RESTOCKED row (see this file's top doc comment).
// `assigneeNames` is resolveTaskDueAssignees' map, used by TASK_DUE only.
function toNotificationItem(row: NotificationRow, assigneeNames: Map<string, string>): NotificationItem[] {
  if (row.kind === "OUT_OF_STOCK") {
    if (!row.inventoryItem) return [];
    return [{ id: row.id, kind: "outOfStock", itemId: row.inventoryItemId!, name: row.inventoryItem.name }];
  }

  if (row.kind === "EXPIRING_SOON") {
    if (!row.inventoryItem) return [];
    return [
      {
        id: row.id,
        kind: "expiringSoon",
        itemId: row.inventoryItemId!,
        name: row.inventoryItem.name,
        estimated: row.inventoryItem.expiresAtEstimated,
      },
    ];
  }

  if (row.kind === "RESTOCKED") return [];

  if (row.kind === "PRICE_SPIKE") {
    if (!row.inventoryItem) return [];
    return [
      {
        id: row.id,
        kind: "priceSpike",
        itemId: row.inventoryItemId!,
        name: row.inventoryItem.name,
        increasePercent: row.priceIncreasePercent,
      },
    ];
  }

  if (row.kind === "LIST_CLEARED") {
    if (!row.shoppingList) return [];
    return [{ id: row.id, kind: "listCleared", shoppingListId: row.shoppingListId!, name: row.shoppingList.name }];
  }

  if (row.kind === "PUT_AWAY_REMINDER") {
    if (!row.shoppingList) return [];
    return [{ id: row.id, kind: "putAwayReminder", shoppingListId: row.shoppingListId!, name: row.shoppingList.name }];
  }

  if (row.kind === "TONIGHTS_DINNER") {
    if (!row.tonightsDinnerDate || row.mealNames.length === 0) return [];
    return [
      {
        id: row.id,
        kind: "tonightsDinner",
        weekStartKey: toDateKey(getWeekStart(row.tonightsDinnerDate)),
        names: row.mealNames,
      },
    ];
  }

  if (row.kind === "TASK_DUE") {
    if (row.taskLines.length === 0) return [];
    const lines = row.taskLines.map((title, index): TaskDueLine => {
      // A missing entry (a row written before the ids were stored) reads as unassigned.
      const userId = row.taskAssigneeIds[index];
      return { title, assignee: userId ? { name: assigneeNames.get(userId) ?? null } : null };
    });
    return [{ id: row.id, kind: "taskDue", lines }];
  }

  if (!row.mealPlanEntry) return [];
  const entryDate = row.mealPlanEntry.date;
  return [
    {
      id: row.id,
      kind: "mealNotLogged",
      entryId: row.mealPlanEntryId!,
      dateKey: toDateKey(entryDate),
      weekStartKey: toDateKey(getWeekStart(entryDate)),
      name: row.mealPlanEntry.recipe?.name ?? row.mealPlanEntry.freeformName ?? "",
    },
  ];
}

const notificationRowInclude = {
  inventoryItem: { select: { name: true, expiresAtEstimated: true } },
  mealPlanEntry: {
    select: { date: true, freeformName: true, recipe: { select: { name: true } } },
  },
  shoppingList: { select: { name: true } },
} satisfies Prisma.NotificationInclude;

// Every notification ever recorded for the household, dismissed or not — the
// notification center page's data source (see
// src/app/dashboard/notifications/page.tsx). Doesn't sync the background
// kinds itself — that's the `/api/cron/sync-notifications` route's job now,
// not any page's read path (see this file's top doc comment). Capped at 200
// rows — a household generating more than that is not a case worth
// paginating for yet.
export async function getNotificationHistory(householdId: string): Promise<NotificationHistoryItem[]> {
  const rows = await prisma.notification.findMany({
    where: { householdId },
    orderBy: { createdAt: "desc" },
    take: 200,
    include: notificationRowInclude,
  });

  const assigneeNames = await resolveTaskDueAssignees(householdId, rows);
  return rows.flatMap((row): NotificationHistoryItem[] =>
    toNotificationItem(row, assigneeNames).map((item) => ({ ...item, createdAt: row.createdAt, dismissedAt: row.dismissedAt })),
  );
}

// Called from every action that can decrease an already-existing
// InventoryItem's quantity, right after computing its new value. Only fires
// when the item actually crosses from in-stock into out-of-stock — a
// continued decrease while already at 0, or a decrease that doesn't reach 0,
// is a no-op. Deduped against any already-active (undismissed) alert for the
// same item so repeated small decrements past zero don't pile up duplicates.
// Stock ticked off on a shopping list but not yet put away
// (src/lib/incoming-stock.ts) counts as not out: the last carton running out
// at home while two more are in the car is not news.
export async function recordOutOfStockTransition(
  db: DbClient,
  householdId: string,
  itemId: string,
  previousQuantity: number,
  nextQuantity: number,
  actingUserId?: string,
): Promise<void> {
  if (previousQuantity <= 0 || nextQuantity > 0) return;
  if ((await loadIncomingQuantity(db, householdId, itemId)) > 0) return;

  const existing = await db.notification.findFirst({
    where: { inventoryItemId: itemId, kind: "OUT_OF_STOCK", dismissedAt: null },
  });
  if (existing) return;

  await db.notification.create({
    data: { householdId, kind: "OUT_OF_STOCK", inventoryItemId: itemId },
  });

  // Deferred with after() (PERF-9): some callers run this inside a
  // $transaction (see this function's doc comment above), and awaiting a push
  // network call there would hold it open. after() runs the send once the
  // response has gone out, while still keeping the serverless invocation
  // alive until it finishes, which a bare `void` promise doesn't. See
  // sendPushToHousehold's doc comment in src/lib/push.ts.
  const item = await db.inventoryItem.findUnique({ where: { id: itemId }, select: { name: true } });
  if (item) {
    after(() =>
      sendPushToHousehold(
        householdId,
        (dict) => ({
          title: dict.push.outOfStockTitle,
          body: format(dict.notifications.outOfStock, { name: item.name }),
          url: "/dashboard/inventory?status=out",
        }),
        actingUserId,
      ),
    );
  }
}

// Batch sibling of recordOutOfStockTransition for the AI shelf scan's "take
// stock" (bulkSetInventoryQuantitiesAction), which can set up to 300
// quantities at once. Calling the single-item version per row cost 2-4
// sequential queries each, so the cost grew with the batch. This judges every
// change with the same rules (in stock -> 0, nothing incoming, no undismissed
// alert already) but in a fixed number of queries: one incoming-stock read,
// one read of existing alerts, one createMany. `name` comes with each change
// because the caller has already loaded the rows.
//
// Push: one item pushes exactly what the single-item version does; several
// crossing in one scan collapse into a single "N items are out of stock" push
// rather than one buzz (and one subscription lookup) per item.
export async function recordOutOfStockTransitions(
  db: DbClient,
  householdId: string,
  changes: readonly { itemId: string; name: string; previousQuantity: number; nextQuantity: number }[],
  actingUserId?: string,
): Promise<void> {
  const candidates = changes.filter((c) => c.previousQuantity > 0 && c.nextQuantity <= 0);
  if (candidates.length === 0) return;

  const ids = candidates.map((c) => c.itemId);
  const [incoming, existing] = await Promise.all([
    loadIncomingByItem(db, householdId, new Date(), ids),
    db.notification.findMany({
      where: { householdId, inventoryItemId: { in: ids }, kind: "OUT_OF_STOCK", dismissedAt: null },
      select: { inventoryItemId: true },
    }),
  ]);
  const alreadyAlerted = new Set(existing.map((n) => n.inventoryItemId));
  const fresh = candidates.filter((c) => (incoming.get(c.itemId) ?? 0) <= 0 && !alreadyAlerted.has(c.itemId));
  if (fresh.length === 0) return;

  await db.notification.createMany({
    data: fresh.map((c) => ({ householdId, kind: "OUT_OF_STOCK" as const, inventoryItemId: c.itemId })),
  });

  // Deferred with after() (PERF-9), exactly as recordOutOfStockTransition
  // does: the send runs once the response has gone out and the invocation is
  // kept alive until it finishes, which a bare `void` promise doesn't.
  after(() =>
    sendPushToHousehold(
      householdId,
      (dict) => ({
        title: dict.push.outOfStockTitle,
        body:
          fresh.length === 1
            ? format(dict.notifications.outOfStock, { name: fresh[0].name })
            : format(dict.push.outOfStockSeveral, { count: fresh.length }),
        url: "/dashboard/inventory?status=out",
      }),
      actingUserId,
    ),
  );
}

// Fires when a ShoppingList's unpurchased item count crosses from >0 to 0 —
// "the shopping is done" (see docs/archive/JOY_GAP_BACKLOG.md item 4). Takes the
// before/after pending counts rather than re-querying them, since every
// caller already knows both from the mutation it just made. Deduped like
// recordOutOfStockTransition so re-triggering while already at 0 (e.g.
// deleting an already-purchased item) or while an undismissed alert is
// still active is a no-op; dismissing it lets the next clearing fire a
// fresh one.
export async function recordListClearedTransition(
  db: DbClient,
  householdId: string,
  shoppingListId: string,
  previousPendingCount: number,
  nextPendingCount: number,
  actingUserId?: string,
): Promise<void> {
  if (previousPendingCount === 0 || nextPendingCount !== 0) return;

  const existing = await db.notification.findFirst({
    where: { shoppingListId, kind: "LIST_CLEARED", dismissedAt: null },
  });
  if (existing) return;

  await db.notification.create({
    data: { householdId, kind: "LIST_CLEARED", shoppingListId },
  });

  // Deferred with after() — see recordOutOfStockTransition's matching comment
  // above and sendPushToHousehold's doc comment in src/lib/push.ts.
  const list = await db.shoppingList.findUnique({ where: { id: shoppingListId }, select: { name: true } });
  if (list) {
    after(() =>
      sendPushToHousehold(
        householdId,
        (dict) => ({
          title: dict.push.listClearedTitle,
          body: format(dict.notifications.listCleared, { name: list.name }),
          url: `/dashboard/shopping-list/${shoppingListId}`,
        }),
        actingUserId,
      ),
    );
  }
}

// One PriceHistory row an action just wrote — its id so the row itself is
// left out of the history it's compared against, plus the line's
// quantity/unit for the per-unit comparison (see detectPriceSpike).
export type RecordedPrice = {
  priceHistoryId: string;
  inventoryItemId: string;
  price: number;
  quantity: number;
  unit: string;
};

/**
 * GAP-9: files a PRICE_SPIKE alert for every item in `recorded` whose new
 * price is materially above its usual one (the rules are detectPriceSpike's,
 * src/lib/price-spike.ts). Called by every action that writes PriceHistory,
 * with everything it wrote in one go, *after* its transaction has committed
 * rather than inside it:
 * - the comparison needs to see the item's committed history, and a failed
 *   write must never leave an alert behind for a price that was rolled back;
 * - receipt scans write their rows in parallel inside one transaction, where
 *   a per-row findFirst-then-create dedupe could interleave and let two
 *   lines for the same item both pass the check. Taking the whole batch at
 *   once and grouping by item means one receipt yields at most one decision
 *   (and one alert) per item, however many lines name it.
 *
 * Deduped per item two ways: an undismissed PRICE_SPIKE for it (same as
 * recordOutOfStockTransition), or *any* PRICE_SPIKE for it created within
 * PRICE_SPIKE_COOLDOWN_DAYS, dismissed or not — un-checking and re-checking
 * the same purchase writes a second PriceHistory row at the same price, and
 * without the cooldown dismissing the first alert would just invite an
 * identical second one. Quiet hours need nothing here: sendPushToHousehold
 * applies them to every push.
 *
 * Never throws — the prices are already saved, so a failure here is logged
 * and swallowed rather than turned into an error for a purchase that
 * actually succeeded. The whole check (three queries plus the push) runs in
 * `after()` (PERF-9), so the check-off response no longer waits on it, yet
 * the invocation is kept alive until it finishes. That also means it returns
 * void, not a promise: callers must not await it.
 *
 * Callers must resolve `householdId` from their own requireHousehold() (or,
 * for the share link, from the list the token resolved) — the item lookup
 * below is scoped to it, so a foreign item id is silently skipped.
 */
export function recordPriceSpikes(householdId: string, recorded: RecordedPrice[], actingUserId?: string): void {
  if (recorded.length === 0) return;

  after(() => detectAndNotifyPriceSpikes(householdId, recorded, actingUserId));
}

async function detectAndNotifyPriceSpikes(
  householdId: string,
  recorded: RecordedPrice[],
  actingUserId?: string,
): Promise<void> {
  try {
    const now = new Date();
    const itemIds = [...new Set(recorded.map((row) => row.inventoryItemId))];

    const [items, priorRows, recentAlerts] = await Promise.all([
      prisma.inventoryItem.findMany({
        where: { id: { in: itemIds }, householdId },
        select: { id: true, name: true },
      }),
      // Only rows detectPriceSpike can actually use: within its age cap and
      // carrying quantity/unit (pre-GAP-9 rows don't). Household-scoped
      // through the item, like the cost analyzer's read (PriceHistory has no
      // householdId of its own).
      prisma.priceHistory.findMany({
        where: {
          inventoryItemId: { in: itemIds },
          inventoryItem: { householdId },
          id: { notIn: recorded.map((row) => row.priceHistoryId) },
          date: { gte: new Date(now.getTime() - PRICE_SPIKE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000) },
          quantity: { not: null },
          unit: { not: null },
        },
        select: { inventoryItemId: true, price: true, quantity: true, unit: true, date: true },
      }),
      prisma.notification.findMany({
        where: {
          householdId,
          kind: "PRICE_SPIKE",
          inventoryItemId: { in: itemIds },
          OR: [
            { dismissedAt: null },
            { createdAt: { gte: new Date(now.getTime() - PRICE_SPIKE_COOLDOWN_DAYS * 24 * 60 * 60 * 1000) } },
          ],
        },
        select: { inventoryItemId: true },
      }),
    ]);

    const suppressed = new Set(recentAlerts.map((row) => row.inventoryItemId));
    const priorByItem = new Map<string, PricePoint[]>();
    for (const row of priorRows) {
      const list = priorByItem.get(row.inventoryItemId) ?? [];
      list.push(row);
      priorByItem.set(row.inventoryItemId, list);
    }

    await Promise.all(
      items
        .filter((item) => !suppressed.has(item.id))
        .map(async (item) => {
          const spike = detectPriceSpike(
            priorByItem.get(item.id) ?? [],
            recorded
              .filter((row) => row.inventoryItemId === item.id)
              .map((row) => ({ price: row.price, quantity: row.quantity, unit: row.unit, date: now })),
            now,
          );
          if (!spike) return;

          await prisma.notification.create({
            data: {
              householdId,
              kind: "PRICE_SPIKE",
              inventoryItemId: item.id,
              priceIncreasePercent: spike.increasePercent,
            },
          });

          await sendPushToHousehold(
            householdId,
            (dict) => ({
              title: dict.push.priceSpikeTitle,
              body: format(dict.notifications.priceSpike, { name: item.name, percent: spike.increasePercent }),
              url: "/dashboard/budget?tab=insights&prices=1",
            }),
            actingUserId,
          );
        }),
    );
  } catch (error) {
    logger.error("Failed to record price-spike notifications", { householdId, error });
  }
}

// Finds past meal-plan entries that were never marked cooked and files a
// one-time reminder for each — a nudge that "mark as cooked" was probably
// forgotten. The `mealPlanEntryId` unique constraint on Notification makes
// the create idempotent (a row a concurrent sync already filed is skipped,
// see skipDuplicates below), and guarantees each entry only ever gets one
// reminder, dismissed or not.
//
// Exported for `/api/cron/sync-notifications` (the only caller — see this
// file's top doc comment for why this isn't run from getActiveNotifications
// on the read path anymore).
export async function syncMealNotLoggedNotifications(householdId: string): Promise<void> {
  const today = new Date(toDateKey(new Date()));

  const candidates = await prisma.mealPlanEntry.findMany({
    where: {
      mealPlan: { householdId },
      date: { lt: today },
      consumedAt: null,
      notification: null,
    },
    select: { id: true, date: true, freeformName: true, recipe: { select: { name: true } } },
  });
  if (candidates.length === 0) return;

  // PERF-39: one insert for the batch, then one push fan-out that reads the
  // household's subscriptions once (sendPushesToHousehold) instead of a
  // create plus a subscription read per entry, all in flight at once.
  // `skipDuplicates` is ON CONFLICT DO NOTHING, and on Postgres
  // createManyAndReturn returns only the rows it actually inserted — so an
  // entry a concurrent sync already filed (the `mealPlanEntryId` unique
  // constraint) comes back missing and gets no second push, which is what
  // the per-row P2002 catch used to guarantee. A plain createMany couldn't:
  // it returns only a count.
  const created = await prisma.notification.createManyAndReturn({
    data: candidates.map((entry) => ({ householdId, kind: "MEAL_NOT_LOGGED" as const, mealPlanEntryId: entry.id })),
    skipDuplicates: true,
    select: { mealPlanEntryId: true },
  });
  const createdEntryIds = new Set(created.map((row) => row.mealPlanEntryId));

  // Awaited — unlike recordOutOfStockTransition/recordListClearedTransition
  // (which defer to after() because some of their callers run inside a
  // Prisma $transaction; see sendPushToHousehold's doc comment in
  // src/lib/push.ts), this function only ever runs from
  // `/api/cron/sync-notifications`, outside any transaction. A Route
  // Handler's response is sent as soon as its GET resolves, and the
  // underlying serverless invocation can be frozen/killed right after —
  // an un-awaited push here could simply never go out. Awaiting it
  // costs nothing (there's no transaction to hold open) and guarantees
  // the send is attempted before the cron run reports success.
  await sendPushesToHousehold(
    householdId,
    candidates
      .filter((entry) => createdEntryIds.has(entry.id))
      .map((entry) => {
        const name = entry.recipe?.name ?? entry.freeformName ?? "";
        return (dict) => ({
          title: dict.notifications.mealNotLogged,
          body: name || dict.push.mealNotLoggedUnnamed,
          url: `/dashboard/meal-planning?week=${toDateKey(getWeekStart(entry.date))}`,
        });
      }),
  );
}

// Finds in-stock items within EXPIRY_WARNING_DAYS of their `expiresAt` (or
// already past it) and files a one-time alert for each — deduped like
// recordOutOfStockTransition (an existing undismissed alert for the same
// item is left alone) rather than a DB unique constraint, since an item can
// legitimately be re-stocked with a new expiry date after an old alert was
// dismissed, and a unique constraint on `inventoryItemId` would then block
// the new one from ever being created.
//
// AUTO-7: deliberately doesn't filter out estimated dates (`expiresAtEstimated`)
// — a shelf-life guess is still useful enough to warn about, per the design
// brief's recommended option, just softened to "probably" for both the push
// copy here and the bell's own wording (see ExpiringSoonNotification.estimated,
// notification-bell.tsx's notificationLabel).
//
// Exported for `/api/cron/sync-notifications` (the only caller — see this
// file's top doc comment for why this isn't run from getActiveNotifications
// on the read path anymore).
export async function syncExpiringSoonNotifications(householdId: string): Promise<void> {
  const threshold = new Date(Date.now() + EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000);

  const candidates = await prisma.inventoryItem.findMany({
    where: {
      householdId,
      quantity: { gt: 0 },
      expiresAt: { lte: threshold },
    },
    select: { id: true, name: true, expiresAtEstimated: true },
  });
  if (candidates.length === 0) return;

  const alreadyAlerted = await prisma.notification.findMany({
    where: {
      householdId,
      kind: "EXPIRING_SOON",
      dismissedAt: null,
      inventoryItemId: { in: candidates.map((item) => item.id) },
    },
    select: { inventoryItemId: true },
  });
  const alreadyAlertedIds = new Set(alreadyAlerted.map((row) => row.inventoryItemId));

  const toAlert = candidates.filter((item) => !alreadyAlertedIds.has(item.id));
  if (toAlert.length === 0) return;

  // PERF-39: one insert and one push fan-out for the batch, like
  // syncMealNotLoggedNotifications above. There's no unique key to skip
  // duplicates on here (the dedupe is the alreadyAlerted read above), so
  // every row is inserted, and the returned rows are what gets pushed.
  const created = await prisma.notification.createManyAndReturn({
    data: toAlert.map((item) => ({ householdId, kind: "EXPIRING_SOON" as const, inventoryItemId: item.id })),
    select: { inventoryItemId: true },
  });
  const createdItemIds = new Set(created.map((row) => row.inventoryItemId));

  // Awaited, not deferred — see syncMealNotLoggedNotifications's
  // matching comment above: this function only ever runs from
  // `/api/cron/sync-notifications`, outside any transaction, so there's
  // no reason not to wait for the send before the cron run reports
  // success (and every reason to, since a Route Handler's underlying
  // invocation can be frozen/killed right after the response is sent).
  await sendPushesToHousehold(
    householdId,
    toAlert
      .filter((item) => createdItemIds.has(item.id))
      .map((item) => (dict) => ({
        title: dict.push.expiringSoonTitle,
        body: format(
          item.expiresAtEstimated ? dict.notifications.expiringSoonEstimated : dict.notifications.expiringSoon,
          { name: item.name },
        ),
        url: "/dashboard/inventory",
      })),
  );
}

// "Put away your shopping?" — see this file's top doc comment, and
// selectPutAwayReminders (src/lib/shopping/put-away-calc.ts) for which lists
// qualify and why "after the list's last reminder" is what makes it once per
// trip. Only lists still in play (ACTIVE or COMPLETED) are considered, and
// only rows young enough to still count as incoming — the same window as
// src/lib/incoming-stock.ts, so the reminder never nags about something the
// low-stock logic has already stopped treating as on its way.
//
// Each list's reminder is claimed before anything is sent: an updateMany
// that only matches while `putAwayRemindedAt` still holds the value this run
// read, so two overlapping cron runs can't both remind for the same trip.
// The bell row is deduped like recordOutOfStockTransition (an undismissed
// one for the list is enough), and putAwayItemsAction dismisses it once the
// list has nothing left to unpack.
//
// Pushed to whoever ticked the rows (sendPushToHouseholdMembers), or to the
// whole household when any of them was ticked from a share link or before
// ticks were attributed. Quiet hours apply as for every push. Awaited, for
// the same reason as syncMealNotLoggedNotifications's push.
//
// Exported for `/api/cron/sync-notifications` (the only caller).
export async function syncPutAwayReminders(householdId: string, now: Date = new Date()): Promise<void> {
  const since = new Date(now.getTime() - INCOMING_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);

  const lists = await prisma.shoppingList.findMany({
    where: {
      householdId,
      status: { in: ["ACTIVE", "COMPLETED"] },
      items: {
        some: {
          purchased: true,
          putAwayAt: null,
          OR: [{ checkedOffAt: { gte: since } }, { checkedOffAt: null, priceRecordedAt: { gte: since } }],
        },
      },
    },
    select: {
      id: true,
      name: true,
      putAwayRemindedAt: true,
      items: {
        where: { purchased: true, putAwayAt: null },
        select: { checkedOffAt: true, priceRecordedAt: true, checkedOffByUserId: true },
      },
    },
  });
  if (lists.length === 0) return;

  const reminders = selectPutAwayReminders(
    lists.map((list) => ({ id: list.id, name: list.name, putAwayRemindedAt: list.putAwayRemindedAt, awaiting: list.items })),
    now,
  );
  const previousById = new Map(lists.map((list) => [list.id, list.putAwayRemindedAt]));

  await Promise.all(
    reminders.map(async (reminder) => {
      const claimed = await prisma.shoppingList.updateMany({
        where: { id: reminder.listId, householdId, putAwayRemindedAt: previousById.get(reminder.listId) ?? null },
        data: { putAwayRemindedAt: now },
      });
      if (claimed.count === 0) return;

      const existing = await prisma.notification.findFirst({
        where: { shoppingListId: reminder.listId, kind: "PUT_AWAY_REMINDER", dismissedAt: null },
        select: { id: true },
      });
      if (!existing) {
        await prisma.notification.create({
          data: { householdId, kind: "PUT_AWAY_REMINDER", shoppingListId: reminder.listId },
        });
      }

      const build: PushBuilder = (dict) => ({
        title: dict.push.putAwayTitle,
        body: format(plural(reminder.count, dict.push.putAwayBody), { count: reminder.count, list: reminder.listName }),
        url: `/dashboard/shopping-list/${reminder.listId}?putAway=1`,
      });
      if (reminder.recipientUserIds) {
        await sendPushToHouseholdMembers(householdId, reminder.recipientUserIds, build);
      } else {
        await sendPushToHousehold(householdId, build);
      }
    }),
  );
}

// "On the menu today" (GAP-57) — opt-in, see this file's top doc comment.
// Silent unless a member of the household turned the nudge on AND the day has
// at least one planned meal that isn't cooked yet, so an empty day or one
// where everything is already logged never produces an entry.
//
// The bell entry is household-wide (every Notification is), but the push goes
// only to the members who opted in. The `(householdId, tonightsDinnerDate)`
// unique is what makes it once a day: the create is the claim, a concurrent
// or repeated run hits P2002 and sends nothing, and a dismissed entry still
// blocks a second one the same day. The cron runs once a day in the morning
// (DEPLOYMENT.md "Scheduled jobs"), which is what makes it a morning nudge;
// "today" is the UTC date, like every other date key in the planner.
//
// Awaited push, for the same reason as syncMealNotLoggedNotifications's.
//
// Exported for `/api/cron/sync-notifications` (the only caller).
export async function syncTonightsDinnerNudge(householdId: string, now: Date = new Date()): Promise<void> {
  const recipients = await prisma.user.findMany({
    where: { tonightsDinnerNudge: true, memberships: { some: { householdId } } },
    select: { id: true },
  });
  if (recipients.length === 0) return;

  const today = new Date(toDateKey(now));
  const entries = await prisma.mealPlanEntry.findMany({
    where: { mealPlan: { householdId }, date: today, consumedAt: null },
    orderBy: [{ mealType: "asc" }, { id: "asc" }],
    select: { freeformName: true, recipe: { select: { name: true } } },
  });
  const names = entries.flatMap((entry) => {
    const name = entry.recipe?.name ?? entry.freeformName;
    return name ? [name] : [];
  });
  if (names.length === 0) return;

  try {
    await prisma.notification.create({
      data: { householdId, kind: "TONIGHTS_DINNER", tonightsDinnerDate: today, mealNames: names },
    });
  } catch (error) {
    // P2002: already nudged today (an earlier run, or one racing this one).
    if (isUniqueViolation(error)) return;
    throw error;
  }

  await sendPushToHouseholdMembers(
    householdId,
    recipients.map((user) => user.id),
    (dict) => ({
      title: dict.push.tonightsDinnerTitle,
      body: names.join(", "),
      url: `/dashboard/meal-planning?week=${toDateKey(getWeekStart(today))}`,
    }),
  );
}

// "Tasks due today" (GAP-74) — opt-in, built like syncTonightsDinnerNudge
// above: silent unless a member turned it on AND at least one open task is
// due today or overdue. Tasks are visible to every member, so the
// household-wide bell entry (one line per task, assignee in brackets) leaks
// nothing; only the push is per member: each opted-in member who has a
// listed task assigned to them gets one naming just their own tasks. No
// push for unassigned tasks and no per-member bell rows.
//
// "Open" and "due" are the Tasks page's own rules (isTaskOpen, getTaskDueDay),
// so a completed one-off, a ticked repeating task and a skipped one are left
// out. Both, and "today", are worked out on the household's local day
// (getTaskDueTimeZone below), the same day the Tasks page shows them: on the
// UTC day a daily chore ticked just after midnight in Sweden (still the
// evening before in UTC) would reopen at 00:00 UTC and be in that morning's
// push. `taskDueDate` is that local date, but never earlier than the UTC
// date: the cron runs once, at 06:00 UTC, which is still the evening before
// at UTC-7 and further west, and a push then about a nearly-over day is no
// use. There it lists the coming local day instead, judged as of that day's
// local midnight (`openAt`), so a daily chore ticked earlier in the evening
// counts, being open again by morning. The
// `(householdId, taskDueDate)` unique is the day dedupe (P2002 = already sent,
// a dismissed entry included).
//
// Exported for `/api/cron/sync-notifications` (the only caller).
export async function syncTaskDueNudge(householdId: string, now: Date = new Date()): Promise<void> {
  const recipients = await prisma.user.findMany({
    where: { taskDueNudge: true, memberships: { some: { householdId } } },
    select: { id: true },
  });
  if (recipients.length === 0) return;

  const timeZone = await getTaskDueTimeZone(recipients.map((user) => user.id));
  const todayDay = Math.max(todayDayNumber(now, timeZone), todayDayNumber(now));
  const dayStart = startOfLocalDay(todayDay, timeZone);
  const openAt = dayStart > now ? dayStart : now;
  // UTC midnight of the local date, the form a `@db.Date` column takes.
  const today = new Date(todayDay * 24 * 60 * 60 * 1000);
  const tasks = await prisma.householdTask.findMany({
    where: { householdId, OR: [{ recurrenceIntervalDays: { not: null } }, { completedAt: null, dueDate: { lte: today } }] },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      title: true,
      dueDate: true,
      completedAt: true,
      recurrenceIntervalDays: true,
      createdAt: true,
      recurrenceAnchorAt: true,
      skippedUntil: true,
      assignedToMember: { select: { userId: true } },
    },
  });
  const due = tasks
    .map((task) => ({ task, dueDay: getTaskDueDay(task, timeZone) }))
    .filter(({ task, dueDay }) => dueDay !== null && dueDay <= todayDay && isTaskOpen(task, openAt, timeZone))
    // Longest overdue first, like the Tasks page.
    .sort((a, b) => a.dueDay! - b.dueDay!)
    .map(({ task }) => task);
  if (due.length === 0) return;

  try {
    await prisma.notification.create({
      data: {
        householdId,
        kind: "TASK_DUE",
        taskDueDate: today,
        taskLines: due.map((task) => task.title),
        taskAssigneeIds: due.map((task) => task.assignedToMember?.userId ?? ""),
      },
    });
  } catch (error) {
    // P2002: already filed today (an earlier run, or one racing this one).
    if (isUniqueViolation(error)) return;
    throw error;
  }

  for (const user of recipients) {
    const own = due.filter((task) => task.assignedToMember?.userId === user.id).map((task) => task.title);
    if (own.length === 0) continue;
    await sendPushToHouseholdMembers(householdId, [user.id], (dict) => ({
      title: dict.push.taskDueTitle,
      body: own.join(", "),
      url: "/dashboard/tasks",
    }));
  }
}

// The zone "today" means for a household's task nudge. The Tasks page uses
// the viewer's browser zone (the `time_zone` cookie, src/lib/get-time-zone.ts),
// which the cron can't read; the nearest stored copy of it is the zone each
// browser reports when it subscribes to push (PushSubscription.timeZone,
// GAP-14), and the push is what this nudge is for. One household entry needs
// one day, so it takes the zone most of the opted-in members' devices report
// (the newest device breaks a tie, since the rows come newest first), skips
// unknown names, and falls back to UTC when no device has reported one.
async function getTaskDueTimeZone(userIds: string[]): Promise<string> {
  const subscriptions = await prisma.pushSubscription.findMany({
    where: { userId: { in: userIds }, timeZone: { not: null } },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    select: { timeZone: true },
  });
  const counts = new Map<string, number>();
  for (const { timeZone } of subscriptions) {
    if (isTimeZone(timeZone)) counts.set(timeZone, (counts.get(timeZone) ?? 0) + 1);
  }
  let best = "UTC";
  let bestCount = 0;
  for (const [zone, count] of counts) {
    if (count > bestCount) [best, bestCount] = [zone, count];
  }
  return best;
}

// PERF-13: the households `/api/cron/sync-notifications` needs to run the
// five syncs above (and syncEventReminders, GAP-88a) for, so the cron's
// cost follows how much work exists, not how many households are registered. One `household.findMany` per trigger,
// each with the same predicate as the sync's own candidate query (kept side
// by side so they can't drift), run in parallel and unioned. A match only
// means "might have work": the syncs still do their own dedupe (an
// already-alerted item, a reminder not yet due), so a false positive costs a
// no-op sync, while a false negative would silently drop a notification.
// Hence the predicates are never narrower than the syncs' own.
export async function findHouseholdIdsWithSyncCandidates(now: Date = new Date()): Promise<string[]> {
  const today = new Date(toDateKey(now));
  const expiryThreshold = new Date(now.getTime() + EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000);
  const putAwaySince = new Date(now.getTime() - INCOMING_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);

  const [mealNotLogged, expiringSoon, putAway, tonightsDinner, taskDue, eventReminders] = await Promise.all([
    prisma.household.findMany({
      where: {
        mealPlans: { some: { entries: { some: { date: { lt: today }, consumedAt: null, notification: null } } } },
      },
      select: { id: true },
    }),
    prisma.household.findMany({
      where: { inventoryItems: { some: { quantity: { gt: 0 }, expiresAt: { lte: expiryThreshold } } } },
      select: { id: true },
    }),
    prisma.household.findMany({
      where: {
        shoppingLists: {
          some: {
            status: { in: ["ACTIVE", "COMPLETED"] },
            items: {
              some: {
                purchased: true,
                putAwayAt: null,
                OR: [{ checkedOffAt: { gte: putAwaySince } }, { checkedOffAt: null, priceRecordedAt: { gte: putAwaySince } }],
              },
            },
          },
        },
      },
      select: { id: true },
    }),
    prisma.household.findMany({
      where: {
        members: { some: { user: { tonightsDinnerNudge: true } } },
        mealPlans: { some: { entries: { some: { date: today, consumedAt: null } } } },
      },
      select: { id: true },
    }),
    // Never narrower than syncTaskDueNudge: any repeating task might be due,
    // a one-off only when dated today or earlier and still open. "Today" is
    // the household's local date there, which is at most a day past the UTC
    // date (no zone is more than +14 h), hence the extra day.
    prisma.household.findMany({
      where: {
        members: { some: { user: { taskDueNudge: true } } },
        tasks: {
          some: {
            OR: [
              { recurrenceIntervalDays: { not: null } },
              { completedAt: null, dueDate: { lte: new Date(today.getTime() + 24 * 60 * 60 * 1000) } },
            ],
          },
        },
      },
      select: { id: true },
    }),
    // GAP-88a: syncEventReminders (src/lib/event-reminders.ts), whose own
    // query sits beside this predicate there.
    prisma.household.findMany({ where: eventReminderCandidateWhere(now), select: { id: true } }),
  ]);

  return [
    ...new Set(
      [...mealNotLogged, ...expiringSoon, ...putAway, ...tonightsDinner, ...taskDue, ...eventReminders].map(
        (household) => household.id,
      ),
    ),
  ];
}

const ACTIVE_NOTIFICATIONS_LIMIT = 100;

// The bell's data source (src/app/dashboard/layout.tsx) — a pure read, no
// writes or push sends. The MEAL_NOT_LOGGED/EXPIRING_SOON background syncs
// that used to run inline here on every call now run only from
// `/api/cron/sync-notifications` on a schedule; see this file's top doc
// comment for why, including the resulting user-facing delay.
//
// Capped at the newest ACTIVE_NOTIFICATIONS_LIMIT (PERF-41): this runs on
// every dashboard navigation and the result travels in the shell's payload,
// while alerts clear only by dismissal, so a household that never opens the
// bell would otherwise carry a list that only grows. The badge says "9+"
// long before the cap, and "Dismiss all" clears every unread row in the
// database, not just the ones listed. RESTOCKED is filtered in the query
// rather than left to toNotificationItem so retired rows can't use up the cap.
export async function getActiveNotifications(householdId: string): Promise<NotificationItem[]> {
  const rows = await prisma.notification.findMany({
    where: { householdId, dismissedAt: null, kind: { not: "RESTOCKED" } },
    orderBy: { createdAt: "desc" },
    take: ACTIVE_NOTIFICATIONS_LIMIT,
    include: notificationRowInclude,
  });

  const assigneeNames = await resolveTaskDueAssignees(householdId, rows);
  return rows.flatMap((row) => toNotificationItem(row, assigneeNames));
}
