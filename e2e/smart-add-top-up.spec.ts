import { expect, test } from "@playwright/test";
import { unique, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { dismissCookieNotice, expectHydrated, expectRouterPatched } from "./ui";

// Kitchen loop. Typing an item that's already pending on the list adds to
// its row instead of skipping it ("Milk: 1 l → 3 l" in a toast, one row of
// 3 l), and the pantry item smart add made for the first add is a whole
// one: the row's unit, a capitalised name and a non-zero low-stock
// threshold (half the 1 l bought), so it can read low and come back onto
// the list. On an own list so the seeded one is untouched.

const milk = unique("milk");
const Milk = milk[0].toUpperCase() + milk.slice(1);

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test.afterEach(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "InventoryItem" WHERE "householdId" = $1 AND name = $2`, [
      E2E_HOUSEHOLD.id,
      Milk,
    ]);
  });
});

test("smart add tops up a pending row instead of skipping it", async ({ page }) => {
  const listName = unique("Topup shop");

  await page.goto("/dashboard/shopping-list");
  const newList = page.getByRole("button", { name: "New list" });
  await expectHydrated(newList);
  // The dialog pushes a history entry as it opens (see expectRouterPatched).
  await expectRouterPatched(page);
  await newList.click();
  await page.getByRole("textbox", { name: "Name" }).fill(listName);
  await page.getByRole("button", { name: "Create list" }).click();
  await expect(page.getByRole("heading", { level: 1, name: listName })).toBeVisible();

  const addBox = page.getByRole("combobox", { name: "Add to the list" });
  await expectHydrated(addBox);
  await addBox.fill(`1 l ${milk}`);
  await addBox.press("Enter");
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${milk} × 1 l\\b`) })).toBeVisible();

  // The pantry item it made: the row's unit, a capital, a real threshold.
  const created = await withDb(async (client) => {
    const { rows } = await client.query<{ unit: string; lowStockThreshold: number }>(
      `SELECT unit, "lowStockThreshold" FROM "InventoryItem" WHERE "householdId" = $1 AND name = $2`,
      [E2E_HOUSEHOLD.id, Milk],
    );
    return rows;
  });
  expect(created).toEqual([{ unit: "l", lowStockThreshold: 0.5 }]);

  await addBox.fill(`2 l ${milk}`);
  await addBox.press("Enter");
  await expect(page.getByText(`Topped up ${Milk}: 1 l → 3 l`)).toBeVisible();

  // One row, now 3 l, and it saved.
  await page.reload();
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${milk} × 3 l\\b`) })).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(1);
});
