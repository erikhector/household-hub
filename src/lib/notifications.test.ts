// Tests recordOutOfStockTransition(), recordListClearedTransition(),
// recordPriceSpikes(),
// syncMealNotLoggedNotifications(), syncExpiringSoonNotifications() and
// getActiveNotifications()
// (src/lib/notifications.ts) — the persisted notification model (see the
// Notification model's doc comment in prisma/schema.prisma). Prisma is
// mocked so this never touches a real database — see REQUIREMENTS.md's
// "Testing" section.
//
// syncMealNotLoggedNotifications/syncExpiringSoonNotifications are tested
// directly here (they're exported for `/api/cron/sync-notifications` — see
// that route's own test) rather than only through getActiveNotifications,
// which no longer calls either: see this file's SCALE-I doc comment at the
// top of notifications.ts for why the background sync moved off the read
// path.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/lib/i18n/dictionaries/en";
import type { PushBuilder } from "@/lib/push";

const {
  notificationFindFirstMock,
  notificationCreateMock,
  notificationFindManyMock,
  notificationCreateManyMock,
  notificationCreateManyAndReturnMock,
  mealPlanEntryFindManyMock,
  inventoryItemFindUniqueMock,
  inventoryItemFindManyMock,
  shoppingListFindUniqueMock,
  shoppingListFindManyMock,
  shoppingListUpdateManyMock,
  shoppingListItemFindManyMock,
  priceHistoryFindManyMock,
  userFindManyMock,
  householdFindManyMock,
  householdTaskFindManyMock,
  householdMemberFindManyMock,
  pushSubscriptionFindManyMock,
  sendPushToHouseholdMock,
  sendPushToHouseholdMembersMock,
  webPushSendNotificationMock,
} = vi.hoisted(() => ({
  notificationFindFirstMock: vi.fn(),
  notificationCreateMock: vi.fn(),
  notificationFindManyMock: vi.fn(),
  notificationCreateManyMock: vi.fn(),
  notificationCreateManyAndReturnMock: vi.fn(),
  mealPlanEntryFindManyMock: vi.fn(),
  inventoryItemFindUniqueMock: vi.fn(),
  inventoryItemFindManyMock: vi.fn(),
  shoppingListFindUniqueMock: vi.fn(),
  shoppingListFindManyMock: vi.fn(),
  shoppingListUpdateManyMock: vi.fn(),
  shoppingListItemFindManyMock: vi.fn(),
  priceHistoryFindManyMock: vi.fn(),
  userFindManyMock: vi.fn(),
  householdFindManyMock: vi.fn(),
  householdTaskFindManyMock: vi.fn(),
  householdMemberFindManyMock: vi.fn(),
  pushSubscriptionFindManyMock: vi.fn(),
  sendPushToHouseholdMock: vi.fn(),
  sendPushToHouseholdMembersMock: vi.fn(),
  webPushSendNotificationMock: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    notification: {
      findFirst: notificationFindFirstMock,
      create: notificationCreateMock,
      findMany: notificationFindManyMock,
      createMany: notificationCreateManyMock,
      createManyAndReturn: notificationCreateManyAndReturnMock,
    },
    mealPlanEntry: { findMany: mealPlanEntryFindManyMock },
    inventoryItem: { findUnique: inventoryItemFindUniqueMock, findMany: inventoryItemFindManyMock },
    shoppingList: {
      findUnique: shoppingListFindUniqueMock,
      findMany: shoppingListFindManyMock,
      updateMany: shoppingListUpdateManyMock,
    },
    shoppingListItem: { findMany: shoppingListItemFindManyMock },
    priceHistory: { findMany: priceHistoryFindManyMock },
    user: { findMany: userFindManyMock },
    household: { findMany: householdFindManyMock },
    householdTask: { findMany: householdTaskFindManyMock },
    householdMember: { findMany: householdMemberFindManyMock },
    pushSubscription: { findMany: pushSubscriptionFindManyMock },
  },
}));

// Push delivery is covered by its own unit (src/lib/push.ts) — here we only
// assert notifications.ts calls it with the right payload — fire-and-forget
// from the action-driven triggers, awaited from the cron-driven syncs (see
// the "waits for" tests below).
//
// The exception is sendPushesToHousehold, the batch send the
// meal-not-logged and expiring-soon syncs use: it runs for real, against
// the mocked prisma.pushSubscription.findMany and a mocked web-push, because
// PERF-39's point is how many subscription reads one sync makes. push.ts
// reads the VAPID keys when it loads, so they're set before that.
vi.hoisted(() => {
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = "test-public-key";
  process.env.VAPID_PRIVATE_KEY = "test-private-key";
});
vi.mock("web-push", () => ({
  setVapidDetails: vi.fn(),
  sendNotification: webPushSendNotificationMock,
}));
vi.mock("@/lib/push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/push")>()),
  // notifications.ts hands over a builder (UX-246). It's built in English
  // here, so these tests can assert the payload; the wording per recipient
  // language is covered in notifications.push-locale.test.ts.
  sendPushToHousehold: (householdId: string, build: PushBuilder, ...rest: string[]) =>
    sendPushToHouseholdMock(householdId, build(en), ...rest),
  sendPushToHouseholdMembers: (householdId: string, userIds: string[], build: PushBuilder) =>
    sendPushToHouseholdMembersMock(householdId, userIds, build(en)),
}));

// One push subscription in the household, for the tests that count sends.
const SUBSCRIPTION = {
  id: "sub-1",
  endpoint: "https://push.example/1",
  p256dh: "p1",
  auth: "a1",
  quietHoursStart: null,
  quietHoursEnd: null,
  timeZone: null,
  user: { locale: "en" },
};

// The push bodies web-push was asked to send, decoded.
function sentPushes() {
  return webPushSendNotificationMock.mock.calls.map(([, body]) => JSON.parse(body as string));
}

// PERF-9: the push sends and the price-spike check are handed to `after()`.
// Outside a real request there is no post-response lifecycle, so capture the
// callbacks and let each test run them explicitly with runScheduled() -- which
// also proves nothing ran before the "response".
const { scheduled } = vi.hoisted(() => ({ scheduled: [] as Array<() => unknown> }));
vi.mock("next/server", () => ({
  after: vi.fn((callback: () => unknown) => {
    scheduled.push(callback);
  }),
}));

async function runScheduled() {
  await Promise.all(scheduled.splice(0).map((callback) => callback()));
}

// Lets pending promise callbacks run without advancing (fake) timers — used
// to check a sync hasn't resolved while its push send is still pending.
async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

// A push send that stays pending until the test releases it.
function pendingPush() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  sendPushToHouseholdMock.mockReturnValue(promise);
  webPushSendNotificationMock.mockReturnValue(promise);
  return release;
}

const {
  recordOutOfStockTransition,
  recordOutOfStockTransitions,
  recordListClearedTransition,
  recordPriceSpikes,
  syncMealNotLoggedNotifications,
  syncExpiringSoonNotifications,
  syncPutAwayReminders,
  syncTonightsDinnerNudge,
  syncTaskDueNudge,
  findHouseholdIdsWithSyncCandidates,
  getActiveNotifications,
  getNotificationHistory,
} = await import("@/lib/notifications");
const { prisma } = await import("@/lib/prisma");
const { Prisma } = await import("@/generated/prisma/client");

