import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import bcrypt from "bcryptjs";
import { en } from "@/lib/i18n/dictionaries/en";
import { format, plural } from "@/lib/i18n/format";
import { unique, uniqueId, withDb } from "./db";
import { E2E_PASSWORD } from "./seed-data";
import {
  clickListSetting,
  dismissCookieNotice,
  dropServerActions,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  waitForDialogHistory,
  waitForSheetSettled,
} from "./ui";

// UX-234 (DESIGN.md M5, M8): in a shop the phone often says it's online while
// requests don't arrive. One dropped save used to replace the shopping list
// with the dashboard error boundary, and what was typed went with it. Now the
// page or dialog stays, says so, and the same action works once the
// connection is back.
//
// Each test has its own owner and household, so its lists hold only what the
// test put there.
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

const t = en.shoppingList;
const notSaved = t.saveFailedToast;

let ownerId = "";
let homeId = "";
let listId = "";
let listName = "";
let shots = 0;

test.beforeEach(async ({ page, context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  ownerId = uniqueId("e2e-ux234-owner");
  homeId = uniqueId("e2e-ux234-home");
  listName = unique("Weekend shop");
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale)
       VALUES ($1, $2, $3, 'Ada', now(), 'en')`,
      [ownerId, `${ownerId}@squirrel.test`, await bcrypt.hash(E2E_PASSWORD, 10)],
    );
    await client.query(`INSERT INTO "Household" (id, name) VALUES ($1, $2)`, [homeId, unique("Home")]);
    await client.query(
      `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'OWNER')`,
      [`${homeId}-owner`, homeId, ownerId],
    );
  });
  listId = await seedList(listName);

  await page.goto("/login");
  const logIn = page.getByRole("button", { name: en.auth.login.submit });
  await expectHydrated(logIn);
  await page.getByLabel(en.auth.login.email).fill(`${ownerId}@squirrel.test`);
  await page.getByLabel(en.auth.login.password, { exact: true }).fill(E2E_PASSWORD);
  await logIn.click();
  await expect(page).toHaveURL(/\/dashboard$/);
});

test.afterEach(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "Household" WHERE id = $1`, [homeId]);
    await client.query(`DELETE FROM "User" WHERE id IN ($1, $2)`, [ownerId, `${ownerId}-2`]);
  });
});

async function seedList(name: string, status = "ACTIVE") {
  const id = uniqueId("e2e-ux234-list");
  await withDb((client) =>
    client.query(
      `INSERT INTO "ShoppingList" (id, "householdId", name, status, "completedAt", "archivedAt")
       VALUES ($1, $2, $3, $4::"ShoppingListStatus",
         CASE WHEN $4 = 'COMPLETED' THEN now() END, CASE WHEN $4 = 'ARCHIVED' THEN now() END)`,
      [id, homeId, name, status],
    ),
  );
  return id;
}

