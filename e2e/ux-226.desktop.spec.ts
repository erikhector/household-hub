import { expect, test } from "@playwright/test";
import { format } from "@/lib/i18n/format";
import { en } from "@/lib/i18n/dictionaries/en";
import { uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { cutOff, dismissCookieNotice, openBell } from "./ui";

// UX-226: the sidebar's bell cut every message to one line in its narrow
// panel ("Fullkornsknäckebröd is…"), with no way to read the rest. Also runs
// in `landscape` and `tablet` (playwright.config.ts), where the ✕ beside the
// message is a full 44 px wide. The phone's bell and the 200% text checks are
// in text-size.mobile.spec.ts.
const ITEM = { id: uniqueId("e2e-ux226-item"), name: "Fullkornsknäckebröd" };
const NOTIFICATION = uniqueId("e2e-ux226-out");

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Pantry', 0, 'pcs', now())`,
      [ITEM.id, E2E_HOUSEHOLD.id, ITEM.name],
    );
    await client.query(
      `INSERT INTO "Notification" (id, "householdId", kind, "inventoryItemId") VALUES ($1, $2, 'OUT_OF_STOCK', $3)`,
      [NOTIFICATION, E2E_HOUSEHOLD.id, ITEM.id],
    );
  });
});

test.afterEach(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "Notification" WHERE id = $1 AND "householdId" = $2`, [NOTIFICATION, E2E_HOUSEHOLD.id]);
    await client.query(`DELETE FROM "InventoryItem" WHERE id = $1 AND "householdId" = $2`, [ITEM.id, E2E_HOUSEHOLD.id]);
  });
});

test("the sidebar bell shows a notification's whole message", async ({ page }) => {
  const label = format(en.notifications.outOfStock, { name: ITEM.name });
  await openBell(page, false);
  const message = page.getByRole("menuitem", { name: label }).getByText(label, { exact: true });
  await expect.poll(() => cutOff(message), { message: "px of the message cut off", timeout: 20_000 }).toBeLessThan(0.5);
  const box = await message.evaluate((el) => ({
    clippedDown: el.scrollHeight > el.clientHeight,
    clippedRight: el.scrollWidth > el.clientWidth,
  }));
  expect(box).toEqual({ clippedDown: false, clippedRight: false });
});