beforeEach(() => {
  scheduled.length = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-05T12:00:00.000Z"));
  notificationFindFirstMock.mockResolvedValue(null);
  notificationCreateMock.mockResolvedValue({});
  notificationFindManyMock.mockResolvedValue([]);
  notificationCreateManyMock.mockResolvedValue({ count: 0 });
  // Postgres inserts every row unless a test says otherwise.
  notificationCreateManyAndReturnMock.mockImplementation(async ({ data }: { data: unknown[] }) => data);
  webPushSendNotificationMock.mockResolvedValue(undefined);
  mealPlanEntryFindManyMock.mockResolvedValue([]);
  householdTaskFindManyMock.mockResolvedValue([]);
  householdMemberFindManyMock.mockResolvedValue([]);
  pushSubscriptionFindManyMock.mockResolvedValue([]);
  inventoryItemFindUniqueMock.mockResolvedValue({ name: "Eggs" });
  inventoryItemFindManyMock.mockResolvedValue([]);
  shoppingListFindUniqueMock.mockResolvedValue({ name: "Weekly shop" });
  priceHistoryFindManyMock.mockResolvedValue([]);
  shoppingListFindManyMock.mockResolvedValue([]);
  shoppingListUpdateManyMock.mockResolvedValue({ count: 1 });
  shoppingListItemFindManyMock.mockResolvedValue([]);
  userFindManyMock.mockResolvedValue([]);
  sendPushToHouseholdMock.mockResolvedValue(undefined);
  sendPushToHouseholdMembersMock.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("recordOutOfStockTransition", () => {
  it("creates an OUT_OF_STOCK notification when quantity crosses from in-stock to out", async () => {
    await recordOutOfStockTransition(prisma, "household-1", "item-1", 3, 0);

    expect(notificationCreateMock).toHaveBeenCalledWith({
      data: { householdId: "household-1", kind: "OUT_OF_STOCK", inventoryItemId: "item-1" },
    });
  });

  it("defers the push to after() so it isn't dropped when the function freezes", async () => {
    await recordOutOfStockTransition(prisma, "household-1", "item-1", 3, 0);

    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(1);
  });

  it("sends a push notification for the newly out-of-stock item", async () => {
    await recordOutOfStockTransition(prisma, "household-1", "item-1", 3, 0);

    await runScheduled();
    expect(sendPushToHouseholdMock).toHaveBeenCalledWith(
      "household-1",
      {
        title: "Out of stock",
        body: "Eggs is out of stock",
        url: "/dashboard/inventory?status=out",
      },
      undefined,
    );
  });

  it("excludes the acting user from the push notification", async () => {
    await recordOutOfStockTransition(prisma, "household-1", "item-1", 3, 0, "user-1");

    await runScheduled();
    expect(sendPushToHouseholdMock).toHaveBeenCalledWith(
      "household-1",
      expect.objectContaining({ title: "Out of stock" }),
      "user-1",
    );
  });

  it("does nothing when the item was already out of stock", async () => {
    await recordOutOfStockTransition(prisma, "household-1", "item-1", 0, -0);

    expect(notificationFindFirstMock).not.toHaveBeenCalled();
    expect(notificationCreateMock).not.toHaveBeenCalled();
    await runScheduled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("does nothing when the item doesn't reach zero", async () => {
    await recordOutOfStockTransition(prisma, "household-1", "item-1", 5, 2);

    expect(notificationCreateMock).not.toHaveBeenCalled();
    await runScheduled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("does not duplicate an already-active alert for the same item", async () => {
    notificationFindFirstMock.mockResolvedValue({ id: "existing-notif" });

    await recordOutOfStockTransition(prisma, "household-1", "item-1", 3, 0);

    expect(notificationFindFirstMock).toHaveBeenCalledWith({
      where: { inventoryItemId: "item-1", kind: "OUT_OF_STOCK", dismissedAt: null },
    });
    expect(notificationCreateMock).not.toHaveBeenCalled();
    await runScheduled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });
});

describe("recordOutOfStockTransition — incoming stock (put-away flow)", () => {
  it("stays quiet while the item is ticked off a list but not put away yet", async () => {
    shoppingListItemFindManyMock.mockResolvedValue([
      {
        inventoryItemId: "item-1",
        quantity: 2,
        purchased: true,
        putAwayAt: null,
        checkedOffAt: new Date("2026-09-05T11:00:00.000Z"),
        shoppingList: { status: "ACTIVE", completedAt: null },
      },
    ]);

    await recordOutOfStockTransition(prisma, "household-1", "item-1", 3, 0);

    expect(notificationCreateMock).not.toHaveBeenCalled();
    await runScheduled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("alerts as usual once the ticked row is too old to count as on its way", async () => {
    shoppingListItemFindManyMock.mockResolvedValue([
      {
        inventoryItemId: "item-1",
        quantity: 2,
        purchased: true,
        putAwayAt: null,
        checkedOffAt: new Date("2026-08-01T11:00:00.000Z"),
        shoppingList: { status: "ACTIVE", completedAt: null },
      },
    ]);

    await recordOutOfStockTransition(prisma, "household-1", "item-1", 3, 0);

    expect(notificationCreateMock).toHaveBeenCalled();
  });
});

describe("recordOutOfStockTransitions (batch)", () => {
  const change = (itemId: string, previousQuantity: number, nextQuantity: number) => ({
    itemId,
    name: `Item ${itemId}`,
    previousQuantity,
    nextQuantity,
  });

  it("does nothing, and queries nothing, when no item crossed to zero", async () => {
    await recordOutOfStockTransitions(prisma, "household-1", [change("a", 3, 1), change("b", 0, 0), change("c", 1, 4)]);

    expect(notificationFindManyMock).not.toHaveBeenCalled();
    expect(notificationCreateManyMock).not.toHaveBeenCalled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("alerts once per crossing item in one createMany, skipping incoming-covered and already-alerted ones", async () => {
    // "b" has a ticked-off row on its way home, "c" already has an alert.
    shoppingListItemFindManyMock.mockResolvedValue([
      {
        inventoryItemId: "b",
        quantity: 2,
        purchased: true,
        putAwayAt: null,
        checkedOffAt: new Date("2026-09-05T10:00:00.000Z"),
        priceRecordedAt: null,
        shoppingList: { status: "ACTIVE", completedAt: null },
      },
    ]);
    notificationFindManyMock.mockResolvedValue([{ inventoryItemId: "c" }]);

    await recordOutOfStockTransitions(
      prisma,
      "household-1",
      [change("a", 3, 0), change("b", 1, 0), change("c", 2, 0), change("d", 2, 0)],
      "user-1",
    );

    expect(notificationCreateManyMock).toHaveBeenCalledTimes(1);
    expect(notificationCreateManyMock).toHaveBeenCalledWith({
      data: [
        { householdId: "household-1", kind: "OUT_OF_STOCK", inventoryItemId: "a" },
        { householdId: "household-1", kind: "OUT_OF_STOCK", inventoryItemId: "d" },
      ],
    });
    // Several at once collapse into one push, still excluding the actor.
    await runScheduled();
    expect(sendPushToHouseholdMock).toHaveBeenCalledTimes(1);
    expect(sendPushToHouseholdMock).toHaveBeenCalledWith(
      "household-1",
      expect.objectContaining({ body: "2 items are out of stock" }),
      "user-1",
    );
  });

  it("defers the push to after() so it isn't dropped when the function freezes", async () => {
    await recordOutOfStockTransitions(prisma, "household-1", [change("a", 3, 0), change("b", 2, 0)]);

    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(1);
  });

  it("pushes the single-item wording when only one item crossed", async () => {
    await recordOutOfStockTransitions(prisma, "household-1", [change("a", 3, 0)]);

    await runScheduled();
    expect(sendPushToHouseholdMock).toHaveBeenCalledWith(
      "household-1",
      expect.objectContaining({ body: "Item a is out of stock" }),
      undefined,
    );
  });
});

describe("recordListClearedTransition", () => {
  it("creates a LIST_CLEARED notification when pending count crosses from >0 to 0", async () => {
    await recordListClearedTransition(prisma, "household-1", "list-1", 1, 0);

    expect(notificationCreateMock).toHaveBeenCalledWith({
      data: { householdId: "household-1", kind: "LIST_CLEARED", shoppingListId: "list-1" },
    });
  });

  it("sends a push notification for the newly cleared list", async () => {
    await recordListClearedTransition(prisma, "household-1", "list-1", 1, 0);

    await runScheduled();
    expect(sendPushToHouseholdMock).toHaveBeenCalledWith(
      "household-1",
      {
        title: "Shopping list cleared",
        body: "Weekly shop is all checked off",
        url: "/dashboard/shopping-list/list-1",
      },
      undefined,
    );
  });

  it("excludes the acting user from the push notification", async () => {
    await recordListClearedTransition(prisma, "household-1", "list-1", 1, 0, "user-1");

    await runScheduled();
    expect(sendPushToHouseholdMock).toHaveBeenCalledWith(
      "household-1",
      expect.objectContaining({ title: "Shopping list cleared" }),
      "user-1",
    );
  });

  it("does nothing when the list was already fully cleared", async () => {
    await recordListClearedTransition(prisma, "household-1", "list-1", 0, 0);

    expect(notificationFindFirstMock).not.toHaveBeenCalled();
    expect(notificationCreateMock).not.toHaveBeenCalled();
    await runScheduled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("does nothing while pending items remain", async () => {
    await recordListClearedTransition(prisma, "household-1", "list-1", 3, 1);

    expect(notificationCreateMock).not.toHaveBeenCalled();
    await runScheduled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("does not duplicate an already-active alert for the same list", async () => {
    notificationFindFirstMock.mockResolvedValue({ id: "existing-notif" });

    await recordListClearedTransition(prisma, "household-1", "list-1", 1, 0);

    expect(notificationFindFirstMock).toHaveBeenCalledWith({
      where: { shoppingListId: "list-1", kind: "LIST_CLEARED", dismissedAt: null },
    });
    expect(notificationCreateMock).not.toHaveBeenCalled();
    await runScheduled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });
});

describe("recordPriceSpikes", () => {
  // Three earlier purchases of one carton at 20 — the usual price. The
  // thresholds themselves are detectPriceSpike's and tested in
  // src/lib/price-spike.test.ts; these tests cover the wiring around it.
  const history = [10, 20, 30].map((days) => ({
    inventoryItemId: "item-1",
    price: 20,
    quantity: 1,
    unit: "pcs",
    date: new Date(Date.now() - days * 24 * 60 * 60 * 1000),
  }));

  function recorded(price: number, overrides: Partial<{ priceHistoryId: string; quantity: number; inventoryItemId: string }> = {}) {
    return {
      priceHistoryId: overrides.priceHistoryId ?? "ph-new",
      inventoryItemId: overrides.inventoryItemId ?? "item-1",
      price,
      quantity: overrides.quantity ?? 1,
      unit: "pcs",
    };
  }

  beforeEach(() => {
    inventoryItemFindManyMock.mockResolvedValue([{ id: "item-1", name: "Milk" }]);
    priceHistoryFindManyMock.mockResolvedValue(history);
  });

  // Schedules the check, then runs what it handed to after().
  async function record(...args: Parameters<typeof recordPriceSpikes>) {
    recordPriceSpikes(...args);
    await runScheduled();
  }

  it("defers the whole check to after(): no query, alert or push runs before the response is sent", async () => {
    recordPriceSpikes("household-1", [recorded(35)], "user-1");

    expect(scheduled).toHaveLength(1);
    expect(priceHistoryFindManyMock).not.toHaveBeenCalled();
    expect(notificationCreateMock).not.toHaveBeenCalled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();

    await runScheduled();
    expect(notificationCreateMock).toHaveBeenCalled();
    expect(sendPushToHouseholdMock).toHaveBeenCalled();
  });

  it("schedules nothing when no price was recorded", () => {
    recordPriceSpikes("household-1", []);

    expect(scheduled).toHaveLength(0);
  });

  it("creates a PRICE_SPIKE alert with the percentage and pushes it, excluding the acting user", async () => {
    await record("household-1", [recorded(35)], "user-1");

    expect(notificationCreateMock).toHaveBeenCalledWith({
      data: { householdId: "household-1", kind: "PRICE_SPIKE", inventoryItemId: "item-1", priceIncreasePercent: 75 },
    });
    await runScheduled();
    expect(sendPushToHouseholdMock).toHaveBeenCalledWith(
      "household-1",
      { title: "Price jump", body: "Milk cost 75% more than usual", url: "/dashboard/budget?tab=insights&prices=1" },
      "user-1",
    );
  });

  it("does nothing for an ordinary price", async () => {
    await record("household-1", [recorded(21)]);

    expect(notificationCreateMock).not.toHaveBeenCalled();
    await runScheduled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("does nothing, without querying, when no price was recorded", async () => {
    await record("household-1", []);

    expect(priceHistoryFindManyMock).not.toHaveBeenCalled();
    expect(notificationCreateMock).not.toHaveBeenCalled();
  });

  it("compares against the item's prior, per-unit-comparable history only, never the rows just written", async () => {
    await record("household-1", [recorded(35, { priceHistoryId: "ph-a" }), recorded(35, { priceHistoryId: "ph-b" })]);

    const where = priceHistoryFindManyMock.mock.calls[0][0].where;
    expect(where.inventoryItemId).toEqual({ in: ["item-1"] });
    expect(where.id).toEqual({ notIn: ["ph-a", "ph-b"] });
    expect(where.quantity).toEqual({ not: null });
    expect(where.unit).toEqual({ not: null });
    expect(where.date.gte).toBeInstanceOf(Date);
  });

  it("scopes the item lookup to the household, skipping a foreign item", async () => {
    inventoryItemFindManyMock.mockResolvedValue([]);

    await record("household-1", [recorded(35)]);

    expect(inventoryItemFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["item-1"] }, householdId: "household-1" } }),
    );
    expect(notificationCreateMock).not.toHaveBeenCalled();
  });

  it("raises one alert when the same item is on the receipt twice", async () => {
    await record("household-1", [
      recorded(35, { priceHistoryId: "ph-a" }),
      recorded(35, { priceHistoryId: "ph-b" }),
    ]);

    expect(notificationCreateMock).toHaveBeenCalledTimes(1);
    await runScheduled();
    expect(sendPushToHouseholdMock).toHaveBeenCalledTimes(1);
  });

  it("doesn't treat buying two cartons at the usual price as a jump", async () => {
    await record("household-1", [recorded(40, { quantity: 2 })]);

    expect(notificationCreateMock).not.toHaveBeenCalled();
  });

  it("skips an item with an active or recently-created PRICE_SPIKE alert", async () => {
    notificationFindManyMock.mockResolvedValue([{ inventoryItemId: "item-1" }]);

    await record("household-1", [recorded(35)]);

    const where = notificationFindManyMock.mock.calls[0][0].where;
    expect(where).toMatchObject({ householdId: "household-1", kind: "PRICE_SPIKE", inventoryItemId: { in: ["item-1"] } });
    expect(where.OR).toEqual([
      { dismissedAt: null },
      // PRICE_SPIKE_COOLDOWN_DAYS (14) before the faked "now".
      { createdAt: { gte: new Date("2026-08-22T12:00:00.000Z") } },
    ]);
    expect(notificationCreateMock).not.toHaveBeenCalled();
    await runScheduled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("still alerts one item when another in the same batch is suppressed", async () => {
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "item-1", name: "Milk" },
      { id: "item-2", name: "Butter" },
    ]);
    priceHistoryFindManyMock.mockResolvedValue([
      ...history,
      ...history.map((row) => ({ ...row, inventoryItemId: "item-2" })),
    ]);
    notificationFindManyMock.mockResolvedValue([{ inventoryItemId: "item-1" }]);

    await record("household-1", [recorded(35), recorded(35, { inventoryItemId: "item-2", priceHistoryId: "ph-2" })]);

    expect(notificationCreateMock).toHaveBeenCalledTimes(1);
    expect(notificationCreateMock).toHaveBeenCalledWith({
      data: { householdId: "household-1", kind: "PRICE_SPIKE", inventoryItemId: "item-2", priceIncreasePercent: 75 },
    });
  });

  it("never throws — the prices are already saved", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    priceHistoryFindManyMock.mockRejectedValue(new Error("db down"));

    await expect(record("household-1", [recorded(35)])).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("waits for the push send before resolving", async () => {
    const release = pendingPush();
    let settled = false;
    const promise = record("household-1", [recorded(35)]).then(() => {
      settled = true;
    });

    await flushMicrotasks();
    expect(sendPushToHouseholdMock).toHaveBeenCalled();
    expect(settled).toBe(false);

    release();
    await promise;
    expect(settled).toBe(true);
  });
});

describe("syncMealNotLoggedNotifications", () => {
  it("creates a one-time reminder for past unconsumed meal-plan entries", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([
      { id: "entry-1", date: new Date("2026-09-03T00:00:00.000Z"), freeformName: "Leftovers", recipe: null },
    ]);
    pushSubscriptionFindManyMock.mockResolvedValue([SUBSCRIPTION]);

    await syncMealNotLoggedNotifications("household-1");

    expect(mealPlanEntryFindManyMock).toHaveBeenCalledWith({
      where: {
        mealPlan: { householdId: "household-1" },
        date: { lt: new Date("2026-09-05") },
        consumedAt: null,
        notification: null,
      },
      select: { id: true, date: true, freeformName: true, recipe: { select: { name: true } } },
    });
    expect(notificationCreateManyAndReturnMock).toHaveBeenCalledWith({
      data: [{ householdId: "household-1", kind: "MEAL_NOT_LOGGED", mealPlanEntryId: "entry-1" }],
      skipDuplicates: true,
      select: { mealPlanEntryId: true },
    });
    expect(pushSubscriptionFindManyMock).toHaveBeenCalledWith({
      where: { user: { memberships: { some: { householdId: "household-1" } } } },
      include: { user: { select: { locale: true } } },
    });
    expect(sentPushes()).toEqual([
      {
        title: "Did you forget to log a meal?",
        body: "Leftovers",
        url: "/dashboard/meal-planning?week=2026-08-31",
      },
    ]);
  });

  // PERF-39: one subscription read for the whole sync, not one per meal.
  it("reads the household's push subscriptions once for 20 unlogged meals, and pushes each", async () => {
    const entries = Array.from({ length: 20 }, (_, i) => ({
      id: `entry-${i}`,
      date: new Date("2026-09-03T00:00:00.000Z"),
      freeformName: `Meal ${i}`,
      recipe: null,
    }));
    mealPlanEntryFindManyMock.mockResolvedValue(entries);
    pushSubscriptionFindManyMock.mockResolvedValue([SUBSCRIPTION]);

    await syncMealNotLoggedNotifications("household-1");

    expect(notificationCreateManyAndReturnMock).toHaveBeenCalledTimes(1);
    expect(notificationCreateManyAndReturnMock.mock.calls[0][0].data).toHaveLength(20);
    expect(pushSubscriptionFindManyMock).toHaveBeenCalledTimes(1);
    expect(sentPushes().map((push) => push.body)).toEqual(entries.map((entry) => entry.freeformName));
  });

  // A concurrent sync already filed this entry's reminder (the
  // mealPlanEntryId unique constraint), so skipDuplicates leaves it out of
  // the returned rows — and it must not get a second push.
  it("pushes only for the reminders this run actually inserted", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([
      { id: "entry-1", date: new Date("2026-09-03T00:00:00.000Z"), freeformName: "Leftovers", recipe: null },
      { id: "entry-2", date: new Date("2026-09-03T00:00:00.000Z"), freeformName: "Soup", recipe: null },
    ]);
    notificationCreateManyAndReturnMock.mockResolvedValueOnce([{ mealPlanEntryId: "entry-2" }]);
    pushSubscriptionFindManyMock.mockResolvedValue([SUBSCRIPTION]);

    await expect(syncMealNotLoggedNotifications("household-1")).resolves.toBeUndefined();

    expect(sentPushes().map((push) => push.body)).toEqual(["Soup"]);
  });

  it("reads no subscriptions when every reminder already existed", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([
      { id: "entry-1", date: new Date("2026-09-03T00:00:00.000Z"), freeformName: "Leftovers", recipe: null },
    ]);
    notificationCreateManyAndReturnMock.mockResolvedValueOnce([]);

    await syncMealNotLoggedNotifications("household-1");

    expect(pushSubscriptionFindManyMock).not.toHaveBeenCalled();
    expect(webPushSendNotificationMock).not.toHaveBeenCalled();
  });

  it("waits for the push send before resolving (so the cron invocation isn't frozen mid-send)", async () => {
    mealPlanEntryFindManyMock.mockResolvedValue([
      { id: "entry-1", date: new Date("2026-09-03T00:00:00.000Z"), freeformName: "Leftovers", recipe: null },
    ]);
    pushSubscriptionFindManyMock.mockResolvedValue([SUBSCRIPTION]);
    const releasePush = pendingPush();

    let settled = false;
    const sync = syncMealNotLoggedNotifications("household-1").then(() => {
      settled = true;
    });
    await flushMicrotasks();

    expect(webPushSendNotificationMock).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    releasePush();
    await sync;
    expect(settled).toBe(true);
  });
});

describe("syncExpiringSoonNotifications", () => {
  it("creates an EXPIRING_SOON alert for an in-stock item nearing its expiry date", async () => {
    inventoryItemFindManyMock.mockResolvedValue([{ id: "item-1", name: "Yogurt", expiresAtEstimated: false }]);
    notificationFindManyMock.mockResolvedValueOnce([]); // no existing undismissed alert
    pushSubscriptionFindManyMock.mockResolvedValue([SUBSCRIPTION]);

    await syncExpiringSoonNotifications("household-1");

    expect(inventoryItemFindManyMock).toHaveBeenCalledWith({
      where: { householdId: "household-1", quantity: { gt: 0 }, expiresAt: { lte: expect.any(Date) } },
      select: { id: true, name: true, expiresAtEstimated: true },
    });
    expect(notificationCreateManyAndReturnMock).toHaveBeenCalledWith({
      data: [{ householdId: "household-1", kind: "EXPIRING_SOON", inventoryItemId: "item-1" }],
      select: { inventoryItemId: true },
    });
    expect(sentPushes()).toEqual([
      { title: "Expiring soon", body: "Yogurt is expiring soon", url: "/dashboard/inventory" },
    ]);
  });

  // PERF-39: one subscription read for the whole sync, not one per item.
  it("reads the household's push subscriptions once for 20 expiring items, and pushes each", async () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ id: `item-${i}`, name: `Item ${i}`, expiresAtEstimated: false }));
    inventoryItemFindManyMock.mockResolvedValue(items);
    notificationFindManyMock.mockResolvedValueOnce([]);
    pushSubscriptionFindManyMock.mockResolvedValue([SUBSCRIPTION]);

    await syncExpiringSoonNotifications("household-1");

    expect(notificationCreateManyAndReturnMock).toHaveBeenCalledTimes(1);
    expect(notificationCreateManyAndReturnMock.mock.calls[0][0].data).toHaveLength(20);
    expect(pushSubscriptionFindManyMock).toHaveBeenCalledTimes(1);
    expect(sentPushes().map((push) => push.body)).toEqual(items.map((item) => `${item.name} is expiring soon`));
  });

  // AUTO-7: an estimated expiry still fires the alert (Guardrails: this is
  // an inventory-quantity-adjacent guess worth surfacing), just with
  // softened "probably" push copy — see notification-bell.tsx's
  // notificationLabel for the bell's own equivalent softening.
  it("softens the push copy to 'probably' for an item whose expiry is an estimate", async () => {
    inventoryItemFindManyMock.mockResolvedValue([{ id: "item-1", name: "Yogurt", expiresAtEstimated: true }]);
    notificationFindManyMock.mockResolvedValueOnce([]);
    pushSubscriptionFindManyMock.mockResolvedValue([SUBSCRIPTION]);

    await syncExpiringSoonNotifications("household-1");

    expect(sentPushes()).toEqual([
      { title: "Expiring soon", body: "Yogurt is probably expiring soon", url: "/dashboard/inventory" },
    ]);
  });

  it("does not duplicate an already-active EXPIRING_SOON alert for the same item", async () => {
    inventoryItemFindManyMock.mockResolvedValue([
      { id: "item-1", name: "Yogurt" },
      { id: "item-2", name: "Milk" },
    ]);
    notificationFindManyMock.mockResolvedValueOnce([{ inventoryItemId: "item-1" }]);
    pushSubscriptionFindManyMock.mockResolvedValue([SUBSCRIPTION]);

    await syncExpiringSoonNotifications("household-1");

    expect(notificationCreateManyAndReturnMock).toHaveBeenCalledWith({
      data: [{ householdId: "household-1", kind: "EXPIRING_SOON", inventoryItemId: "item-2" }],
      select: { inventoryItemId: true },
    });
    expect(sentPushes().map((push) => push.body)).toEqual(["Milk is expiring soon"]);
  });

  it("creates nothing and reads no subscriptions when every item already has an alert", async () => {
    inventoryItemFindManyMock.mockResolvedValue([{ id: "item-1", name: "Yogurt" }]);
    notificationFindManyMock.mockResolvedValueOnce([{ inventoryItemId: "item-1" }]);

    await syncExpiringSoonNotifications("household-1");

    expect(notificationCreateManyAndReturnMock).not.toHaveBeenCalled();
    expect(pushSubscriptionFindManyMock).not.toHaveBeenCalled();
  });

  it("waits for the push send before resolving (so the cron invocation isn't frozen mid-send)", async () => {
    inventoryItemFindManyMock.mockResolvedValue([{ id: "item-1", name: "Yogurt" }]);
    notificationFindManyMock.mockResolvedValueOnce([]);
    pushSubscriptionFindManyMock.mockResolvedValue([SUBSCRIPTION]);
    const releasePush = pendingPush();

    let settled = false;
    const sync = syncExpiringSoonNotifications("household-1").then(() => {
      settled = true;
    });
    await flushMicrotasks();

    expect(webPushSendNotificationMock).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    releasePush();
    await sync;
    expect(settled).toBe(true);
  });
});

describe("getActiveNotifications", () => {
  it("is a pure read — no meal-reminder/expiring-soon sync, no writes, no push sends", async () => {
    await getActiveNotifications("household-1");

    expect(mealPlanEntryFindManyMock).not.toHaveBeenCalled();
    expect(inventoryItemFindManyMock).not.toHaveBeenCalled();
    expect(notificationCreateMock).not.toHaveBeenCalled();
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("maps an OUT_OF_STOCK row using the linked item's current name", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "notif-1",
        kind: "OUT_OF_STOCK",
        inventoryItemId: "item-1",
        inventoryItem: { name: "Eggs" },
        mealPlanEntry: null,
      },
    ]);

    const notifications = await getActiveNotifications("household-1");

    expect(notifications).toEqual([{ id: "notif-1", kind: "outOfStock", itemId: "item-1", name: "Eggs" }]);
  });

  it("drops an OUT_OF_STOCK row whose inventory item no longer exists", async () => {
    notificationFindManyMock.mockResolvedValue([
      { id: "notif-1", kind: "OUT_OF_STOCK", inventoryItemId: "item-1", inventoryItem: null, mealPlanEntry: null },
    ]);

    expect(await getActiveNotifications("household-1")).toEqual([]);
  });

  it("maps a MEAL_NOT_LOGGED row, preferring the recipe name over the freeform name", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "notif-2",
        kind: "MEAL_NOT_LOGGED",
        mealPlanEntryId: "entry-1",
        inventoryItem: null,
        mealPlanEntry: {
          date: new Date("2026-09-03T00:00:00.000Z"),
          freeformName: "Leftovers",
          recipe: { name: "Lasagna" },
        },
      },
    ]);

    const notifications = await getActiveNotifications("household-1");

    expect(notifications).toEqual([
      {
        id: "notif-2",
        kind: "mealNotLogged",
        entryId: "entry-1",
        dateKey: "2026-09-03",
        weekStartKey: expect.any(String),
        name: "Lasagna",
      },
    ]);
  });

  it("only returns undismissed notifications for the given household", async () => {
    await getActiveNotifications("household-42");

    expect(notificationFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { householdId: "household-42", dismissedAt: null, kind: { not: "RESTOCKED" } },
      }),
    );
  });

  // PERF-41: this read runs on every dashboard navigation, and unread rows
  // only ever clear by dismissal.
  it("reads at most the newest 100 rows and leaves retired RESTOCKED rows out of the query", async () => {
    await getActiveNotifications("household-1");

    expect(notificationFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ kind: { not: "RESTOCKED" } }),
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
    );
  });

  it("maps an EXPIRING_SOON row using the linked item's current name", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "notif-3",
        kind: "EXPIRING_SOON",
        inventoryItemId: "item-1",
        inventoryItem: { name: "Yogurt", expiresAtEstimated: false },
        mealPlanEntry: null,
      },
    ]);

    const notifications = await getActiveNotifications("household-1");

    expect(notifications).toEqual([
      { id: "notif-3", kind: "expiringSoon", itemId: "item-1", name: "Yogurt", estimated: false },
    ]);
  });

  // AUTO-7: carries the item's expiresAtEstimated flag through so the bell
  // can soften its wording (see notification-bell.tsx's notificationLabel).
  it("marks an EXPIRING_SOON row as estimated when its expiry is a shelf-life guess", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "notif-3",
        kind: "EXPIRING_SOON",
        inventoryItemId: "item-1",
        inventoryItem: { name: "Yogurt", expiresAtEstimated: true },
        mealPlanEntry: null,
      },
    ]);

    const notifications = await getActiveNotifications("household-1");

    expect(notifications).toEqual([
      { id: "notif-3", kind: "expiringSoon", itemId: "item-1", name: "Yogurt", estimated: true },
    ]);
  });

  it("drops an EXPIRING_SOON row whose inventory item no longer exists", async () => {
    notificationFindManyMock.mockResolvedValue([
      { id: "notif-3", kind: "EXPIRING_SOON", inventoryItemId: "item-1", inventoryItem: null, mealPlanEntry: null },
    ]);

    expect(await getActiveNotifications("household-1")).toEqual([]);
  });

  it("always drops legacy RESTOCKED rows (the trigger is retired)", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "notif-4",
        kind: "RESTOCKED",
        inventoryItemId: "item-1",
        inventoryItem: { name: "Eggs" },
        mealPlanEntry: null,
        shoppingList: null,
      },
    ]);

    expect(await getActiveNotifications("household-1")).toEqual([]);
  });

  it("maps a LIST_CLEARED row using the linked list's current name", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "notif-5",
        kind: "LIST_CLEARED",
        shoppingListId: "list-1",
        inventoryItem: null,
        mealPlanEntry: null,
        shoppingList: { name: "Weekly shop" },
      },
    ]);

    const notifications = await getActiveNotifications("household-1");

    expect(notifications).toEqual([
      { id: "notif-5", kind: "listCleared", shoppingListId: "list-1", name: "Weekly shop" },
    ]);
  });

  it("maps a PRICE_SPIKE row using the linked item's current name and stored percentage", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "notif-6",
        kind: "PRICE_SPIKE",
        inventoryItemId: "item-1",
        priceIncreasePercent: 42,
        inventoryItem: { name: "Coffee", expiresAtEstimated: false },
        mealPlanEntry: null,
        shoppingList: null,
      },
    ]);

    expect(await getActiveNotifications("household-1")).toEqual([
      { id: "notif-6", kind: "priceSpike", itemId: "item-1", name: "Coffee", increasePercent: 42 },
    ]);
  });

  it("drops a PRICE_SPIKE row whose inventory item no longer exists", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "notif-6",
        kind: "PRICE_SPIKE",
        inventoryItemId: "item-1",
        priceIncreasePercent: 42,
        inventoryItem: null,
        mealPlanEntry: null,
        shoppingList: null,
      },
    ]);

    expect(await getActiveNotifications("household-1")).toEqual([]);
  });

  it("drops a LIST_CLEARED row whose shopping list no longer exists", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "notif-5",
        kind: "LIST_CLEARED",
        shoppingListId: "list-1",
        inventoryItem: null,
        mealPlanEntry: null,
        shoppingList: null,
      },
    ]);

    expect(await getActiveNotifications("household-1")).toEqual([]);
  });
});

