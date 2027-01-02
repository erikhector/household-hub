// UX-246: every push src/lib/notifications.ts sends reaches each recipient
// in their own language. Unlike notifications.test.ts, src/lib/push.ts runs
// for real here, down to a mocked web-push, since choosing the language per
// subscription happens there. Prisma is mocked, as in every test.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { db, webPushSendMock, scheduled } = vi.hoisted(() => {
  // push.ts reads the VAPID keys when it loads.
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = "test-public-key";
  process.env.VAPID_PRIVATE_KEY = "test-private-key";
  return {
    db: {
      notification: {
        findFirst: vi.fn(),
        findMany: vi.fn(),
        create: vi.fn(),
        createMany: vi.fn(),
        createManyAndReturn: vi.fn(),
      },
      mealPlanEntry: { findMany: vi.fn() },
      inventoryItem: { findUnique: vi.fn(), findMany: vi.fn() },
      shoppingList: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
      shoppingListItem: { findMany: vi.fn() },
      priceHistory: { findMany: vi.fn() },
      user: { findMany: vi.fn() },
      householdTask: { findMany: vi.fn() },
      pushSubscription: { findMany: vi.fn() },
    },
    webPushSendMock: vi.fn(),
    scheduled: [] as Array<() => unknown>,
  };
});
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("web-push", () => ({ setVapidDetails: vi.fn(), sendNotification: webPushSendMock }));
vi.mock("next/server", () => ({ after: (callback: () => unknown) => void scheduled.push(callback) }));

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
} = await import("@/lib/notifications");
const { prisma } = await import("@/lib/prisma");

const NOW = new Date("2026-09-05T12:00:00.000Z");

const subscription = (userId: string, locale: string) => ({
  id: `sub-${userId}`,
  userId,
  endpoint: userId,
  p256dh: "p",
  auth: "a",
  quietHoursStart: null as number | null,
  quietHoursEnd: null as number | null,
  timeZone: null as string | null,
  user: { locale },
});

let subscriptions: ReturnType<typeof subscription>[];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  scheduled.length = 0;
  subscriptions = [subscription("anna", "en"), subscription("bertil", "sv")];
  for (const model of Object.values(db)) {
    for (const [method, mock] of Object.entries(model)) {
      mock.mockResolvedValue(method === "findMany" ? [] : null);
    }
  }
  db.notification.createManyAndReturn.mockImplementation(async ({ data }) => data);
  db.shoppingList.updateMany.mockResolvedValue({ count: 1 });
  db.user.findMany.mockResolvedValue([{ id: "anna" }, { id: "bertil" }]);
  // Honours the two user filters push.ts uses, so a push for one member
  // doesn't reach the other here either.
  db.pushSubscription.findMany.mockImplementation(async ({ where }) =>
    subscriptions.filter(
      (sub) => (!where.userId?.in || where.userId.in.includes(sub.userId)) && where.userId?.not !== sub.userId,
    ),
  );
  webPushSendMock.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

// Runs what was handed to after(), then returns each user's pushes as
// [title, body] pairs.
async function pushesByUser() {
  await Promise.all(scheduled.splice(0).map((callback) => callback()));
  const byUser: Record<string, [string, string][]> = {};
  for (const [target, body] of webPushSendMock.mock.calls) {
    const { title, body: text } = JSON.parse(body);
    (byUser[target.endpoint] ??= []).push([title, text]);
  }
  return byUser;
}

const eggsRunOut = (actingUserId?: string) =>
  recordOutOfStockTransition(prisma, "household-1", "item-1", 1, 0, actingUserId);

