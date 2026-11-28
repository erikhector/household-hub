import { expect, test } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { dismissCookieNotice, expectHydrated, expectNoHorizontalOverflow, expectRouterPatched } from "./ui";

// Units at arrival: a bought row is added to the pantry in the item's own
// unit. A row whose unit doesn't convert ("1 pack" of mince the pantry
// counts in g) is never added as-is: the put-away sheet asks once ("1 pack
// of … is how many g?"), saves the answer as the item's conversion, and the
// next trip converts on its own. "Put everything away", which asks nothing,
// leaves such a row waiting and says so in a toast whose action opens the
// sheet. Rows go straight into Postgres, ticked and not yet put away, in
// this worker's household, and are removed again afterwards.

const LIST = "e2e-unitask-list";
const INV = "e2e-unitask-inv";

async function stockOf(itemId: string): Promise<number> {
  return withDb(async (client) => {
    const { rows } = await client.query<{ quantity: number }>(`SELECT quantity FROM "InventoryItem" WHERE id = $1`, [itemId]);
    return Number(rows[0].quantity);
  });
}

/** An item counted in g, holding 100. */
async function seedItem(name: string): Promise<string> {
  const id = uniqueId(INV);
  await withDb((client) =>
    client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Uncategorized', 100, 'g', now())`,
      [id, E2E_HOUSEHOLD.id, name],
    ),
  );
  return id;
}

/** A list whose only row is `quantity` packs of the item, ticked in the
 * store and not yet put away. */
async function seedTrip(itemId: string, name: string, quantity: number): Promise<string> {
  const listId = uniqueId(LIST);
  await withDb(async (client) => {
    await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      listId,
      E2E_HOUSEHOLD.id,
      unique("Trip"),
    ]);
    await client.query(
      `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, quantity, unit, purchased, "checkedOffAt", "inventoryItemId")
       VALUES ($1, $2, $3, $4, 'pack', true, now(), $5)`,
      [uniqueId("e2e-unitask-item"), listId, name, quantity, itemId],
    );
  });
  return `/dashboard/shopping-list/${listId}`;
}

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test.afterAll(async () => {
  // The conversions go with their item (onDelete: Cascade).
  await withDb(async (client) => {
    for (const [table, prefix] of [
      ["ShoppingList", LIST],
      ["InventoryItem", INV],
    ]) {
      await client.query(`DELETE FROM "${table}" WHERE id LIKE $1 AND "householdId" = $2`, [
        `${prefix}-%`,
        E2E_HOUSEHOLD.id,
      ]);
    }
  });
});

test("put away asks once how many g a pack is, saves it, and the next trip converts on its own", async ({ page }) => {
  const name = unique("Mince");
  const itemId = await seedItem(name);
  await page.goto(await seedTrip(itemId, name, 1));

  const review = page.getByRole("main").getByRole("button", { name: "Review first" });
  await expectHydrated(review);
  await expectRouterPatched(page);
  await review.click();
  const sheet = page.getByRole("dialog", { name: "Put away before you finish?" });
  // Asked even though the row is collapsed: it can't be put away without it.
  const answer = sheet.getByLabel(`1 pack of ${name} is how many g?`);
  await expect(answer).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // Nothing is added until it's answered.
  await sheet.getByRole("button", { name: "Put away & finish" }).click();
  await expect(sheet.getByText(`Say how many g 1 pack of ${name} is, or choose Later.`)).toBeVisible();
  expect(await stockOf(itemId)).toBe(100);

  await answer.fill("500");
  await sheet.getByRole("button", { name: "Put away & finish" }).click();
  await expect(page.getByRole("main").getByText("Trip complete")).toBeVisible();
  await expect.poll(() => stockOf(itemId)).toBe(600);

  // The next trip's 2 packs convert with the saved answer: no question.
  await page.goto(await seedTrip(itemId, name, 2));
  await expectHydrated(review);
  await expectRouterPatched(page);
  await review.click();
  await expect(sheet.getByText(name)).toBeVisible();
  await expect(sheet.getByLabel(`1 pack of ${name} is how many g?`)).toHaveCount(0);
  await sheet.getByRole("button", { name: "Put away & finish" }).click();
  await expect(page.getByRole("main").getByText("Trip complete")).toBeVisible();
  await expect.poll(() => stockOf(itemId)).toBe(1600);
});

test("Put everything away leaves a pack it can't convert uncounted, says so, and its toast opens the question", async ({ page }) => {
  const name = unique("Mince");
  const itemId = await seedItem(name);
  await page.goto(await seedTrip(itemId, name, 1));

  const everything = page.getByRole("main").getByRole("button", { name: "Put everything away" });
  await expectHydrated(everything);
  await expectRouterPatched(page);
  await everything.click();

  const toast = page.locator("[data-sonner-toast]").filter({ hasText: `${name} wasn't counted` });
  await expect(toast).toBeVisible();
  await expect(toast.getByText("The list said 1 pack, your inventory counts g.")).toBeVisible();
  expect(await stockOf(itemId)).toBe(100);

  await toast.getByRole("button", { name: "Put away", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Put away your shopping" });
  await expect(sheet.getByLabel(`1 pack of ${name} is how many g?`)).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