async function seedStock(name: string, { category = "Dairy", quantity = 4, unit = "pcs" } = {}) {
  const id = uniqueId("e2e-ux234-item");
  await withDb((client) =>
    client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "lowStockThreshold", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, 1, now())`,
      [id, homeId, name, category, quantity, unit],
    ),
  );
  return id;
}

type Row = { list?: string; stockId?: string; quantity?: number; price?: number; bought?: boolean };

async function seedRow(name: string, { list = listId, stockId, quantity = 1, price, bought = false }: Row = {}) {
  const id = uniqueId("e2e-ux234-row");
  await withDb((client) =>
    client.query(
      `INSERT INTO "ShoppingListItem"
         (id, "shoppingListId", "inventoryItemId", name, quantity, unit, "estimatedPrice", purchased, "checkedOffAt")
       VALUES ($1, $2, $3, $4, $5, 'pcs', $6, $7, CASE WHEN $7 THEN now() END)`,
      [id, list, stockId ?? null, name, quantity, price ?? null, bought],
    ),
  );
  return id;
}

const lists = () =>
  withDb(async (client) => {
    const { rows } = await client.query<{ id: string; name: string; status: string }>(
      `SELECT id, name, status FROM "ShoppingList" WHERE "householdId" = $1 ORDER BY "createdAt"`,
      [homeId],
    );
    return rows;
  });

/** The list's rows as saved, whatever the page shows. */
const rowsOn = (list = listId) =>
  withDb(async (client) => {
    const { rows } = await client.query<{ name: string; quantity: number; urgent: boolean; estimatedPrice: number | null }>(
      `SELECT name, quantity, urgent, "estimatedPrice" FROM "ShoppingListItem" WHERE "shoppingListId" = $1 ORDER BY name`,
      [list],
    );
    return rows;
  });

const statusOf = async (list = listId) => (await lists()).find(({ id }) => id === list)?.status;

const main = (page: Page) => page.getByRole("main");
const toastWith = (page: Page, text: string) => page.locator("[data-sonner-toast]").filter({ hasText: text });
const undoOn = (page: Page, text: string) => toastWith(page, text).getByRole("button", { name: t.undo, exact: true });
const rowBox = (page: Page, name: string) => page.getByRole("checkbox", { name: new RegExp(`^${name}\\b`) });
const listMenu = (page: Page) => main(page).getByRole("button", { name: t.moreActions, exact: true });

async function openList(page: Page, list = listId) {
  await page.goto(`/dashboard/shopping-list/${list}`);
  await expectHydrated(listMenu(page));
  await expectRouterPatched(page);
}

async function openOverview(page: Page) {
  await page.goto("/dashboard/shopping-list");
  await expectHydrated(main(page).getByRole("button", { name: t.newList, exact: true }));
  await expectRouterPatched(page);
}

async function fromTripMenu(page: Page, item: string) {
  await listMenu(page).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

async function fromListSettings(page: Page, item: string) {
  await listMenu(page).click();
  await clickListSetting(page, item);
}

async function fromRowMenu(page: Page, name: string, item: string) {
  await main(page).getByRole("button", { name: format(t.rowActionsAriaLabel, { name }), exact: true }).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

async function expectNoCrash(page: Page) {
  await expect(page.getByText(/hit a problem|something went wrong|you're offline/i)).toHaveCount(0);
}

/** Does `act` with every request (or its answer) lost, checks that `message`
 * shows in `where` (a toast by default) and that the page is still there,
 * then lets requests through again. */
async function dropped(
  page: Page,
  act: () => Promise<void>,
  message: string,
  { where, lose = "request", after = 0 }: { where?: Locator; lose?: "request" | "response"; after?: number } = {},
) {
  const connection = await dropServerActions(page, lose, after);
  await act();
  // First, so an earlier toast with the same words can't stand in for this one.
  await expect.poll(() => connection.dropped()).toBe(1);
  const shown = where ? where.getByRole("alert").filter({ hasText: message }) : toastWith(page, message).first();
  await expect(shown).toBeVisible();
  if (where) await expect(shown).toBeInViewport({ ratio: 1 });
  await expectNoCrash(page);
  await expectNoHorizontalOverflow(page);
  if (process.env.E2E_SCREENSHOT_DIR) {
    const { project, title, line } = test.info();
    await page.screenshot({
      path: `${process.env.E2E_SCREENSHOT_DIR}/${project.name}-ux-234-${line}-${++shots}-${title.replace(/\W+/g, "-").slice(0, 40)}.png`,
    });
  }
  await connection.restore();
}

/** Holds every request until `fail`, which drops them: a connection that
 * hangs before it gives up. */
async function hangServerActions(page: Page) {
  let sent = 0;
  let fail!: () => void;
  const hang = new Promise<void>((resolve) => (fail = resolve));
  const handler = async (route: Route) => {
    if (!("next-action" in route.request().headers())) return route.fallback();
    sent++;
    await hang;
    return route.abort("connectionfailed");
  };
  await page.route("**/*", handler);
  return { sent: () => sent, fail, restore: () => page.unroute("**/*", handler) };
}

const addLine = (page: Page) => page.getByRole("combobox", { name: t.smartAdd.inputLabel });

test("a dropped add line puts the text back, and the retry adds it once", async ({ page }) => {
  await openList(page);
  const typed = "milk, bread, 6 eggs";
  const act = async () => {
    await addLine(page).fill(typed);
    await addLine(page).press("Enter");
  };
  await dropped(page, act, t.addUnconfirmed);
  await expect(addLine(page)).toHaveValue(typed);
  expect(await rowsOn()).toEqual([]);

  await addLine(page).press("Enter");
  await expect(rowBox(page, "eggs")).toBeVisible();
  expect((await rowsOn()).map(({ name, quantity }) => [name, quantity])).toEqual([
    ["bread", 1],
    ["eggs", 6],
    ["milk", 1],
  ]);
});

test("the add line with only the answer lost says the same, and the item is there after a reload", async ({ page }) => {
  await openList(page);
  const name = unique("Oat milk");
  const act = async () => {
    await addLine(page).fill(name);
    await addLine(page).press("Enter");
  };
  await dropped(page, act, t.addUnconfirmed, { lose: "response" });
  await expect(addLine(page)).toHaveValue(name);
  await page.reload();
  await expect(rowBox(page, name)).toBeVisible();
  expect(await rowsOn()).toHaveLength(1);
});

test("a dropped price keeps what was typed and can be saved again", async ({ page, isMobile }) => {
  const name = unique("Milk");
  await seedRow(name, { stockId: await seedStock(name) });
  await openList(page);
  if (isMobile) await fromRowMenu(page, name, t.addPriceLabel);
  else await main(page).getByRole("button", { name: format(t.addPriceAriaLabel, { name }), exact: true }).click();
  const price = main(page).getByRole("textbox", { name: format(t.priceInputAriaLabel, { name }) });
  await price.fill("24.5");
  const save = main(page).getByRole("button", { name: t.savePriceAriaLabel, exact: true });

  await dropped(page, () => save.click(), notSaved, { where: main(page) });
  await expect(price).toHaveValue("24.5");
  await save.click();
  await expect(price).toHaveCount(0);
  expect((await rowsOn())[0].estimatedPrice).toBe(24.5);
});

test("a dropped Mark urgent can be retried", async ({ page }) => {
  const name = unique("Milk");
  await seedRow(name);
  await openList(page);
  const act = () => fromRowMenu(page, name, t.markUrgent);
  await dropped(page, act, notSaved);
  await act();
  await expect(main(page).getByText(t.urgentBadge, { exact: true }).first()).toBeVisible();
  expect((await rowsOn())[0].urgent).toBe(true);
});

async function openEdit(page: Page, name: string, isMobile: boolean) {
  if (isMobile) await fromRowMenu(page, name, t.swipe.edit);
  else await main(page).getByRole("button", { name: format(t.editItemAriaLabel, { name }), exact: true }).click();
}

test("a dropped edit and a dropped unlink keep the dialog and its values", async ({ page, isMobile }) => {
  const name = unique("Milk");
  await seedRow(name, { stockId: await seedStock(name) });
  await openList(page);
  const open = () => openEdit(page, name, isMobile);
  await open();
  const dialog = page.getByRole("dialog", { name: format(t.editItem.title, { name }) });

  const note = dialog.getByLabel(t.editItem.noteLabel);
  const quantity = dialog.getByLabel(t.editItem.quantityLabel, { exact: true });
  await note.fill("the blue one");
  await quantity.fill("3");
  const save = dialog.getByRole("button", { name: t.editItem.save, exact: true });
  await dropped(page, () => save.click(), notSaved, { where: dialog });
  await expect(note).toHaveValue("the blue one");
  await expect(quantity).toHaveValue("3");

  await save.click();
  await expect(dialog).toHaveCount(0);
  expect((await rowsOn())[0].quantity).toBe(3);

  // Unlink is sent by Save, after the fields (UX-240). Losing only that
  // request keeps the choice, so the same Save can be tapped again.
  await waitForDialogHistory(page);
  await open();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", { name: t.editItem.unlink, exact: true }).click();
  await quantity.fill("4");
  await dropped(page, () => save.click(), notSaved, { where: dialog, after: 1 });
  await expect(quantity).toHaveValue("4");
  await expect(dialog.getByPlaceholder(t.editItem.existingItemPlaceholder)).toHaveValue("");
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(main(page).getByRole("button", { name: t.matchItemButton, exact: true })).toBeVisible();
});

test("an edit closed before its request fails says so in a toast", async ({ page, isMobile }) => {
  const name = unique("Milk");
  await seedRow(name, { stockId: await seedStock(name) });
  await openList(page);
  const open = () => openEdit(page, name, isMobile);
  await open();
  const dialog = page.getByRole("dialog", { name: format(t.editItem.title, { name }) });
  const connection = await hangServerActions(page);
  await dialog.getByRole("button", { name: t.editItem.save, exact: true }).click();
  await expect.poll(connection.sent).toBe(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  connection.fail();
  await expect(toastWith(page, notSaved)).toBeVisible();
  await waitForDialogHistory(page);
  await open();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("a dropped move and its dropped Undo can both be retried", async ({ page }) => {
  const [name, other] = [unique("Hooks"), unique("Hardware")];
  await seedRow(name);
  const otherId = await seedList(other);
  await openList(page);
  await fromRowMenu(page, name, t.moveItem.menuLabel);
  const sheet = page.getByRole("dialog", { name: format(t.moveItem.title, { name }) });
  const target = sheet.getByRole("button", { name: other, exact: true });
  await dropped(page, () => target.click(), notSaved, { where: sheet });
  await expect(target).toBeEnabled();
  await target.click();
  const moved = format(t.moveItem.movedToast, { name, list: other });
  await expect(toastWith(page, moved)).toBeVisible();
  await waitForDialogHistory(page);
  expect(await rowsOn(otherId)).toHaveLength(1);

  await dropped(page, () => undoOn(page, moved).click(), notSaved);
  await undoOn(page, notSaved).click();
  await expect(rowBox(page, name)).toBeVisible();
  expect(await rowsOn(otherId)).toEqual([]);
});

test("the dropped Undo of a merging move says to check both lists and has no second Undo", async ({ page }) => {
  const [name, other] = [unique("Milk"), unique("Corner shop")];
  const stockId = await seedStock(name);
  await seedRow(name, { stockId, quantity: 2 });
  const otherId = await seedList(other);
  await seedRow(name, { stockId, quantity: 5, list: otherId });
  await openList(page);
  await fromRowMenu(page, name, t.moveItem.menuLabel);
  const sheet = page.getByRole("dialog", { name: format(t.moveItem.title, { name }) });
  await waitForSheetSettled(sheet);
  await sheet.getByRole("button", { name: other, exact: true }).click();
  const merged = format(t.moveItem.mergedToast, { name, list: other });
  await expect(toastWith(page, merged)).toBeVisible();
  await waitForDialogHistory(page);

  // The answer lost: the amount did go back, and a second Undo would take it
  // off again.
  await dropped(page, () => undoOn(page, merged).click(), t.moveItem.undoUnconfirmed, { lose: "response" });
  await expect(toastWith(page, t.moveItem.undoUnconfirmed).getByRole("button", { name: t.undo })).toHaveCount(0);
  expect((await rowsOn(otherId))[0].quantity).toBe(5);
  expect((await rowsOn())[0].quantity).toBe(2);
});

test("a dropped Going shopping can be retried", async ({ page }) => {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale)
       VALUES ($1, $2, 'x', 'Bo', now(), 'en')`,
      [`${ownerId}-2`, `${ownerId}-2@squirrel.test`],
    );
    await client.query(
      `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'CONTRIBUTOR')`,
      [`${homeId}-2`, homeId, `${ownerId}-2`],
    );
  });
  await openList(page);
  const act = () => fromTripMenu(page, t.goingShopping.menuItem);
  await dropped(page, act, notSaved);
  await act();
  await expect(toastWith(page, t.goingShopping.toast)).toBeVisible();
});