describe("syncPutAwayReminders", () => {
  // System time is 2026-09-05T12:00Z (see beforeEach).
  const fourHoursAgo = new Date("2026-09-05T08:00:00.000Z");
  const oneHourAgo = new Date("2026-09-05T11:00:00.000Z");

  function listWith(items: { checkedOffAt: Date | null; checkedOffByUserId: string | null }[], remindedAt: Date | null = null) {
    return { id: "list-1", name: "Weekly shop", putAwayRemindedAt: remindedAt, items };
  }

  it("claims the trip, files a bell row and pushes only the member who ticked the rows", async () => {
    shoppingListFindManyMock.mockResolvedValue([
      listWith([
        { checkedOffAt: fourHoursAgo, checkedOffByUserId: "user-2" },
        { checkedOffAt: oneHourAgo, checkedOffByUserId: "user-2" },
      ]),
    ]);

    await syncPutAwayReminders("household-1");

    // Household-scoped query for lists still in play.
    expect(shoppingListFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ householdId: "household-1", status: { in: ["ACTIVE", "COMPLETED"] } }),
      }),
    );
    // Claimed against the value this run read, so an overlapping run can't
    // remind for the same trip twice.
    expect(shoppingListUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "list-1", householdId: "household-1", putAwayRemindedAt: null },
      data: { putAwayRemindedAt: new Date("2026-09-05T12:00:00.000Z") },
    });
    expect(notificationCreateMock).toHaveBeenCalledWith({
      data: { householdId: "household-1", kind: "PUT_AWAY_REMINDER", shoppingListId: "list-1" },
    });
    expect(sendPushToHouseholdMembersMock).toHaveBeenCalledWith("household-1", ["user-2"], {
      title: "Put away your shopping?",
      body: "2 items from Weekly shop",
      url: "/dashboard/shopping-list/list-1?putAway=1",
    });
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("reminds about rows a receipt priced without a tick, and queries for them", async () => {
    shoppingListFindManyMock.mockResolvedValue([
      {
        id: "list-1",
        name: "Weekly shop",
        putAwayRemindedAt: null,
        items: [{ checkedOffAt: null, priceRecordedAt: fourHoursAgo, checkedOffByUserId: "user-3" }],
      },
    ]);

    await syncPutAwayReminders("household-1");

    expect(shoppingListFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          items: {
            some: expect.objectContaining({
              OR: [{ checkedOffAt: { gte: expect.any(Date) } }, { checkedOffAt: null, priceRecordedAt: { gte: expect.any(Date) } }],
            }),
          },
        }),
      }),
    );
    expect(sendPushToHouseholdMembersMock).toHaveBeenCalledWith("household-1", ["user-3"], expect.anything());
  });

  it("reminds the whole household when a row was ticked from a share link", async () => {
    shoppingListFindManyMock.mockResolvedValue([listWith([{ checkedOffAt: fourHoursAgo, checkedOffByUserId: null }])]);

    await syncPutAwayReminders("household-1");

    expect(sendPushToHouseholdMock).toHaveBeenCalledWith(
      "household-1",
      expect.objectContaining({ body: "1 item from Weekly shop" }),
    );
    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });

  it("stays quiet for a trip that's too recent or was already reminded", async () => {
    shoppingListFindManyMock.mockResolvedValue([
      listWith([{ checkedOffAt: oneHourAgo, checkedOffByUserId: "user-2" }]),
      { ...listWith([{ checkedOffAt: fourHoursAgo, checkedOffByUserId: "user-2" }], oneHourAgo), id: "list-2" },
    ]);

    await syncPutAwayReminders("household-1");

    expect(shoppingListUpdateManyMock).not.toHaveBeenCalled();
    expect(notificationCreateMock).not.toHaveBeenCalled();
    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });

  it("sends nothing when another run already claimed the trip", async () => {
    shoppingListFindManyMock.mockResolvedValue([listWith([{ checkedOffAt: fourHoursAgo, checkedOffByUserId: "user-2" }])]);
    shoppingListUpdateManyMock.mockResolvedValue({ count: 0 });

    await syncPutAwayReminders("household-1");

    expect(notificationCreateMock).not.toHaveBeenCalled();
    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });

  it("pushes again but doesn't stack a second bell row while one is still undismissed", async () => {
    shoppingListFindManyMock.mockResolvedValue([listWith([{ checkedOffAt: fourHoursAgo, checkedOffByUserId: "user-2" }])]);
    notificationFindFirstMock.mockResolvedValue({ id: "existing" });

    await syncPutAwayReminders("household-1");

    expect(notificationCreateMock).not.toHaveBeenCalled();
    expect(sendPushToHouseholdMembersMock).toHaveBeenCalled();
  });
});

