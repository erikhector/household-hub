import { expect, test } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { dismissCookieNotice, expectNoHorizontalOverflow } from "./ui";

// A list or item name with one long unbroken word (a pasted product code,
// a long Swedish compound) must wrap inside the page. PageTitle's H1 sits in
// a flex row on both detail pages, and a flex item won't shrink below its
// min-content width, so before the fix the word set the row's width and
// `main` scrolled sideways on phones (905 px on a 412 px screen).
const UNBROKEN = "Supercalifragilisticexpialidociousglutenfreesourdoughbreadwithseeds";

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test("a long list name wraps instead of widening the list page", async ({ page }) => {
  const listId = uniqueId("e2e-long-list");
  const name = unique(`Weekly ${UNBROKEN}`);
  await withDb(async (client) => {
    await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      listId,
      E2E_HOUSEHOLD.id,
      name,
    ]);
    await client.query(
      `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, quantity, unit) VALUES ($1, $2, $3, 1, 'pcs')`,
      [uniqueId("e2e-long-item"), listId, UNBROKEN],
    );
  });
  try {
    await page.goto("/dashboard/shopping-list");
    await expect(page.getByRole("main").getByText(name).first()).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.goto(`/dashboard/shopping-list/${listId}`);
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  } finally {
    await withDb(async (client) => {
      await client.query(`DELETE FROM "ShoppingListItem" WHERE "shoppingListId" = $1`, [listId]);
      await client.query(`DELETE FROM "ShoppingList" WHERE id = $1 AND "householdId" = $2`, [listId, E2E_HOUSEHOLD.id]);
    });
  }
});

test("a long item name wraps instead of widening the item page", async ({ page }) => {
  const itemId = uniqueId("e2e-long-inv");
  const name = unique(`Flour ${UNBROKEN}`);
  await withDb((client) =>
    client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Pantry', 1, 'pcs', now())`,
      [itemId, E2E_HOUSEHOLD.id, name],
    ),
  );
  try {
    await page.goto(`/dashboard/inventory/items/${itemId}`);
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  } finally {
    await withDb((client) =>
      client.query(`DELETE FROM "InventoryItem" WHERE id = $1 AND "householdId" = $2`, [itemId, E2E_HOUSEHOLD.id]),
    );
  }
});