test("a dropped Complete list keeps the confirm and its choice, and a dropped Undo can be retried", async ({ page }) => {
  const [bought, left] = [unique("Milk"), unique("Bread")];
  // Both in the pantry, or a notice about it covers the toast's Undo.
  await seedRow(bought, { stockId: await seedStock(bought), bought: true });
  await seedRow(left, { stockId: await seedStock(left) });
  // Nothing waiting to be put away, so the menu goes straight to the confirm.
  await withDb((client) =>
    client.query(`UPDATE "ShoppingListItem" SET "putAwayAt" = now() WHERE "shoppingListId" = $1 AND purchased`, [listId]),
  );
  await openList(page);
  await fromTripMenu(page, t.completeList);
  const dialog = page.getByRole("dialog", { name: t.confirmCompleteList.title });
  const carryOver = dialog.getByRole("checkbox");
  await carryOver.uncheck();
  const confirm = dialog.getByRole("button", { name: t.confirmCompleteList.confirm, exact: true });
  await dropped(page, () => confirm.click(), notSaved);
  await expect(carryOver).not.toBeChecked();
  await expect(confirm).toBeEnabled();
  expect(await statusOf()).toBe("ACTIVE");

  await confirm.click();
  await expect(toastWith(page, t.completedToast)).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await waitForDialogHistory(page);
  expect(await statusOf()).toBe("COMPLETED");
  expect(await rowsOn()).toHaveLength(2);

  await dropped(page, () => undoOn(page, t.completedToast).click(), notSaved);
  await undoOn(page, notSaved).click();
  await expect(addLine(page)).toBeVisible();
  expect(await statusOf()).toBe("ACTIVE");
});