describe("getActiveNotifications — put-away reminder", () => {
  it("maps a PUT_AWAY_REMINDER row to its list", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "notif-7",
        kind: "PUT_AWAY_REMINDER",
        shoppingListId: "list-1",
        inventoryItem: null,
        mealPlanEntry: null,
        shoppingList: { name: "Weekly shop" },
      },
    ]);

    expect(await getActiveNotifications("household-1")).toEqual([
      { id: "notif-7", kind: "putAwayReminder", shoppingListId: "list-1", name: "Weekly shop" },
    ]);
  });
});

describe("syncTonightsDinnerNudge", () => {
  // System time is 2026-09-05T12:00Z (see beforeEach).
  const today = new Date("2026-09-05");
  const optedIn = [{ id: "user-1" }, { id: "user-2" }];

  it("does nothing, and never even reads the plan, while nobody has opted in (the default)", async () => {
    await syncTonightsDinnerNudge("household-1");

    expect(userFindManyMock).toHaveBeenCalledWith({
      where: { tonightsDinnerNudge: true, memberships: { some: { householdId: "household-1" } } },
      select: { id: true },
    });
    expect(mealPlanEntryFindManyMock).not.toHaveBeenCalled();
    expect(notificationCreateMock).not.toHaveBeenCalled();
    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });

  it("stays silent on a day with nothing planned or everything already cooked", async () => {
    userFindManyMock.mockResolvedValue(optedIn);
    mealPlanEntryFindManyMock.mockResolvedValue([]);

    await syncTonightsDinnerNudge("household-1");

    // The query itself excludes cooked entries, so an all-cooked day is an
    // empty result; and it is household- and day-scoped.
    expect(mealPlanEntryFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { mealPlan: { householdId: "household-1" }, date: today, consumedAt: null },
      }),
    );
    expect(notificationCreateMock).not.toHaveBeenCalled();
    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });

  it("files one household-scoped entry listing the day's meals and pushes only the opted-in members", async () => {
    userFindManyMock.mockResolvedValue(optedIn);
    mealPlanEntryFindManyMock.mockResolvedValue([
      { freeformName: null, recipe: { name: "Lasagna" } },
      { freeformName: "Leftover soup", recipe: null },
    ]);

    await syncTonightsDinnerNudge("household-1");

    expect(notificationCreateMock).toHaveBeenCalledTimes(1);
    expect(notificationCreateMock).toHaveBeenCalledWith({
      data: {
        householdId: "household-1",
        kind: "TONIGHTS_DINNER",
        tonightsDinnerDate: today,
        mealNames: ["Lasagna", "Leftover soup"],
      },
    });
    expect(sendPushToHouseholdMembersMock).toHaveBeenCalledWith("household-1", ["user-1", "user-2"], {
      title: "On the menu today",
      body: "Lasagna, Leftover soup",
      url: "/dashboard/meal-planning?week=2026-08-31",
    });
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("sends nothing when today's nudge already exists (a repeat or racing run)", async () => {
    userFindManyMock.mockResolvedValue(optedIn);
    mealPlanEntryFindManyMock.mockResolvedValue([{ freeformName: "Tacos", recipe: null }]);
    notificationCreateMock.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" }),
    );

    await syncTonightsDinnerNudge("household-1");

    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });

  it("rethrows any other create failure", async () => {
    userFindManyMock.mockResolvedValue(optedIn);
    mealPlanEntryFindManyMock.mockResolvedValue([{ freeformName: "Tacos", recipe: null }]);
    notificationCreateMock.mockRejectedValue(new Error("db down"));

    await expect(syncTonightsDinnerNudge("household-1")).rejects.toThrow("db down");
    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });
});