describe("pushes in the recipient's language (UX-246)", () => {
  it("out of stock", async () => {
    db.inventoryItem.findUnique.mockResolvedValue({ name: "Egg" });

    await eggsRunOut();

    expect(await pushesByUser()).toEqual({
      anna: [["Out of stock", "Egg is out of stock"]],
      bertil: [["Slut i lager", "Egg har tagit slut"]],
    });
  });

  it("out of stock from a shelf scan, one item", async () => {
    await recordOutOfStockTransitions(prisma, "household-1", [
      { itemId: "a", name: "Egg", previousQuantity: 1, nextQuantity: 0 },
    ]);

    expect(await pushesByUser()).toEqual({
      anna: [["Out of stock", "Egg is out of stock"]],
      bertil: [["Slut i lager", "Egg har tagit slut"]],
    });
  });

  it("out of stock from a shelf scan, several items", async () => {
    await recordOutOfStockTransitions(prisma, "household-1", [
      { itemId: "a", name: "Egg", previousQuantity: 1, nextQuantity: 0 },
      { itemId: "b", name: "Milk", previousQuantity: 2, nextQuantity: 0 },
    ]);

    expect(await pushesByUser()).toEqual({
      anna: [["Out of stock", "2 items are out of stock"]],
      bertil: [["Slut i lager", "2 varor har tagit slut"]],
    });
  });

  it("list cleared", async () => {
    db.shoppingList.findUnique.mockResolvedValue({ name: "ICA" });

    await recordListClearedTransition(prisma, "household-1", "list-1", 1, 0);

    expect(await pushesByUser()).toEqual({
      anna: [["Shopping list cleared", "ICA is all checked off"]],
      bertil: [["Inköpslistan är avbockad", "ICA är helt avbockad"]],
    });
  });

  it("price jump", async () => {
    db.inventoryItem.findMany.mockResolvedValue([{ id: "item-1", name: "Milk" }]);
    db.priceHistory.findMany.mockResolvedValue(
      [10, 20, 30].map((days) => ({
        inventoryItemId: "item-1",
        price: 20,
        quantity: 1,
        unit: "pcs",
        date: new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000),
      })),
    );

    recordPriceSpikes("household-1", [
      { priceHistoryId: "new", inventoryItemId: "item-1", price: 35, quantity: 1, unit: "pcs" },
    ]);

    expect(await pushesByUser()).toEqual({
      anna: [["Price jump", "Milk cost 75% more than usual"]],
      bertil: [["Priset har stigit", "Milk kostade 75 % mer än vanligt"]],
    });
  });

  it("meal not logged, with and without a name", async () => {
    const date = new Date("2026-09-03T00:00:00.000Z");
    db.mealPlanEntry.findMany.mockResolvedValue([
      { id: "entry-1", date, freeformName: "Tacos", recipe: null },
      { id: "entry-2", date, freeformName: null, recipe: null },
    ]);

    await syncMealNotLoggedNotifications("household-1");

    expect(await pushesByUser()).toEqual({
      anna: [
        ["Did you forget to log a meal?", "Tacos"],
        ["Did you forget to log a meal?", "A planned meal was never marked as cooked"],
      ],
      bertil: [
        ["Glömde du registrera en måltid?", "Tacos"],
        ["Glömde du registrera en måltid?", "En planerad måltid markerades aldrig som lagad"],
      ],
    });
  });

  it("expiring soon, with a real and an estimated date", async () => {
    db.inventoryItem.findMany.mockResolvedValue([
      { id: "a", name: "Yogurt", expiresAtEstimated: false },
      { id: "b", name: "Salad", expiresAtEstimated: true },
    ]);

    await syncExpiringSoonNotifications("household-1");

    expect(await pushesByUser()).toEqual({
      anna: [
        ["Expiring soon", "Yogurt is expiring soon"],
        ["Expiring soon", "Salad is probably expiring soon"],
      ],
      bertil: [
        ["Går snart ut", "Yogurt går snart ut"],
        ["Går snart ut", "Salad går troligen snart ut"],
      ],
    });
  });

  // A tick with no user (share link) goes to the whole household, a tick by
  // known members only to them: two different senders in push.ts.
  it.each([
    { ticks: [null], en: "1 item from ICA", sv: "1 vara från ICA" },
    { ticks: ["anna", "bertil"], en: "2 items from ICA", sv: "2 varor från ICA" },
  ])("put away, ticked by $ticks", async ({ ticks, en, sv }) => {
    db.shoppingList.findMany.mockResolvedValue([
      {
        id: "list-1",
        name: "ICA",
        putAwayRemindedAt: null,
        items: ticks.map((checkedOffByUserId) => ({
          checkedOffAt: new Date(NOW.getTime() - 24 * 60 * 60 * 1000),
          priceRecordedAt: null,
          checkedOffByUserId,
        })),
      },
    ]);

    await syncPutAwayReminders("household-1", NOW);

    expect(await pushesByUser()).toEqual({
      anna: [["Put away your shopping?", en]],
      bertil: [["Dags att ställa in varorna?", sv]],
    });
  });

  it("on the menu today", async () => {
    db.mealPlanEntry.findMany.mockResolvedValue([{ freeformName: "Tacos", recipe: null }]);

    await syncTonightsDinnerNudge("household-1", NOW);

    expect(await pushesByUser()).toEqual({
      anna: [["On the menu today", "Tacos"]],
      bertil: [["På menyn idag", "Tacos"]],
    });
  });

  it("tasks due today", async () => {
    const task = (title: string, userId: string) => ({
      title,
      dueDate: new Date("2026-09-05"),
      completedAt: null,
      recurrenceIntervalDays: null,
      createdAt: new Date("2026-09-01"),
      recurrenceAnchorAt: null,
      skippedUntil: null,
      assignedToMember: { userId },
    });
    db.householdTask.findMany.mockResolvedValue([task("Bins", "anna"), task("Dishes", "bertil")]);

    await syncTaskDueNudge("household-1", NOW);

    expect(await pushesByUser()).toEqual({
      anna: [["Tasks due today", "Bins"]],
      bertil: [["Sysslor att göra idag", "Dishes"]],
    });
  });

  it("falls back to English for an unknown locale", async () => {
    subscriptions = [subscription("anna", "de"), subscription("bertil", "sv")];
    db.inventoryItem.findUnique.mockResolvedValue({ name: "Egg" });

    await eggsRunOut();

    expect(await pushesByUser()).toEqual({
      anna: [["Out of stock", "Egg is out of stock"]],
      bertil: [["Slut i lager", "Egg har tagit slut"]],
    });
  });

  it("still leaves out the acting user and a device in its quiet hours", async () => {
    subscriptions = [
      subscription("anna", "en"),
      subscription("bertil", "sv"),
      // 14:00 in Stockholm.
      { ...subscription("cilla", "sv"), quietHoursStart: 13, quietHoursEnd: 15, timeZone: "Europe/Stockholm" },
    ];
    db.inventoryItem.findUnique.mockResolvedValue({ name: "Egg" });

    await eggsRunOut("anna");

    expect(await pushesByUser()).toEqual({ bertil: [["Slut i lager", "Egg har tagit slut"]] });
  });
});