/** What the household's budget holds, whatever the page shows. */
const expenses = () =>
  withDb(async (client) => {
    const { rows } = await client.query<{ amount: number }>(
      `SELECT amount FROM "Transaction" WHERE "householdId" = $1`,
      [homeId],
    );
    return rows.map(({ amount }) => Number(amount));
  });

/** Finishes a trip with two bought rows, both put away and only one priced
 * (20), so it asks for the amount to log. */
async function openAmountToLog(page: Page) {
  // Both in the pantry, or a notice about it covers the toast's Undo.
  for (const [label, price] of [["Milk", 20], ["Bread", undefined]] as const) {
    const name = unique(label);
    await seedRow(name, { stockId: await seedStock(name), bought: true, price });
  }
  await withDb((client) =>
    client.query(`UPDATE "ShoppingListItem" SET "putAwayAt" = now() WHERE "shoppingListId" = $1`, [listId]),
  );
  await openList(page);
  await main(page).getByRole("button", { name: t.shoppingMode.finishTrip, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: t.partialPrice.title });
  return {
    dialog,
    amount: dialog.getByRole("textbox", { name: t.partialPrice.amountLabel }),
    log: dialog.getByRole("button", { name: t.partialPrice.log, exact: true }),
  };
}

test("a dropped completion with an amount to log keeps the amount typed", async ({ page }) => {
  const { dialog, amount, log } = await openAmountToLog(page);
  await amount.fill("57");
  await dropped(page, () => log.click(), notSaved, { where: dialog });
  await expect(amount).toHaveValue("57");
  await log.click();
  await expect(toastWith(page, t.completedToast)).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(await statusOf()).toBe("COMPLETED");
});