describe("syncTaskDueNudge", () => {
  // System time is 2026-09-05T12:00Z (see beforeEach).
  const today = new Date("2026-09-05");
  const optedIn = [{ id: "user-1" }, { id: "user-2" }];
  const base = {
    dueDate: null,
    completedAt: null,
    recurrenceIntervalDays: null,
    createdAt: new Date("2026-08-01T10:00:00Z"),
    recurrenceAnchorAt: null,
    skippedUntil: null,
    assignedToMember: null,
  };
  const anna = { userId: "user-1" };
  const ben = { userId: "user-3" };

  it("does nothing, and never reads the tasks, while nobody has opted in (the default)", async () => {
    await syncTaskDueNudge("household-1");

    expect(userFindManyMock).toHaveBeenCalledWith({
      where: { taskDueNudge: true, memberships: { some: { householdId: "household-1" } } },
      select: { id: true },
    });
    expect(householdTaskFindManyMock).not.toHaveBeenCalled();
    expect(notificationCreateMock).not.toHaveBeenCalled();
    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });

  it("stays silent when no open task is due", async () => {
    userFindManyMock.mockResolvedValue(optedIn);
    householdTaskFindManyMock.mockResolvedValue([
      { ...base, title: "Later", dueDate: new Date("2026-09-06") },
      { ...base, title: "No date" },
    ]);

    await syncTaskDueNudge("household-1");

    expect(householdTaskFindManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ householdId: "household-1" }) }));
    expect(notificationCreateMock).not.toHaveBeenCalled();
    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });

  it("files one household entry of today's and overdue open tasks, leaving out completed and skipped ones", async () => {
    userFindManyMock.mockResolvedValue(optedIn);
    householdTaskFindManyMock.mockResolvedValue([
      { ...base, title: "Take out bins", dueDate: new Date("2026-09-05"), assignedToMember: anna },
      { ...base, title: "Pay the rent", dueDate: new Date("2026-09-01") },
      { ...base, title: "Already done", dueDate: new Date("2026-09-05"), completedAt: new Date("2026-09-05T08:00:00Z") },
      {
        ...base,
        title: "Skipped weekly",
        recurrenceIntervalDays: 7,
        completedAt: new Date("2026-08-20T08:00:00Z"),
        skippedUntil: new Date("2026-09-08T00:00:00Z"),
      },
      {
        ...base,
        title: "Ticked repeat",
        recurrenceIntervalDays: 3,
        completedAt: new Date("2026-09-05T08:00:00Z"),
      },
      {
        ...base,
        title: "Water plants",
        recurrenceIntervalDays: 3,
        completedAt: new Date("2026-08-30T08:00:00Z"),
        assignedToMember: ben,
      },
    ]);

    await syncTaskDueNudge("household-1");

    expect(notificationCreateMock).toHaveBeenCalledTimes(1);
    expect(notificationCreateMock).toHaveBeenCalledWith({
      data: {
        householdId: "household-1",
        kind: "TASK_DUE",
        taskDueDate: today,
        // Longest overdue first. The assignee is stored as a user id ("" =
        // unassigned), never a display name, so the name can't outlive the
        // member in this never-deleted row.
        taskLines: ["Pay the rent", "Water plants", "Take out bins"],
        taskAssigneeIds: ["", "user-3", "user-1"],
      },
    });
  });

  it("never reads or stores an assignee's display name", async () => {
    userFindManyMock.mockResolvedValue(optedIn);
    householdTaskFindManyMock.mockResolvedValue([
      { ...base, title: "Take out bins", dueDate: new Date("2026-09-05"), assignedToMember: anna },
    ]);

    await syncTaskDueNudge("household-1");

    const query = householdTaskFindManyMock.mock.calls[0][0];
    expect(query.select.assignedToMember).toEqual({ select: { userId: true } });
  });

  it("pushes only opted-in members who have a listed task, naming only their own", async () => {
    // user-3 (Ben) has a task but has not opted in; user-2 opted in with nothing assigned.
    userFindManyMock.mockResolvedValue(optedIn);
    householdTaskFindManyMock.mockResolvedValue([
      { ...base, title: "Take out bins", dueDate: new Date("2026-09-05"), assignedToMember: anna },
      { ...base, title: "Vacuum", dueDate: new Date("2026-09-04"), assignedToMember: anna },
      { ...base, title: "Fix shelf", dueDate: new Date("2026-09-05"), assignedToMember: ben },
      { ...base, title: "Unassigned", dueDate: new Date("2026-09-05") },
    ]);

    await syncTaskDueNudge("household-1");

    expect(sendPushToHouseholdMembersMock).toHaveBeenCalledTimes(1);
    expect(sendPushToHouseholdMembersMock).toHaveBeenCalledWith("household-1", ["user-1"], {
      title: "Tasks due today",
      body: "Vacuum, Take out bins",
      url: "/dashboard/tasks",
    });
    expect(sendPushToHouseholdMock).not.toHaveBeenCalled();
  });

  it("files the entry but pushes nobody when no listed task is assigned to an opted-in member", async () => {
    userFindManyMock.mockResolvedValue(optedIn);
    householdTaskFindManyMock.mockResolvedValue([
      { ...base, title: "Unassigned", dueDate: new Date("2026-09-05") },
      { ...base, title: "Fix shelf", dueDate: new Date("2026-09-05"), assignedToMember: ben },
    ]);

    await syncTaskDueNudge("household-1");

    expect(notificationCreateMock).toHaveBeenCalledTimes(1);
    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });

  it("sends nothing when today's entry already exists (a second run the same day)", async () => {
    userFindManyMock.mockResolvedValue(optedIn);
    householdTaskFindManyMock.mockResolvedValue([
      { ...base, title: "Take out bins", dueDate: new Date("2026-09-05"), assignedToMember: anna },
    ]);
    notificationCreateMock.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" }),
    );

    await syncTaskDueNudge("household-1");

    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });

  it("rethrows any other create failure", async () => {
    userFindManyMock.mockResolvedValue(optedIn);
    householdTaskFindManyMock.mockResolvedValue([{ ...base, title: "Bins", dueDate: new Date("2026-09-05") }]);
    notificationCreateMock.mockRejectedValue(new Error("db down"));

    await expect(syncTaskDueNudge("household-1")).rejects.toThrow("db down");
    expect(sendPushToHouseholdMembersMock).not.toHaveBeenCalled();
  });
});

