import { expect, test, type Page } from "@playwright/test";
import { unique, uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  waitForDialogHistory,
} from "./ui";

// "Too many dialogs for small edits": a shopping row's amount changes in
// place (−/+ on a desktop, the amount's sheet on a phone) instead of
// ⋯ → Edit → field → Save, and the inventory bulk bar can set or clear an
// expiry date. Rows are written straight to Postgres and removed again
// (only this worker's household's rows).

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test.afterAll(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "ShoppingList" WHERE "householdId" = $1 AND id LIKE 'e2e-quick-%'`, [
      E2E_HOUSEHOLD.id,
    ]);
    await client.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND id LIKE 'e2e-quick-%'`, [
      E2E_HOUSEHOLD.id,
    ]);
  });
});

async function seedListRow(quantity: number) {
  const listId = uniqueId("e2e-quick-list");
  const itemId = uniqueId("e2e-quick-row");
  const name = unique("Oats");
  await withDb(async (client) => {
    await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      listId,
      E2E_HOUSEHOLD.id,
      unique("Quick list"),
    ]);
    await client.query(
      `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, quantity, unit, purchased)
       VALUES ($1, $2, $3, $4, 'pcs', false)`,
      [itemId, listId, name, quantity],
    );
  });
  return { path: `/dashboard/shopping-list/${listId}`, itemId, name };
}

async function rowQuantity(itemId: string) {
  return withDb(async (client) => {
    const { rows } = await client.query(`SELECT quantity FROM "ShoppingListItem" WHERE id = $1`, [itemId]);
    return Number(rows[0].quantity);
  });
}

test("a list row's amount changes from its sheet, without the edit dialog, and stays after a reload", async ({
  page,
}) => {
  const { path, itemId, name } = await seedListRow(2);
  await page.goto(path);

  const amount = page.getByRole("button", { name: `Change the amount of ${name} (2 pcs)` });
  await expectHydrated(amount);
  await expectRouterPatched(page);
  await expect(amount).toHaveText("× 2 pcs");
  // The checkbox still reads the whole line to a screen reader.
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${name} × 2 pcs`) })).toBeVisible();
  if (page.viewportSize()!.width < 640) {
    // M3: on a phone the amount is the stepper's only control on the row.
    const box = (await amount.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    await expect(page.getByRole("button", { name: `Increase ${name}` })).toBeHidden();
  }
  await expectNoHorizontalOverflow(page);

  await amount.click();
  const sheet = page.getByRole("dialog", { name });
  await sheet.getByRole("button", { name: `Increase ${name}` }).click();
  await sheet.getByRole("button", { name: `Increase ${name}` }).click();
  await expect(sheet.getByRole("status")).toHaveText("4 pcs");
  await sheet.getByRole("button", { name: "Done" }).click();
  await waitForDialogHistory(page);

  // Each tap saves at once; once the last one has landed, a reload keeps it.
  await expect.poll(() => rowQuantity(itemId)).toBe(4);
  await page.reload();
  await expect(page.getByRole("button", { name: `Change the amount of ${name} (4 pcs)` })).toHaveText("× 4 pcs");
});

test("a list row's − stops at the last step above zero", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 640, "the row's inline −/+ is the desktop layout");
  const { path, itemId, name } = await seedListRow(2);
  await page.goto(path);

  const decrease = page.getByRole("button", { name: `Decrease ${name}` });
  await expectHydrated(decrease);
  await decrease.click();
  await expect(page.getByRole("button", { name: `Change the amount of ${name} (1 pcs)` })).toHaveText("× 1");
  // At 1 pcs there's nothing left to step down to: removing the item is the
  // row's delete, not one tap too many on −.
  await expect(decrease).toBeDisabled();
  await page.getByRole("button", { name: `Increase ${name}` }).click();
  await expect.poll(() => rowQuantity(itemId)).toBe(2);
});

async function seedPantry(tag: string, count: number) {
  const ids: string[] = [];
  await withDb(async (client) => {
    for (let i = 0; i < count; i++) {
      const id = uniqueId("e2e-quick-inv");
      ids.push(id);
      await client.query(
        `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "lowStockThreshold",
           "expiresAt", "expiresAtEstimated", "updatedAt")
         VALUES ($1, $2, $3, 'Pantry', 3, 'pcs', 1, now() + interval '3 days', true, now())`,
        [id, E2E_HOUSEHOLD.id, `Jar ${tag} ${i}`],
      );
    }
  });
  return ids;
}

async function expiries(ids: string[]) {
  return withDb(async (client) => {
    const { rows } = await client.query(
      `SELECT to_char("expiresAt", 'YYYY-MM-DD') AS d, "expiresAtEstimated" AS est FROM "InventoryItem"
       WHERE id = ANY($1) ORDER BY id`,
      [ids],
    );
    return rows.map((row: { d: string | null; est: boolean }) => `${row.d ?? "none"}/${row.est}`);
  });
}

async function selectAllMatching(page: Page, tag: string) {
  await page.goto("/dashboard/inventory");
  const search = page.getByRole("searchbox").filter({ visible: true });
  await expect(search).toHaveCount(1);
  await search.fill(tag);
  const first = page.getByRole("checkbox", { name: `Select Jar ${tag} 0` }).filter({ visible: true });
  await expectHydrated(first);
  await first.check();
  await page.getByRole("checkbox", { name: `Select Jar ${tag} 1` }).filter({ visible: true }).check();
  await expect(page.getByText("2 items selected")).toBeVisible();
  await page.getByRole("combobox", { name: "Field to update" }).click();
  await page.getByRole("option", { name: "Expires on", exact: true }).click();
}

test("the bulk bar sets, then clears, the expiry date of the selected items", async ({ page }) => {
  const tag = uniqueTag();
  const ids = await seedPantry(tag, 2);

  await selectAllMatching(page, tag);
  // An empty date says what Apply would do.
  await expect(page.getByRole("button", { name: "Clear date" })).toBeVisible();
  await page.getByLabel("New value").fill("2030-01-15");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Updated Expires on for 2 items")).toBeVisible();
  // A typed date is a real one, no longer AUTO-7's estimate.
  await expect.poll(() => expiries(ids)).toEqual(["2030-01-15/false", "2030-01-15/false"]);

  await selectAllMatching(page, tag);
  await page.getByRole("button", { name: "Clear date" }).click();
  await expect.poll(() => expiries(ids)).toEqual(["none/false", "none/false"]);
});