test("completing again after only the answer was lost logs no second expense and offers no Undo", async ({ page }) => {
  const { dialog, amount, log } = await openAmountToLog(page);
  await amount.fill("57");
  await dropped(page, () => log.click(), notSaved, { where: dialog, lose: "response" });
  expect(await statusOf()).toBe("COMPLETED");

  await amount.fill("60");
  await log.click();
  await expect(toastWith(page, t.alreadyCompletedToast)).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(main(page).getByText(t.statusCompleted, { exact: true })).toBeVisible();
  await expect(toastWith(page, t.completedToast)).toHaveCount(0);
  await expect(page.locator("[data-sonner-toast]").getByRole("button", { name: t.undo, exact: true })).toHaveCount(0);
  expect(await expenses()).toEqual([57]);
});

test("a completion's Undo with only its answer lost brings the list back on the second tap", async ({ page }) => {
  const { dialog, log } = await openAmountToLog(page);
  await log.click();
  await expect(toastWith(page, t.completedToast)).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await waitForDialogHistory(page);
  expect(await expenses()).toEqual([20]);

  await dropped(page, () => undoOn(page, t.completedToast).click(), notSaved, { lose: "response" });
  await expect(addLine(page)).toHaveCount(0);
  await undoOn(page, notSaved).click();
  await expect(addLine(page)).toBeVisible();
  expect(await statusOf()).toBe("ACTIVE");
  expect(await expenses()).toEqual([]);
});