describe("syncTaskDueNudge on the household's local day", () => {
  // "Today" and "open" follow the zone the Tasks page would show the
  // opted-in members (their push subscriptions' zone), not the UTC date.
  // Every task here is unassigned, so the lines are just the titles.
  const optedIn = [{ id: "user-1" }, { id: "user-2" }];
  const base = {
    dueDate: null,
    completedAt: null,
    recurrenceIntervalDays: null,
    createdAt: new Date("2026-08-01T10:00:00Z"),
    recurrenceAnchorAt: null,
    skippedUntil: null,
    assignedToMember: null,
  };
  const stockholm = [{ timeZone: "Europe/Stockholm" }];
  const filed = () => notificationCreateMock.mock.calls.map((call) => call[0].data);

  beforeEach(() => {
    userFindManyMock.mockResolvedValue(optedIn);
  });

  it("leaves out a daily chore ticked just after local midnight (still late evening in UTC)", async () => {
    pushSubscriptionFindManyMock.mockResolvedValue(stockholm);
    householdTaskFindManyMock.mockResolvedValue([
      { ...base, title: "Bins", dueDate: new Date("2026-09-05") },
      // 00:10 on 5 Sep in Stockholm (CEST, UTC+2), 22:10 on 4 Sep in UTC.
      { ...base, title: "Feed the cat", recurrenceIntervalDays: 1, completedAt: new Date("2026-09-04T22:10:00Z") },
    ]);

    // The 06:00 local morning run.
    await syncTaskDueNudge("household-1", new Date("2026-09-05T04:00:00Z"));

    expect(filed()).toEqual([
      expect.objectContaining({ taskDueDate: new Date("2026-09-05"), taskLines: ["Bins"] }),
    ]);
  });

  it("uses the local date when it is already tomorrow there (UTC+2 at 23:30 UTC)", async () => {
    pushSubscriptionFindManyMock.mockResolvedValue(stockholm);
    householdTaskFindManyMock.mockResolvedValue([{ ...base, title: "Bins", dueDate: new Date("2026-09-06") }]);

    await syncTaskDueNudge("household-1", new Date("2026-09-05T23:30:00Z"));

    expect(householdTaskFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          householdId: "household-1",
          OR: [{ recurrenceIntervalDays: { not: null } }, { completedAt: null, dueDate: { lte: new Date("2026-09-06") } }],
        },
      }),
    );
    expect(filed()).toEqual([expect.objectContaining({ taskDueDate: new Date("2026-09-06"), taskLines: ["Bins"] })]);
  });

  it("keeps a daily chore closed until local midnight on the night DST ends", async () => {
    pushSubscriptionFindManyMock.mockResolvedValue(stockholm);
    householdTaskFindManyMock.mockResolvedValue([
      // 00:30 CEST on 25 Oct, the day the clocks go back; next due 00:00 CET on 26 Oct (23:00Z).
      { ...base, title: "Feed the cat", recurrenceIntervalDays: 1, completedAt: new Date("2026-10-24T22:30:00Z") },
    ]);

    // 23:30 CET on 25 Oct: not due again yet.
    await syncTaskDueNudge("household-1", new Date("2026-10-25T22:30:00Z"));
    expect(notificationCreateMock).not.toHaveBeenCalled();

    // 00:30 CET on 26 Oct: open again, and filed under the local date.
    await syncTaskDueNudge("household-1", new Date("2026-10-25T23:30:00Z"));
    expect(filed()).toEqual([
      expect.objectContaining({ taskDueDate: new Date("2026-10-26"), taskLines: ["Feed the cat"] }),
    ]);
  });

  it("follows the zone most of the opted-in members' devices report, ignoring unknown zones", async () => {
    pushSubscriptionFindManyMock.mockResolvedValue([
      { timeZone: "Not/AZone" },
      { timeZone: "America/New_York" },
      { timeZone: "Europe/Stockholm" },
      { timeZone: "Europe/Stockholm" },
    ]);
    householdTaskFindManyMock.mockResolvedValue([{ ...base, title: "Bins", dueDate: new Date("2026-09-06") }]);

    await syncTaskDueNudge("household-1", new Date("2026-09-05T23:30:00Z"));

    expect(pushSubscriptionFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: { in: ["user-1", "user-2"] }, timeZone: { not: null } } }),
    );
    expect(filed()).toEqual([expect.objectContaining({ taskDueDate: new Date("2026-09-06") })]);
  });

  it("lists the coming local day, never a nearly-over one, west of UTC (UTC-8 at the 06:00 UTC run)", async () => {
    pushSubscriptionFindManyMock.mockResolvedValue([{ timeZone: "America/Los_Angeles" }]);
    householdTaskFindManyMock.mockResolvedValue([
      { ...base, title: "Pay the rent", dueDate: new Date("2026-11-30") },
      { ...base, title: "Bins", dueDate: new Date("2026-12-01") },
      // 10:00 PST on 30 Nov: closed now (22:00 PST), open again from local midnight.
      { ...base, title: "Feed the cat", recurrenceIntervalDays: 1, completedAt: new Date("2026-11-30T18:00:00Z") },
      { ...base, title: "Next week", dueDate: new Date("2026-12-02") },
    ]);

    // 06:00 UTC on 1 Dec is 22:00 PST on 30 Nov.
    await syncTaskDueNudge("household-1", new Date("2026-12-01T06:00:00Z"));

    expect(filed()).toEqual([
      expect.objectContaining({ taskDueDate: new Date("2026-12-01"), taskLines: ["Pay the rent", "Bins", "Feed the cat"] }),
    ]);
  });

  it("judges a repeating task open by its local midnight, not UTC's", async () => {
    pushSubscriptionFindManyMock.mockResolvedValue(stockholm);
    householdTaskFindManyMock.mockResolvedValue([
      // Ticked on 5 Sep; open again from 00:00 CEST on 6 Sep (22:00Z), which in
      // UTC terms is not until 00:00Z. Pins the zone passed to isTaskOpen.
      { ...base, title: "Feed the cat", recurrenceIntervalDays: 1, completedAt: new Date("2026-09-05T10:00:00Z") },
    ]);

    await syncTaskDueNudge("household-1", new Date("2026-09-05T23:30:00Z"));

    expect(filed()).toEqual([
      expect.objectContaining({ taskDueDate: new Date("2026-09-06"), taskLines: ["Feed the cat"] }),
    ]);
  });

  it("orders by the local due day (longest overdue first)", async () => {
    pushSubscriptionFindManyMock.mockResolvedValue(stockholm);
    householdTaskFindManyMock.mockResolvedValue([
      // Never ticked, anchored at 00:30 CEST on 5 Sep: due 5 Sep locally,
      // 4 Sep in UTC. Pins the zone passed to getTaskDueDay.
      { ...base, title: "Water plants", recurrenceIntervalDays: 3, createdAt: new Date("2026-09-04T22:30:00Z") },
      { ...base, title: "Pay the rent", dueDate: new Date("2026-09-04") },
    ]);

    await syncTaskDueNudge("household-1", new Date("2026-09-05T23:30:00Z"));

    expect(filed()).toEqual([expect.objectContaining({ taskLines: ["Pay the rent", "Water plants"] })]);
  });

  it("lets the newest device break a tie between zones", async () => {
    // Rows come newest first. 23:30 UTC on 5 Sep is 6 Sep in Stockholm but
    // still 5 Sep in New York, so a task dated 6 Sep is listed only on Stockholm's day.
    householdTaskFindManyMock.mockResolvedValue([{ ...base, title: "Bins", dueDate: new Date("2026-09-06") }]);
    const now = new Date("2026-09-05T23:30:00Z");

    pushSubscriptionFindManyMock.mockResolvedValue([{ timeZone: "America/New_York" }, { timeZone: "Europe/Stockholm" }]);
    await syncTaskDueNudge("household-1", now);
    expect(notificationCreateMock).not.toHaveBeenCalled();

    pushSubscriptionFindManyMock.mockResolvedValue([{ timeZone: "Europe/Stockholm" }, { timeZone: "America/New_York" }]);
    await syncTaskDueNudge("household-1", now);
    expect(filed()).toEqual([expect.objectContaining({ taskDueDate: new Date("2026-09-06") })]);
  });

  it("falls back to the UTC date when no device has reported a zone", async () => {
    householdTaskFindManyMock.mockResolvedValue([{ ...base, title: "Bins", dueDate: new Date("2026-09-06") }]);

    await syncTaskDueNudge("household-1", new Date("2026-09-05T23:30:00Z"));

    expect(notificationCreateMock).not.toHaveBeenCalled();
  });
});

