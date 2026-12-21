import { expect, test } from "@playwright/test";
import { uniqueId, withDb } from "./db";
import { en } from "../src/lib/i18n/dictionaries/en";
import { format } from "../src/lib/i18n/format";
import { E2E_HOUSEHOLD } from "./seed";
import { E2E_ITEM } from "./seed-data";
import { dismissCookieNotice, openBell } from "./ui";

// PERF-41: the bell's list is read on every dashboard navigation and alerts
// clear only by dismissal, so it stops at the newest 100. The badge doesn't
// need the real total: it says "9+" above nine.
const t = en.notifications;
const SEEDED = 150;
const LIMIT = 100;

let ids: string[] = [];

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  const prefix = uniqueId("perf41");
  ids = Array.from({ length: SEEDED }, (_, i) => `${prefix}-${i}`);
  await withDb(async (client) => {
    // Alerts other specs left in this worker's household would take places
    // in the list counted below.
    await client.query(`DELETE FROM "Notification" WHERE "householdId" = $1`, [E2E_HOUSEHOLD.id]);
    // One a minute going back from now: the newest 100 say "expiring", the
    // 50 past the cap say "out of stock", so the list shows which it kept.
    await client.query(
      `INSERT INTO "Notification" (id, "householdId", kind, "inventoryItemId", "createdAt")
       SELECT id, $2,
              (CASE WHEN n <= $4::int THEN 'EXPIRING_SOON' ELSE 'OUT_OF_STOCK' END)::"NotificationKind",
              $3, now() - n * interval '1 minute'
       FROM unnest($1::text[]) WITH ORDINALITY AS seeded(id, n)`,
      [ids, E2E_HOUSEHOLD.id, E2E_ITEM.id, LIMIT],
    );
  });
});

test.afterEach(async () => {
  // Unread rows put a count on the nav, which would break the worker's later
  // specs that look the nav up by its label.
  await withDb((client) =>
    client.query(`DELETE FROM "Notification" WHERE id = ANY($1) AND "householdId" = $2`, [ids, E2E_HOUSEHOLD.id]),
  );
});

test("the bell lists the newest 100 alerts and still counts 9+", async ({ page, isMobile }) => {
  const opener = await openBell(page, isMobile);
  await expect(opener).toContainText("9+");

  await expect(page.getByRole("menuitem", { name: t.dismiss, exact: true })).toHaveCount(LIMIT);
  await expect(page.getByRole("menuitem", { name: format(t.expiringSoon, { name: E2E_ITEM.name }) })).toHaveCount(LIMIT);
  await expect(page.getByRole("menuitem", { name: format(t.outOfStock, { name: E2E_ITEM.name }) })).toHaveCount(0);
});