test("a dropped put-away keeps the dialog and its rows", async ({ page }) => {
  const name = unique("Milk");
  await seedRow(name, { stockId: await seedStock(name), bought: true, quantity: 2 });
  await seedRow(unique("Bread"));
  await openList(page);
  await main(page).getByRole("button", { name: format(t.putAway.button, { count: 1 }), exact: true }).click();
  const dialog = page.getByRole("dialog", { name: t.putAway.title });
  await dialog.getByRole("button", { name: format(t.putAway.editRowAriaLabel, { name }), exact: true }).click();
  const quantity = dialog.getByRole("textbox", { name: format(t.putAway.quantityAriaLabel, { name }) });
  await quantity.fill("3");
  const confirm = dialog.getByRole("button", { name: t.putAway.confirmAll, exact: true });
  await dropped(page, () => confirm.click(), notSaved, { where: dialog });
  await expect(quantity).toHaveValue("3");
  await confirm.click();
  await expect(toastWith(page, format(plural(1, t.putAway.doneToast), { count: 1 }))).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test('a dropped "Put everything away" can be retried', async ({ page }) => {
  const name = unique("Milk");
  await seedRow(name, { stockId: await seedStock(name), bought: true });
  await openList(page);
  const everything = main(page).getByRole("button", { name: t.putAway.everything, exact: true });
  await dropped(page, () => everything.click(), notSaved);
  await everything.click();
  await expect(toastWith(page, t.completedToast)).toBeVisible();
  expect(await statusOf()).toBe("COMPLETED");
});

test('a dropped "Add low-stock items" can be retried', async ({ page }) => {
  const name = unique("Butter");
  await seedStock(name, { quantity: 0 });
  await openList(page);
  const act = () => fromListSettings(page, t.addLowStock);
  await dropped(page, act, notSaved);
  await act();
  await expect(rowBox(page, name)).toBeVisible();
});

test("a dropped archive, its Undo and Unarchive can all be retried", async ({ page }) => {
  await openList(page);
  const archive = () => fromListSettings(page, t.archive);
  await dropped(page, archive, notSaved);
  await archive();
  await expect(toastWith(page, t.listArchivedToast)).toBeVisible();
  await expect(main(page).getByText(t.statusArchived, { exact: true })).toBeVisible();

  await dropped(page, () => undoOn(page, t.listArchivedToast).click(), notSaved);
  await undoOn(page, notSaved).click();
  await expect(addLine(page)).toBeVisible();

  await archive();
  await expect(main(page).getByText(t.statusArchived, { exact: true })).toBeVisible();
  const unarchive = () => fromListSettings(page, t.unarchive);
  await dropped(page, unarchive, notSaved);
  await unarchive();
  await expect(addLine(page)).toBeVisible();
  expect(await statusOf()).toBe("ACTIVE");
});

test("a dropped Delete list keeps the confirm open, and the retry deletes it", async ({ page }) => {
  await openList(page);
  await fromTripMenu(page, t.delete);
  const dialog = page.getByRole("dialog", { name: format(t.confirmDeleteList.title, { name: listName }) });
  const confirm = dialog.getByRole("button", { name: t.confirmDeleteList.confirm, exact: true });
  await dropped(page, () => confirm.click(), en.errors.requestFailed);
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page).toHaveURL(/\/dashboard\/shopping-list$/);
  expect(await lists()).toEqual([]);
});

test("a dropped Add item keeps everything typed", async ({ page }) => {
  await openList(page);
  await fromListSettings(page, t.addItem);
  const dialog = page.getByRole("dialog", { name: t.addItemDialogTitle });
  const name = unique("Plums");
  const field = dialog.getByRole("combobox", { name: t.editItem.nameLabel });
  const quantity = dialog.getByRole("textbox", { name: t.addItemQuantityAriaLabel });
  const unit = dialog.getByRole("combobox", { name: t.editItem.unitLabel });
  await field.fill(name);
  await field.press("Tab");
  await quantity.fill("7");
  await unit.fill("jar");
  await unit.press("Tab");
  const add = dialog.getByRole("button", { name: t.add, exact: true });
  await dropped(page, () => add.click(), t.addUnconfirmed, { where: dialog });
  await expect(field).toHaveValue(name);
  await expect(quantity).toHaveValue("7");
  await expect(unit).toHaveValue("jar");
  await add.click();
  await expect(dialog).toHaveCount(0);
  await expect(rowBox(page, name)).toBeVisible();
  expect((await rowsOn()).map((row) => [row.name, row.quantity])).toEqual([[name, 7]]);

  // The last attempt's amount doesn't greet the next opening.
  await waitForDialogHistory(page);
  await fromListSettings(page, t.addItem);
  await expect(quantity).toHaveValue("1");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("a dropped Share shows its error line, and opening it again makes the link", async ({ page }) => {
  await openList(page);
  const act = () => fromTripMenu(page, t.shareLink.button);
  const dialog = page.getByRole("dialog", { name: t.shareLink.dialogTitle });
  await dropped(page, act, t.shareLink.createError, { where: dialog });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await waitForDialogHistory(page);
  await act();
  await expect(dialog.getByRole("textbox", { name: t.shareLink.linkAriaLabel })).toHaveValue(/\/share\/shopping-list\//);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("a dropped rename keeps the new name typed", async ({ page }) => {
  await openList(page);
  await fromListSettings(page, t.renameList.menuItem);
  const dialog = page.getByRole("dialog", { name: t.renameList.dialogTitle });
  const field = dialog.getByLabel(t.renameList.nameLabel);
  const name = unique("Party");
  await field.fill(name);
  const save = dialog.getByRole("button", { name: t.renameList.save, exact: true });
  await dropped(page, () => save.click(), notSaved, { where: dialog });
  await expect(field).toHaveValue(name);
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
});

test("a dropped Save as template keeps the name typed", async ({ page }) => {
  await seedRow(unique("Milk"));
  await openList(page);
  await fromListSettings(page, t.templates.menuItem);
  const dialog = page.getByRole("dialog", { name: t.templates.dialogTitle });
  const field = dialog.getByLabel(t.templates.nameLabel);
  const name = unique("Barbecue");
  await field.fill(name);
  const save = dialog.getByRole("button", { name: t.templates.save, exact: true });
  await dropped(page, () => save.click(), notSaved, { where: dialog });
  await expect(field).toHaveValue(name);
  await save.click();
  await expect(toastWith(page, format(t.templates.savedToast, { name }))).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test("a dropped Match all keeps each row's choice", async ({ page }) => {
  await seedStock(unique("Rice"));
  await seedRow(unique("Milk"));
  await openList(page);
  await main(page).getByRole("button", { name: t.matchAll, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: t.resolveMappings.dialogTitle });
  await dialog.getByRole("button", { name: t.resolveMappings.createNew, exact: true }).click();
  const category = dialog.getByRole("combobox", { name: t.resolveMappings.newItemCategoryPlaceholder });
  await category.fill("Chilled");
  await category.press("Tab");
  const apply = dialog.getByRole("button", { name: t.resolveMappings.apply, exact: true });
  await dropped(page, () => apply.click(), notSaved, { where: dialog });
  await expect(category).toHaveValue("Chilled");
  await apply.click();
  await expect(toastWith(page, format(plural(1, t.resolveMappings.appliedToast), { count: 1 }))).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test('a dropped section order keeps the order chosen, and "Use learned order" can be retried', async ({ page }) => {
  for (const category of ["Bakery", "Dairy"]) {
    const name = unique(category === "Bakery" ? "Bread" : "Milk");
    await seedRow(name, { stockId: await seedStock(name, { category }) });
  }
  await openList(page);
  await fromListSettings(page, t.reorderSections.menuItem);
  const dialog = page.getByRole("dialog", { name: t.reorderSections.title });
  const sections = dialog.getByRole("listitem");
  const last = await sections.last().locator("span").first().innerText();
  await dialog.getByRole("button", { name: format(t.reorderSections.moveUp, { name: last }), exact: true }).click();
  const save = dialog.getByRole("button", { name: t.reorderSections.save, exact: true });
  await dropped(page, () => save.click(), notSaved);
  await expect(sections.first()).toContainText(last);
  await save.click();
  await expect(toastWith(page, t.reorderSections.savedToast)).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await waitForDialogHistory(page);

  const savedOrder = () =>
    withDb(async (client) => {
      const { rows } = await client.query<{ order: string[] }>(
        `SELECT "categoryOrderManual" AS "order" FROM "Household" WHERE id = $1`,
        [homeId],
      );
      return rows[0].order;
    });
  const chosen = await savedOrder();
  const reset = () => fromListSettings(page, t.reorderSections.resetMenuItem);
  await dropped(page, reset, notSaved);
  await reset();
  const done = t.reorderSections.resetToast;
  await expect(toastWith(page, done)).toBeVisible();
  expect(await savedOrder()).toEqual([]);
  await dropped(page, () => undoOn(page, done).click(), notSaved);
  await undoOn(page, notSaved).click();
  await expect.poll(savedOrder).toEqual(chosen);
});

/** The New list dialog, copying every row of the seeded list. */
async function fillNewList(page: Page, name: string) {
  await main(page).getByRole("button", { name: t.newList, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: t.newListDialogTitle });
  const field = dialog.getByLabel(t.nameLabel, { exact: true });
  await field.fill(name);
  await dialog.getByRole("combobox", { name: t.startFrom.label }).click();
  await page.getByRole("option", { name: listName, exact: true }).click();
  const all = dialog.getByRole("radio", { name: t.startFrom.itemsAll });
  await all.check();
  return { dialog, field, all, create: dialog.getByRole("button", { name: t.create, exact: true }) };
}

test("a dropped New list keeps its choices, and the retry makes one list", async ({ page }) => {
  await seedRow(unique("Milk"), { bought: true });
  await seedRow(unique("Bread"));
  await openOverview(page);
  const name = unique("Cabin trip");
  const { dialog, field, all, create } = await fillNewList(page, name);
  await dropped(page, () => create.click(), t.listUnconfirmed, { where: dialog });
  await expect(field).toHaveValue(name);
  await expect(all).toBeChecked();
  await create.click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  const made = (await lists()).filter((list) => list.name === name);
  expect(made).toHaveLength(1);
  // "All items" as chosen, the bought row included.
  expect(await rowsOn(made[0].id)).toHaveLength(2);
});

test("New list with only the answer lost says to check, and a reload shows one new list", async ({ page }) => {
  await seedRow(unique("Bread"));
  await openOverview(page);
  const name = unique("Cabin trip");
  const { dialog, create } = await fillNewList(page, name);
  await dropped(page, () => create.click(), t.listUnconfirmed, { where: dialog, lose: "response" });
  await page.reload();
  await expect(main(page).getByText(name, { exact: true })).toHaveCount(1);
  expect(await lists()).toHaveLength(2);
});

async function seedTemplate(name: string) {
  const id = uniqueId("e2e-ux234-template");
  await withDb(async (client) => {
    await client.query(`INSERT INTO "ShoppingListTemplate" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      id,
      homeId,
      name,
    ]);
    await client.query(`INSERT INTO "ShoppingListTemplateItem" (id, "templateId", name) VALUES ($1, $2, 'Charcoal')`, [
      `${id}-item`,
      id,
    ]);
  });
}

test("a dropped template Delete, its Undo and Use can all be retried", async ({ page }) => {
  const name = unique("Barbecue");
  await seedTemplate(name);
  await openOverview(page);
  const remove = main(page).getByRole("button", { name: format(t.templates.deleteAriaLabel, { name }), exact: true });
  const use = main(page).getByRole("button", { name: format(t.templates.useAriaLabel, { name }), exact: true });
  await dropped(page, () => remove.click(), notSaved);
  await expect(remove).toBeEnabled();
  await remove.click();
  const deleted = format(t.templates.deletedToast, { name });
  await expect(toastWith(page, deleted)).toBeVisible();
  await expect(remove).toHaveCount(0);
  await dropped(page, () => undoOn(page, deleted).click(), notSaved);
  await undoOn(page, notSaved).click();
  await expect(use).toBeVisible();

  await dropped(page, () => use.click(), t.listUnconfirmed);
  await expect(use).toBeEnabled();
  await use.click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  expect((await lists()).filter((list) => list.name === name)).toHaveLength(1);
});

test("Use template with only the answer lost says to check, and a reload shows one new list", async ({ page }) => {
  const name = unique("Barbecue");
  await seedTemplate(name);
  await openOverview(page);
  const use = main(page).getByRole("button", { name: format(t.templates.useAriaLabel, { name }), exact: true });
  await dropped(page, () => use.click(), t.listUnconfirmed, { lose: "response" });
  await page.reload();
  await expect(main(page).getByRole("link").filter({ hasText: name })).toHaveCount(1);
  expect(await lists()).toHaveLength(2);
});

test("a dropped Start next list says to check the lists and can be retried", async ({ page }) => {
  const done = await seedList(unique("Last trip"), "COMPLETED");
  await seedRow(unique("Milk"), { list: done, bought: true });
  await withDb((client) =>
    client.query(`UPDATE "ShoppingListItem" SET "putAwayAt" = now() WHERE "shoppingListId" = $1`, [done]),
  );
  await openList(page, done);
  const start = main(page).getByRole("button", { name: t.startNextList, exact: true });
  await dropped(page, () => start.click(), t.listUnconfirmed);
  await expect(start).toBeEnabled();
  expect(await lists()).toHaveLength(2);
  await start.click();
  await expect(addLine(page)).toBeVisible();
  expect(await lists()).toHaveLength(3);
});

test("a dropped new category keeps the name typed, and its dropped Undo can be retried", async ({ page }) => {
  const name = unique("Milk");
  await seedRow(name, { stockId: await seedStock(name), bought: true });
  await seedRow(unique("Bread"));
  await openList(page);
  await main(page).getByRole("button", { name: new RegExp(t.shoppingMode.inCart) }).click();
  await main(page)
    .getByRole("button", { name: format(t.categoryChip.ariaLabel, { name, category: "Dairy" }), exact: true })
    .click();
  await page.getByRole("menuitem", { name: t.categoryChip.newCategory, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: format(t.categoryChip.newCategoryTitle, { name }) });
  const field = dialog.getByRole("textbox", { name: t.categoryChip.newCategoryLabel });
  await field.fill("Chilled");
  const save = dialog.getByRole("button", { name: t.categoryChip.save, exact: true });
  // The dialog stays open while the connection hangs, so Save says it's busy.
  const connection = await hangServerActions(page);
  await save.click();
  await expect(dialog.getByRole("button", { name: t.categoryChip.saving, exact: true })).toBeDisabled();
  connection.fail();
  await expect(toastWith(page, notSaved)).toBeVisible();
  await connection.restore();
  await expectNoCrash(page);
  await expect(field).toHaveValue("Chilled");
  await save.click();
  const moved = format(t.categoryChip.movedToast, { name, category: "Chilled" });
  await expect(toastWith(page, moved)).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await waitForDialogHistory(page);
  await dropped(page, () => undoOn(page, moved).click(), notSaved);
  await undoOn(page, notSaved).click();
  await expect(
    main(page).getByRole("button", { name: format(t.categoryChip.ariaLabel, { name, category: "Dairy" }), exact: true }),
  ).toBeVisible();
});

test("a dropped add or dismissal of a buy-again suggestion shows the chip again", async ({ page }) => {
  const name = unique("Coffee");
  const stockId = await seedStock(name);
  const past = await seedList(unique("Past trips"), "COMPLETED");
  await withDb(async (client) => {
    for (const days of [30, 20, 10]) {
      await client.query(
        `INSERT INTO "ShoppingListItem"
           (id, "shoppingListId", "inventoryItemId", name, purchased, "checkedOffAt", "putAwayAt")
         VALUES ($1, $2, $3, $4, true, now() - make_interval(days => $5), now())`,
        [uniqueId("e2e-ux234-bought"), past, stockId, name, days],
      );
    }
  });
  await openList(page);
  const r = en.repurchase;
  const add = main(page).getByRole("button", { name: format(r.addAriaLabel, { name }), exact: true });
  const dismiss = main(page).getByRole("button", { name: format(r.dismissAriaLabel, { name }), exact: true });
  await expectHydrated(add);

  await dropped(page, () => add.click(), notSaved);
  await expect(add).toBeEnabled();
  await dropped(page, () => dismiss.click(), notSaved);
  await expect(dismiss).toBeEnabled();

  await dismiss.click();
  const dismissed = format(r.dismissed, { name });
  await expect(toastWith(page, dismissed)).toBeVisible();
  await dropped(page, () => undoOn(page, dismissed).click(), notSaved);
  await undoOn(page, notSaved).click();
  await expect(add).toBeEnabled();
  await add.click();
  await expect(rowBox(page, name)).toBeVisible();
});