describe("getActiveNotifications (tasks due today)", () => {
  const taskDueRow = (overrides: Record<string, unknown> = {}) => ({
    id: "n1",
    kind: "TASK_DUE",
    taskLines: ["Bins", "Vacuum", "Fix shelf"],
    taskAssigneeIds: ["user-1", "", "user-gone"],
    createdAt: new Date("2026-09-05T06:00:00Z"),
    dismissedAt: null,
    inventoryItem: null,
    mealPlanEntry: null,
    shoppingList: null,
    ...overrides,
  });

  it("resolves each assignee's current name among the household's members, scoped to that household", async () => {
    notificationFindManyMock.mockResolvedValue([taskDueRow()]);
    householdMemberFindManyMock.mockResolvedValue([{ userId: "user-1", user: { displayName: "Anna" } }]);

    expect(await getActiveNotifications("household-42")).toEqual([
      {
        id: "n1",
        kind: "taskDue",
        lines: [
          { title: "Bins", assignee: { name: "Anna" } },
          { title: "Vacuum", assignee: null },
          // Left the household or deleted their account: no name to show.
          { title: "Fix shelf", assignee: { name: null } },
        ],
      },
    ]);
    // Only members of *this* household count, so someone who left (their
    // membership row is gone) never resolves, even if they're still a
    // member somewhere else.
    expect(householdMemberFindManyMock).toHaveBeenCalledWith({
      where: { householdId: "household-42", userId: { in: ["user-1", "user-gone"] } },
      select: { userId: true, user: { select: { displayName: true } } },
    });
  });

  it("shows the name as it is now, not as it was when the entry was filed", async () => {
    notificationFindManyMock.mockResolvedValue([taskDueRow({ taskLines: ["Bins"], taskAssigneeIds: ["user-1"] })]);
    householdMemberFindManyMock.mockResolvedValue([{ userId: "user-1", user: { displayName: "Anna-Karin" } }]);

    const [item] = await getActiveNotifications("household-1");
    expect(item).toMatchObject({ lines: [{ title: "Bins", assignee: { name: "Anna-Karin" } }] });
  });

  it("skips the member lookup when no listed task had an assignee", async () => {
    notificationFindManyMock.mockResolvedValue([taskDueRow({ taskAssigneeIds: ["", "", ""] })]);

    const [item] = await getActiveNotifications("household-1");
    expect(item).toMatchObject({ lines: [{ assignee: null }, { assignee: null }, { assignee: null }] });
    expect(householdMemberFindManyMock).not.toHaveBeenCalled();
  });

  it("treats a line with no matching id as unassigned", async () => {
    notificationFindManyMock.mockResolvedValue([taskDueRow({ taskLines: ["Bins", "Vacuum"], taskAssigneeIds: [] })]);

    const [item] = await getActiveNotifications("household-1");
    expect(item).toMatchObject({ lines: [{ title: "Bins", assignee: null }, { title: "Vacuum", assignee: null }] });
  });

  it("resolves names the same way in the notification history", async () => {
    notificationFindManyMock.mockResolvedValue([taskDueRow()]);
    householdMemberFindManyMock.mockResolvedValue([{ userId: "user-1", user: { displayName: "Anna" } }]);

    const [item] = await getNotificationHistory("household-42");
    expect(item).toMatchObject({
      kind: "taskDue",
      lines: [
        { title: "Bins", assignee: { name: "Anna" } },
        { title: "Vacuum", assignee: null },
        { title: "Fix shelf", assignee: { name: null } },
      ],
    });
    expect(householdMemberFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { householdId: "household-42", userId: { in: ["user-1", "user-gone"] } } }),
    );
  });
});

