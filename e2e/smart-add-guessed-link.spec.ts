import { expect, test } from "@playwright/test";
import { uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { dismissCookieNotice, expectHydrated, expectRouterPatched } from "./ui";

// Kitchen loop, one item resolver. A typed name that only looks like a
// pantry item ("mjöl", flour, against "Mjölk", milk) is linked as a visible
// guess, never silently: the toast names both and offers Change, which
// unlinks the row so its Match item chip asks. On an own list so the
// seeded one is untouched.

const tag = uniqueTag();
const typed = `mjöl ${tag}`;
const milk = `Mjölk ${tag}`;
const milkId = uniqueId("e2e-guess-milk");

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  await withDb((client) =>
    client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Dairy', 1, 'l', now())`,
      [milkId, E2E_HOUSEHOLD.id, milk],
    ),
  );
});

test.afterEach(async () => {
  await withDb((client) =>
    client.query(`DELETE FROM "InventoryItem" WHERE id = $1 AND "householdId" = $2`, [milkId, E2E_HOUSEHOLD.id]),
  );
});

test("smart add shows a fuzzy link as a guess, and Change unlinks it", async ({ page }) => {
  const listName = `Guess shop ${tag}`;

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
  await addBox.fill(typed);
  await addBox.press("Enter");

  const row = page.getByRole("checkbox", { name: new RegExp(`^${typed} × 1 l\\b`) });
  await expect(row).toBeVisible();
  const toast = page.getByRole("listitem").filter({ hasText: `Linked ${typed} to ${milk}, a best guess` });
  await expect(toast).toBeVisible();
  // Linked for now: no Match item chip on the row.
  await expect(page.getByRole("button", { name: "Match item" })).toHaveCount(0);

  await toast.getByRole("button", { name: "Change" }).click();
  await expect(page.getByText(`${typed} isn't linked now.`, { exact: false })).toBeVisible();

  // It saved: after a reload the row asks to be matched.
  await page.reload();
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${typed} × 1 l\\b`) })).toBeVisible();
  await expect(page.getByRole("button", { name: "Match item" })).toBeVisible();
});
