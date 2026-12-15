import { expect, test } from "@playwright/test";
import { withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { E2E_WORKER } from "./seed-data";
import { dismissCookieNotice, expectHydrated, expectNoHorizontalOverflow } from "./ui";

// UX-79: an unticked row on an active list stays compact on a phone: the
// name on a line of its own (a long one used to break mid-word beside the
// controls), the amount and ⋯ on a short line under it, about 76 px in all.
// The Next up dock can be hidden to its one line for more of the list.
// Lists are written straight to Postgres, named uniquely and removed again
// (only this worker's household's rows).
const tag = () => `${Date.now().toString(36)}-w${E2E_WORKER}`;

async function sql(text: string, values: unknown[] = []) {
  await withDb(async (client) => {
    await client.query(text, values);
  });
}

async function seedList(t: string, count: number) {
  const listId = `e2e-ux79-list-${t}`;
  await sql(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
    listId,
    E2E_HOUSEHOLD.id,
    `Weekly shop ${t}`,
  ]);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    const name = `Thing ${String(i).padStart(2, "0")} ${t}`;
    names.push(name);
    const inventoryId = `e2e-ux79-inv-${t}-${i}`;
    await sql(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, $4, 0, 'pcs', now())`,
      [inventoryId, E2E_HOUSEHOLD.id, name, `Aisle ${t}`],
    );
    await sql(
      `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, unit, purchased, "inventoryItemId")
       VALUES ($1, $2, $3, 'pcs', false, $4)`,
      [`e2e-ux79-item-${t}-${i}`, listId, name, inventoryId],
    );
  }
  return { path: `/dashboard/shopping-list/${listId}`, names };
}

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test.afterAll(async () => {
  for (const table of ["ShoppingList", "InventoryItem"]) {
    await sql(`DELETE FROM "${table}" WHERE id LIKE 'e2e-ux79-%' AND "householdId" = $1`, [E2E_HOUSEHOLD.id]);
  }
});

test("an active list's rows keep the name on a line of its own, under a sticky add bar nothing paints over", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "the phone layout");
  const { path, names } = await seedList(tag(), 15);
  await page.goto(path);

  const rowOf = (name: string) =>
    page.getByRole("checkbox", { name: new RegExp(`^${name}`) }).locator("xpath=ancestor::*[@data-swipe-row][1]");

  // Scrolled the way a shopper is mid-shop: the first row just under the
  // sticky add bar. (On first load the page title and actions sit above the
  // list, which this item doesn't touch.) The page can still be settling
  // after hydration (the title collapsing as it scrolls away, the add bar
  // sticking), which moves the first row after a one-shot scroll was
  // measured (MAINT-46: the sixth row's bottom read 705 against a dock at
  // 531 on a loaded runner). So wait until the first row sits where it
  // should, and keeps sitting there across two frames, before measuring.
  const main = page.getByRole("main");
  const field = page.getByRole("combobox", { name: "Add to the list" });
  const gapToField = async () => {
    const f = (await field.boundingBox())!;
    const r = (await rowOf(names[0]).boundingBox())!;
    return r.y - (f.y + f.height + 16);
  };
  await expect(async () => {
    const before = await gapToField();
    if (Math.abs(before) > 1) await main.evaluate((el, by) => el.scrollBy(0, by), before);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(Math.abs(before), "the first row has stopped moving").toBeLessThanOrEqual(1);
    expect(Math.abs(await gapToField())).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 10_000 });

  // The name has the row's width to itself: one line, never a word broken
  // over several beside the controls. The amount and ⋯ sit on a short line
  // under it.
  for (const name of names.slice(0, 6)) {
    const row = rowOf(name);
    const nameBox = (await row.getByText(name).boundingBox())!;
    expect(nameBox.height, "the name on one line").toBeLessThanOrEqual(28);
    const box = (await row.boundingBox())!;
    expect(box.height, "a row without a note").toBeLessThanOrEqual(80);
    // Every row's ⋯ at the same place, the row's right edge.
    const more = (await row.getByRole("button", { name: `More actions for ${name}` }).boundingBox())!;
    expect(box.x + box.width - (more.x + more.width), "the ⋯ at the right edge").toBeLessThanOrEqual(20);
  }

  // A row scrolled under the sticky add bar is painted under it: its
  // controls (lifted above the row's own tap area) used to show through.
  // So bring the first row's ⋯ under the field and see which is on top.
  const f = (await field.boundingBox())!;
  const more = rowOf(names[0]).getByRole("button", { name: `More actions for ${names[0]}` });
  const m = (await more.boundingBox())!;
  await main.evaluate((el, by) => el.scrollBy(0, by), m.y + m.height / 2 - (f.y + f.height / 2));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const onTop = await page.evaluate(
    ({ x, y }) => !!document.elementFromPoint(x, y)?.closest("[data-swipe-row]"),
    { x: m.x + m.width / 2, y: f.y + f.height / 2 },
  );
  expect(onTop, "no row paints over the add bar").toBe(false);
  await expectNoHorizontalOverflow(page);
});

test("the Next up dock can be hidden to its one line, and stays hidden", async ({ page }) => {
  const { path, names } = await seedList(tag(), 3);
  await page.goto(path);
  const dock = page.getByRole("region", { name: "Next up" });
  const hide = dock.getByRole("button", { name: "Hide Next up" });
  await expectHydrated(hide);
  const dockRow = dock.getByRole("button", { name: new RegExp(`^${names[0]}.*into the cart$`) });
  await expect(dockRow).toBeVisible();
  const expanded = (await dock.boundingBox())!.height;

  await hide.click();
  await expect(dockRow).toBeHidden();
  // The ring and the count stay, on one short line.
  await expect(dock.getByRole("progressbar", { name: "Shopping progress" })).toBeVisible();
  expect((await dock.boundingBox())!.height).toBeLessThan(expanded / 2);

  await page.reload();
  const show = dock.getByRole("button", { name: "Show Next up" });
  await expectHydrated(show);
  await expect(show).toHaveAttribute("aria-expanded", "false");
  await expect(dockRow).toBeHidden();
  await show.click();
  await expect(dockRow).toBeVisible();
  // Every row the dock hid is still in the list (M7).
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${names[0]}`) })).toBeVisible();
});

test("a row's price is added from the ⋯ on a phone, and the ⋯ stays a 44 px target", async ({ page }) => {
  const { path, names } = await seedList(tag(), 3);
  await page.goto(path);
  const name = names[0];

  if (page.viewportSize()!.width < 640) {
    // No "Add price" crowding the name's line; the ⋯ carries it.
    await expect(page.getByRole("button", { name: `Add an estimated price for ${name}` })).toBeHidden();
    const more = page.getByRole("button", { name: `More actions for ${name}` });
    const box = (await more.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    await more.click();
    await page.getByRole("menuitem", { name: "Add price" }).click();
  } else {
    await page.getByRole("button", { name: `Add an estimated price for ${name}` }).click();
  }

  const input = page.getByRole("textbox", { name: `Estimated price for ${name}` });
  await expect(input).toBeFocused();
  await input.fill("24");
  await page.getByRole("button", { name: "Save price" }).click();

  // Saved (the editor closes only once the server has answered): the ≈
  // price stays on the row after a reload.
  await expect(input).toBeHidden();
  await page.reload();
  await expect(page.getByRole("button", { name: `Edit estimated price for ${name}` })).toContainText("24");
});