describe("getActiveNotifications (tonight's dinner)", () => {
  it("maps a TONIGHTS_DINNER row to the meal names and its week", async () => {
    notificationFindManyMock.mockResolvedValue([
      {
        id: "n1",
        kind: "TONIGHTS_DINNER",
        tonightsDinnerDate: new Date("2026-09-05"),
        mealNames: ["Lasagna", "Salad"],
        inventoryItem: null,
        mealPlanEntry: null,
        shoppingList: null,
      },
    ]);

    expect(await getActiveNotifications("household-1")).toEqual([
      { id: "n1", kind: "tonightsDinner", weekStartKey: "2026-08-31", names: ["Lasagna", "Salad"] },
    ]);
  });
});

describe("findHouseholdIdsWithSyncCandidates", () => {
  it("runs one household query per trigger and returns the union without duplicates", async () => {
    householdFindManyMock
      .mockResolvedValueOnce([{ id: "h1" }, { id: "h2" }])
      .mockResolvedValueOnce([{ id: "h2" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "h3" }, { id: "h1" }])
      .mockResolvedValueOnce([{ id: "h4" }])
      .mockResolvedValueOnce([{ id: "h5" }, { id: "h4" }]);

    const ids = await findHouseholdIdsWithSyncCandidates(new Date("2026-03-10T06:00:00Z"));

    expect(householdFindManyMock).toHaveBeenCalledTimes(6);
    expect([...ids].sort()).toEqual(["h1", "h2", "h3", "h4", "h5"]);
  });

  it("returns nothing when no household has work", async () => {
    householdFindManyMock.mockResolvedValue([]);

    expect(await findHouseholdIdsWithSyncCandidates()).toEqual([]);
  });

  it("filters each trigger with the same predicate as its sync", async () => {
    householdFindManyMock.mockResolvedValue([]);
    const now = new Date("2026-03-10T06:00:00Z");

    await findHouseholdIdsWithSyncCandidates(now);

    const wheres = householdFindManyMock.mock.calls.map((call) => call[0].where);
    expect(wheres[0].mealPlans.some.entries.some).toEqual({
      date: { lt: new Date("2026-03-10") },
      consumedAt: null,
      notification: null,
    });
    expect(wheres[1].inventoryItems.some.quantity).toEqual({ gt: 0 });
    expect(wheres[1].inventoryItems.some.expiresAt.lte.getTime()).toBeGreaterThan(now.getTime());
    expect(wheres[2].shoppingLists.some.status).toEqual({ in: ["ACTIVE", "COMPLETED"] });
    expect(wheres[2].shoppingLists.some.items.some).toMatchObject({ purchased: true, putAwayAt: null });
    expect(wheres[3].members.some.user).toEqual({ tonightsDinnerNudge: true });
    expect(wheres[3].mealPlans.some.entries.some).toEqual({ date: new Date("2026-03-10"), consumedAt: null });
    expect(wheres[4].members.some.user).toEqual({ taskDueNudge: true });
    expect(wheres[4].tasks.some.OR).toEqual([
      { recurrenceIntervalDays: { not: null } },
      // A day ahead of the UTC date: a zone east of UTC is already on it.
      { completedAt: null, dueDate: { lte: new Date("2026-03-11") } },
    ]);
    // GAP-88a: from the UTC date to two days on (a zone a day ahead, plus
    // "the day before"'s day of lookahead).
    expect(wheres[5]).toEqual({
      members: { some: { user: { eventReminderNudge: true } } },
      events: {
        some: {
          reminder: { not: null },
          date: { lte: new Date("2026-03-12") },
          OR: [{ recurrence: { not: null } }, { date: { gte: new Date("2026-03-10") } }],
        },
      },
    });
  });
});
