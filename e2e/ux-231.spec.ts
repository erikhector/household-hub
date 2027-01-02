import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import bcrypt from "bcryptjs";
import { en } from "@/lib/i18n/dictionaries/en";
import { format, plural } from "@/lib/i18n/format";
import { unique, uniqueId, uniqueTag, withDb } from "./db";
import { E2E_PASSWORD } from "./seed-data";
import {
  dismissCookieNotice,
  dropServerActions,
  expectHydrated,
  expectRouterPatched,
  holdServerActions,
  openItemUnits,
  pickComboboxOption,
  waitForDialogHistory,
} from "./ui";

// UX-231 (DESIGN.md M5, M8): an Inventory request that never reaches the
// server (weak signal in a cellar or a shop) used to replace the page with the
// dashboard error boundary, or leave a button spinning for good. Now the page
// or dialog stays with what was typed, says so, and the same action works once
// the connection is back.
//
// Each test has its own owner and household, so its inventory holds only what
// the test put there (and can be empty, for the starter kits).
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

const t = en.inventory;
/** The connection message, in its two wordings. */
const notSaved = t.saveFailedToast;
const notSent = en.errors.requestFailed;
/** For what a retry would count twice. */
const unconfirmed = t.saveUnconfirmed;

let ownerId = "";
let homeId = "";
let shots = 0;

test.beforeEach(async ({ page, context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  ownerId = uniqueId("e2e-ux231-owner");
  homeId = uniqueId("e2e-ux231-home");
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale)
       VALUES ($1, $2, $3, 'Ada', now(), 'en')`,
      [ownerId, `${ownerId}@squirrel.test`, await bcrypt.hash(E2E_PASSWORD, 10)],
    );
    await client.query(`INSERT INTO "Household" (id, name, "autoAddLowStockToList") VALUES ($1, $2, true)`, [
      homeId,
      unique("Home"),
    ]);
    await client.query(
      `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'OWNER')`,
      [`${homeId}-owner`, homeId, ownerId],
    );
  });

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
    await client.query(`DELETE FROM "User" WHERE id = $1`, [ownerId]);
  });
});

type Seed = { quantity?: number; unit?: string; barcode?: string; location?: string };

async function seedItem(name: string, { quantity = 4, unit = "pcs", barcode, location }: Seed = {}) {
  const id = uniqueId("e2e-ux231-item");
  await withDb((client) =>
    client.query(
      `INSERT INTO "InventoryItem"
         (id, "householdId", name, category, quantity, unit, "lowStockThreshold", barcode, location,
          "expiresAt", "useWithinDaysOpened", "updatedAt")
       VALUES ($1, $2, $3, 'Dairy & eggs', $4, $5, 1, $6, $7, now() + interval '20 days', 3, now())`,
      [id, homeId, name, quantity, unit, barcode ?? null, location ?? null],
    ),
  );
  return id;
}

/** The household's items by name, whatever the page shows. */
const savedItems = () =>
  withDb(async (client) => {
    const { rows } = await client.query<{ name: string; quantity: number; unit: string; shelfLifeDays: number | null }>(
      `SELECT name, quantity, unit, "shelfLifeDays" FROM "InventoryItem" WHERE "householdId" = $1 ORDER BY name`,
      [homeId],
    );
    return rows;
  });

const amountOf = async (name: string) => (await savedItems()).find((item) => item.name === name)?.quantity;

async function open(page: Page, url: string, ready: Locator) {
  await page.goto(url);
  await expectHydrated(ready);
  await expectRouterPatched(page);
}

const main = (page: Page) => page.getByRole("main");
const addItem = (page: Page) => main(page).getByRole("button", { name: t.addItem, exact: true });
const openInventory = (page: Page) => open(page, "/dashboard/inventory", addItem(page));

/** Opens one of the inventory header's dialogs: from its ⋯ menu on a phone. */
async function openFromHeader(page: Page, isMobile: boolean, label: string) {
  await openInventory(page);
  if (!isMobile) {
    await main(page).getByRole("button", { name: label, exact: true }).click();
    return;
  }
  await main(page).getByRole("button", { name: t.moreInventoryActions, exact: true }).click();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}

async function expectNoCrash(page: Page) {
  await expect(page.getByText(/hit a problem|something went wrong|you're offline/i)).toHaveCount(0);
}

const toastWith = (page: Page, text: string) => page.locator("[data-sonner-toast]").filter({ hasText: text });

/** In the viewport and with nothing over it: a line behind a sheet's sticky
 * footer counts as in the viewport. */
async function expectInView(line: Locator) {
  await expect(line).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      line.evaluate((el) => {
        const { left, width, top, bottom } = el.getBoundingClientRect();
        return [top + 1, bottom - 1].every((y) => el.contains(document.elementFromPoint(left + width / 2, y)));
      }),
    )
    .toBe(true);
}

/** Does `act` with every request dropped, checks that `message` shows in
 * `where` (a toast by default) and that the page is still there, then lets
 * requests through again. */
async function dropped(page: Page, act: () => Promise<void>, message: string, where?: Locator) {
  const connection = await dropServerActions(page);
  await act();
  // First, so an earlier toast with the same words can't stand in for this one.
  await expect.poll(() => connection.dropped()).toBe(1);
  const shown = where ? where.getByRole("alert").filter({ hasText: message }) : toastWith(page, message).first();
  await expect(shown).toBeVisible();
  if (where) await expectInView(shown);
  await expectNoCrash(page);
  if (process.env.E2E_SCREENSHOT_DIR) {
    const { project, title, line } = test.info();
    await page.screenshot({
      path: `${process.env.E2E_SCREENSHOT_DIR}/${project.name}-ux-231-${line}-${++shots}-${title.replace(/\W+/g, "-").slice(0, 40)}.png`,
    });
  }
  await connection.restore();
}

async function closeDialog(page: Page, dialog: Locator) {
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await waitForDialogHistory(page);
}

for (const action of ["mark opened", "freeze", "mark as empty"] as const) {
  test(`a dropped "${action}" and its dropped Undo both keep the page and can be retried`, async ({ page, isMobile }) => {
    const name = unique("Milk");
    await seedItem(name);
    await openInventory(page);
    const { icon, menu, done, undone } = {
      "mark opened": {
        icon: format(t.markOpenedAriaLabel, { name }),
        menu: t.markOpened,
        done: `${name} marked as opened`,
        undone: format(t.markOpenedUndoneToast, { name }),
      },
      freeze: {
        icon: format(t.freezeAriaLabel, { name }),
        menu: t.freeze,
        done: `${name} frozen`,
        undone: format(t.freezeUndoneToast, { name }),
      },
      "mark as empty": {
        icon: t.markEmptyAriaLabel,
        menu: t.markEmpty,
        done: `Marked ${name} as empty`,
        undone: format(t.markEmptyUndoneToast, { name }),
      },
    }[action];
    const act = async () => {
      const opener = main(page).getByRole("button", { name: isMobile ? t.moreActions : icon, exact: true });
      await opener.click();
      if (isMobile || action === "mark as empty") await page.getByRole("menuitem", { name: menu, exact: true }).click();
    };

    await dropped(page, act, notSaved);
    await act();
    await expect(toastWith(page, done)).toBeVisible();

    const undo = (text: string) => toastWith(page, text).getByRole("button", { name: "Undo", exact: true });
    await dropped(page, () => undo(done).click(), notSaved);
    // The toast's own Undo went with the tap, so the error carries it.
    await undo(notSaved).click();
    await expect(toastWith(page, undone)).toBeVisible();
    expect(await amountOf(name)).toBe(4);
  });
}

test("a dropped add to the shopping list can be retried", async ({ page, isMobile }) => {
  const name = unique("Milk");
  await seedItem(name);
  await openInventory(page);
  const act = async () => {
    if (!isMobile) {
      await main(page).getByRole("button", { name: format(t.addToList.ariaLabel, { name }), exact: true }).click();
      return;
    }
    await main(page).getByRole("button", { name: t.moreActions, exact: true }).click();
    await page.getByRole("menuitem", { name: t.addToList.menu, exact: true }).click();
  };
  await dropped(page, act, notSaved);
  await act();
  await expect(toastWith(page, "Added 1 item to")).toBeVisible();
});

test("a dropped bulk edit keeps the selection and value, and a dropped auto-add Undo can be retried", async ({ page }) => {
  const name = unique("Milk");
  await seedItem(name);
  await openInventory(page);
  await main(page).getByRole("checkbox", { name: format(t.bulkActions.selectItemAriaLabel, { name }) }).check();
  await main(page).getByRole("combobox", { name: t.bulkActions.fieldAriaLabel }).click();
  await page.getByRole("option", { name: t.quantityLabel, exact: true }).click();
  const value = main(page).getByRole("textbox", { name: t.bulkActions.valueAriaLabel });
  await value.fill("0");
  const apply = main(page).getByRole("button", { name: t.bulkActions.apply, exact: true });

  await dropped(page, () => apply.click(), notSaved);
  await expect(value).toHaveValue("0");
  await expect(apply).toBeEnabled();

  await apply.click();
  await expect(toastWith(page, "for 1 item")).toBeVisible();
  const added = `Added ${name} to`;
  await dropped(
    page,
    () => toastWith(page, added).getByRole("button", { name: t.autoAdd.undo, exact: true }).click(),
    t.autoAdd.undoFailedToast,
  );
  await toastWith(page, t.autoAdd.undoFailedToast).getByRole("button", { name: t.autoAdd.undo, exact: true }).click();
  await expect(toastWith(page, "Removed from")).toBeVisible();
});

test("filters that can't be remembered say nothing and still apply", async ({ page, isMobile }) => {
  const [low, stocked] = [unique("Butter"), unique("Rice")];
  await seedItem(low, { quantity: 0.5 });
  await seedItem(stocked, { quantity: 9 });
  await openInventory(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const connection = await dropServerActions(page);
  const chip = format(t.summaryLow, { count: 1 });
  if (isMobile) {
    await main(page).getByRole("button", { name: t.filtersButton, exact: true }).click();
    const filters = page.getByRole("dialog", { name: t.filtersDialogTitle });
    await filters.getByRole("button", { name: format(t.summaryStatusChip, { text: chip }), exact: true }).click();
    await closeDialog(page, filters);
  } else {
    await main(page).getByRole("button", { name: chip, exact: true }).click();
  }
  await expect.poll(() => connection.dropped()).toBe(1);
  await expect(main(page).getByText(stocked, { exact: true }).filter({ visible: true })).toHaveCount(0);
  await expect(main(page).getByText(low, { exact: true }).filter({ visible: true })).toHaveCount(1);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  expect(errors).toEqual([]);
  await expectNoCrash(page);
  await connection.restore();
});

/** Fills Add item with something in every kind of field. */
async function fillAddItem(page: Page, name: string) {
  await addItem(page).click();
  const dialog = page.getByRole("dialog", { name: t.addDialogTitle });
  const fields = {
    name: dialog.getByLabel(t.nameLabel, { exact: true }),
    category: dialog.getByRole("combobox", { name: t.categoryLabel }),
    location: dialog.getByRole("combobox", { name: t.locationLabel }),
    quantity: dialog.getByLabel(t.quantityLabel, { exact: true }),
    unit: dialog.getByRole("combobox", { name: t.unitLabel }),
    threshold: dialog.getByLabel(t.runningLowBelowLabel, { exact: true }),
  };
  const typed = { name, category: "Preserves", location: "Cellar", quantity: "7", unit: "jar", threshold: "2" };
  for (const key of Object.keys(typed) as (keyof typeof typed)[]) {
    await fields[key].fill(typed[key]);
    // Closes a combobox's suggestions, which keep the rest of the dialog inert.
    if (key !== "name") await fields[key].press("Tab");
  }
  const neverExpires = dialog.getByRole("checkbox", { name: t.neverExpiresLabel });
  await neverExpires.check();
  return {
    dialog,
    submit: dialog.getByRole("button", { name: t.addItem, exact: true }),
    expectKept: async () => {
      for (const key of Object.keys(typed) as (keyof typeof typed)[]) await expect(fields[key]).toHaveValue(typed[key]);
      await expect(neverExpires).toBeChecked();
    },
  };
}

test("a dropped Add item keeps everything entered, and a retry saves it once", async ({ page }) => {
  await seedItem(unique("Rice"));
  await openInventory(page);
  const name = unique("Plum jam");
  const { dialog, submit, expectKept } = await fillAddItem(page, name);

  await dropped(page, () => submit.click(), unconfirmed, dialog);
  await expectKept();
  await expect(submit).toBeEnabled();

  await submit.click();
  await expect(dialog).toHaveCount(0);
  expect((await savedItems()).filter((item) => item.name === name)).toEqual([
    { name, quantity: 7, unit: "jar", shelfLifeDays: -1 },
  ]);

  // A cancelled attempt's error doesn't greet the next opening.
  await waitForDialogHistory(page);
  await addItem(page).click();
  await dialog.getByLabel(t.nameLabel, { exact: true }).fill(unique("Honey"));
  await dropped(page, () => submit.click(), unconfirmed, dialog);
  await closeDialog(page, dialog);
  await addItem(page).click();
  await expect(submit).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("Add item with only the answer lost says the same, and the item is there after a reload", async ({ page }) => {
  await seedItem(unique("Rice"));
  await openInventory(page);
  const name = unique("Plum jam");
  const { dialog, submit, expectKept } = await fillAddItem(page, name);
  const connection = await dropServerActions(page, "response");
  await submit.click();
  await expectInView(dialog.getByRole("alert").filter({ hasText: unconfirmed }));
  expect(connection.dropped()).toBe(1);
  await expectKept();
  await connection.restore();

  await closeDialog(page, dialog);
  await page.reload();
  await expect(main(page).getByText(name, { exact: true }).filter({ visible: true })).toHaveCount(1);
  expect((await savedItems()).filter((item) => item.name === name)).toHaveLength(1);
});

test("an Add item closed before its request fails says so in a toast", async ({ page }) => {
  await seedItem(unique("Rice"));
  await openInventory(page);
  const { dialog, submit } = await fillAddItem(page, unique("Plum jam"));
  let sent = 0;
  let fail!: () => void;
  const hang = new Promise<void>((resolve) => (fail = resolve));
  await page.route("**/*", async (route) => {
    if (!("next-action" in route.request().headers())) return route.fallback();
    sent++;
    await hang;
    return route.abort("connectionfailed");
  });
  await submit.click();
  await expect.poll(() => sent).toBe(1);
  await closeDialog(page, dialog);
  await addItem(page).click();
  await expect(dialog).toBeVisible();
  fail();
  await expect(toastWith(page, unconfirmed)).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expectNoCrash(page);
});

test("a dropped add to an existing item can be retried", async ({ page }) => {
  const name = unique("Butter");
  await seedItem(name);
  await openInventory(page);
  await addItem(page).click();
  const dialog = page.getByRole("dialog", { name: t.addDialogTitle });
  await dialog.getByLabel(t.nameLabel, { exact: true }).fill(name);
  await dialog.getByLabel(t.quantityLabel, { exact: true }).fill("2");
  const add = dialog.getByRole("button", { name: t.duplicateAddToExisting, exact: true });
  await dropped(page, () => add.click(), unconfirmed, dialog);
  await expect(dialog.getByLabel(t.quantityLabel, { exact: true })).toHaveValue("2");

  // Typing the name again brings the notice back without the old error, which
  // would take focus.
  const field = dialog.getByLabel(t.nameLabel, { exact: true });
  await field.fill("");
  await expect(add).toHaveCount(0);
  await field.pressSequentially(name);
  await expect(add).toBeVisible();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(name);
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  await add.click();
  await expect(dialog).toHaveCount(0);
  expect(await amountOf(name)).toBe(6);
});

test("an add to an existing item that fails after the name changed is a toast, and typing goes on", async ({ page }) => {
  const [butter, rice] = [unique("Butter"), unique("Rice")];
  await seedItem(butter);
  await seedItem(rice);
  await openInventory(page);
  await addItem(page).click();
  const dialog = page.getByRole("dialog", { name: t.addDialogTitle });
  const field = dialog.getByLabel(t.nameLabel, { exact: true });
  await field.fill(butter);
  let sent = 0;
  let fail!: () => void;
  const hang = new Promise<void>((resolve) => (fail = resolve));
  await page.route("**/*", async (route) => {
    if (!("next-action" in route.request().headers())) return route.fallback();
    sent++;
    await hang;
    return route.abort("connectionfailed");
  });
  await dialog.getByRole("button", { name: t.duplicateAddToExisting, exact: true }).click();
  await expect.poll(() => sent).toBe(1);
  await field.fill(rice);
  fail();
  await expect(toastWith(page, unconfirmed)).toBeVisible();
  await expect(dialog.getByText(rice)).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(rice);
});

test("a dropped edit keeps the new values and can be retried", async ({ page, isMobile }) => {
  const name = unique("Butter");
  await seedItem(name);
  await openInventory(page);
  if (isMobile) {
    await main(page).getByRole("button", { name: t.moreActions, exact: true }).click();
    await page.getByRole("menuitem", { name: t.edit, exact: true }).click();
  } else {
    await main(page).getByRole("button", { name: t.editAriaLabel, exact: true }).click();
  }
  const dialog = page.getByRole("dialog", { name: t.editDialogTitle });
  const quantity = dialog.getByLabel(t.quantityLabel, { exact: true });
  await quantity.fill("9");
  const save = dialog.getByRole("button", { name: t.save, exact: true });
  await dropped(page, () => save.click(), notSaved, dialog);
  await expect(quantity).toHaveValue("9");
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(await amountOf(name)).toBe(9);
});

test("an empty inventory's quick row and starter kit survive a dropped request", async ({ page }) => {
  const toggle = main(page).getByRole("button", { name: t.quickAddToggle, exact: true });
  await open(page, "/dashboard/inventory", toggle);
  const kit = t.starterKits.kits[0];
  const addKit = main(page).getByRole("button", {
    name: format(plural(kit.items.length, t.starterKits.addSelected), { count: kit.items.length }),
    exact: true,
  });
  await dropped(page, () => addKit.click(), notSaved);
  await expect(addKit).toBeEnabled();

  await toggle.click();
  const name = main(page).getByLabel(t.nameLabel, { exact: true });
  const typed = unique("Barley");
  await name.fill(typed);
  await main(page).getByLabel(t.quantityLabel, { exact: true }).fill("3");
  const add = main(page).getByRole("button", { name: t.quickAdd.add, exact: true });
  await dropped(page, () => add.click(), unconfirmed);
  await expect(name).toHaveValue(typed);
  await expect(main(page).getByLabel(t.quantityLabel, { exact: true })).toHaveValue("3");

  // The kit first: any saved item takes the empty state, and both, away.
  await addKit.click();
  await expect(toastWith(page, `items from ${kit.label}`)).toBeVisible();
  expect(await savedItems()).toHaveLength(kit.items.length);
});

test("the quick row's retry adds the item once", async ({ page }) => {
  const toggle = main(page).getByRole("button", { name: t.quickAddToggle, exact: true });
  await open(page, "/dashboard/inventory", toggle);
  await toggle.click();
  const name = unique("Barley");
  await main(page).getByLabel(t.nameLabel, { exact: true }).fill(name);
  const add = main(page).getByRole("button", { name: t.quickAdd.add, exact: true });
  await dropped(page, () => add.click(), unconfirmed);
  await add.click();
  await expect.poll(async () => (await savedItems()).map((item) => item.name)).toEqual([name]);
});

test("a dropped correction in Check stock stays on its item with the amount typed", async ({ page, isMobile }) => {
  const name = unique("Lentils");
  await seedItem(name);
  await openFromHeader(page, isMobile, t.stockCheck.triggerLabel);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: t.stockCheck.allLocations }).click();
  const amount = dialog.getByRole("textbox");
  await amount.fill("7");
  const next = dialog.getByRole("button", { name: t.stockCheck.next, exact: true });
  await dropped(page, () => next.click(), notSaved, dialog);
  await expect(amount).toHaveValue("7");
  await next.click();
  await expect(dialog.getByText(format(t.stockCheck.summary, { checked: 1, corrected: 1 }))).toBeVisible();
  expect(await amountOf(name)).toBe(7);
});

test("a dropped Paste a list keeps its rows and can be retried", async ({ page, isMobile }) => {
  await seedItem(unique("Rice"));
  await openFromHeader(page, isMobile, t.pasteList.triggerLabel);
  const names = [unique("Oats"), unique("Yeast")];
  const paste = page.getByRole("dialog", { name: t.pasteList.dialogTitle });
  await paste.getByRole("textbox").fill(names.join("\n"));
  await paste.getByRole("button", { name: t.pasteList.parseButton, exact: true }).click();
  const review = page.getByRole("dialog", { name: t.pasteList.reviewTitle });
  const add = review.getByRole("button", { name: format(plural(2, t.pasteList.addAllButton), { count: 2 }), exact: true });
  await dropped(page, () => add.click(), notSaved);
  await expect(add).toBeEnabled();
  await expect(review.getByRole("textbox", { name: t.nameLabel, exact: true }).first()).toHaveValue(names[0]);
  await add.click();
  await expect(review).toHaveCount(0);
  expect((await savedItems()).map((item) => item.name)).toEqual(expect.arrayContaining(names));
});

// The typed barcode runs the same flow as a scanned one, without a camera.
test("Scan keeps a typed barcode that didn't get through, and its Undo and list button come back", async ({
  page,
  isMobile,
}) => {
  const s = t.stockScan;
  const name = unique("Tomatoes");
  const barcode = "4006381333931";
  await seedItem(name, { quantity: 1, barcode });
  await openFromHeader(page, isMobile, s.triggerLabel);
  const dialog = page.getByRole("dialog", { name: s.dialogTitle });
  await dialog.getByRole("button", { name: s.usedUp, exact: true }).click();
  const field = dialog.getByLabel(s.manualLabel);
  await field.fill(barcode);
  const go = dialog.getByRole("button", { name: s.manualSubmit, exact: true });
  await dropped(page, () => go.click(), unconfirmed);
  await expect(field).toHaveValue(barcode);
  await expect(go).toBeEnabled();
  await go.click();

  const row = dialog.getByRole("listitem").filter({ hasText: name });
  await expect(row).toBeVisible();
  await expect(field).toHaveValue("");
  const addToList = row.getByRole("button", { name: s.addToList });
  await dropped(page, () => addToList.click(), notSaved);
  await addToList.click();
  await expect(toastWith(page, `Added ${name} to`)).toBeVisible();
  await expect(addToList).toHaveCount(0);

  const undo = row.getByRole("button", { name: s.undo, exact: true });
  await dropped(page, () => undo.click(), unconfirmed);
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(undo).toHaveCount(0);
  await expect.poll(() => amountOf(name)).toBe(1);
});

test("Scan's new-barcode question stays open when its answer didn't get through", async ({ page, isMobile }) => {
  const s = t.stockScan;
  const known = unique("Tomatoes");
  await seedItem(known);
  // The lookup, answered here so Open Food Facts isn't asked.
  await page.route(
    (url) => url.pathname === "/dashboard/inventory",
    async (route) => {
      const body = route.request().postData() ?? "";
      const barcode = /^\["(\d+)",1\]$/.exec(body)?.[1];
      if (!barcode) return route.fallback();
      await route.fulfill({
        status: 200,
        contentType: "text/x-component",
        body: `0:{"a":"$@1","f":"","b":"e2e"}\n1:${JSON.stringify({ kind: "unknown", barcode, name: null, category: null })}\n`,
      });
    },
  );
  await openFromHeader(page, isMobile, s.triggerLabel);
  const dialog = page.getByRole("dialog", { name: s.dialogTitle });
  const ask = async (barcode: string) => {
    await dialog.getByLabel(s.manualLabel).fill(barcode);
    await dialog.getByRole("button", { name: s.manualSubmit, exact: true }).click();
    await expect(dialog.getByText(format(s.unknownTitle, { barcode }))).toBeVisible();
  };

  await ask("5901234123457");
  const name = unique("Oat drink");
  const newName = dialog.getByLabel(s.newItemNameLabel, { exact: true });
  await newName.fill(name);
  const addAsNew = dialog.getByRole("button", { name: s.addAsNew, exact: true });
  await dropped(page, () => addAsNew.click(), unconfirmed);
  await expect(newName).toHaveValue(name);
  await addAsNew.click();
  await expect(dialog.getByRole("listitem").filter({ hasText: name })).toBeVisible();
  expect(await amountOf(name)).toBe(1);

  await ask("4006381333931");
  const pick = dialog.getByRole("combobox", { name: s.thisIsLabel });
  await pick.fill(known);
  await pickComboboxOption(page.getByRole("option", { name: known }));
  const link = dialog.getByRole("button", { name: s.link, exact: true });
  await dropped(page, () => link.click(), unconfirmed);
  await expect(pick).toHaveValue(known);
  await link.click();
  await expect(dialog.getByRole("listitem").filter({ hasText: known })).toBeVisible();
  expect(await amountOf(known)).toBe(5);
});

type ScannedRow = { name: string; quantity: number; matchedItemId?: string; matchedItemName?: string };

/** Opens the shelf scan with the AI's answer to a photo faked as `items`. */
async function openShelfScan(page: Page, isMobile: boolean, items: ScannedRow[]) {
  const s = t.aiShelfScan;
  await page.route(
    (url) => url.pathname === "/dashboard/inventory",
    async (route) => {
      if (!(route.request().postData() ?? "").includes("data:image")) return route.fallback();
      await route.fulfill({
        status: 200,
        contentType: "text/x-component",
        body: `0:{"a":"$@1","f":"","b":"e2e"}\n1:${JSON.stringify({ items })}\n`,
      });
    },
  );
  await openFromHeader(page, isMobile, s.triggerLabel);
  const dialog = page.getByRole("dialog", { name: s.dialogTitle });
  await expect(dialog).toBeVisible();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const pickPhoto = () =>
    page
      .locator('input[type="file"][accept="image/*"]:not([capture])')
      .setInputFiles({ name: "shelf.png", mimeType: "image/png", buffer: png });
  return { dialog, pickPhoto };
}

// Ten rows, so the review scrolls and its button is far from its top.
const scannedShelf = (): ScannedRow[] => Array.from({ length: 10 }, () => ({ name: unique("Chickpeas"), quantity: 2 }));

test("the shelf scan's photo and its save both say when they didn't get through", async ({ page, isMobile }) => {
  await seedItem(unique("Rice"));
  const shelf = scannedShelf();
  const { dialog, pickPhoto } = await openShelfScan(page, isMobile, shelf);

  await dropped(page, pickPhoto, t.aiShelfScan.requestFailedError, dialog);
  await pickPhoto();
  await expect(dialog.getByRole("listitem")).toHaveCount(10);

  const add = dialog.getByRole("button", { name: format(plural(10, t.bulkScan.addAllButton), { count: 10 }), exact: true });
  await add.scrollIntoViewIfNeeded();
  await dropped(page, () => add.click(), notSaved);
  await expect(toastWith(page, notSaved)).toBeInViewport({ ratio: 1 });
  await expect(add).toBeEnabled();
  await add.click();
  await expect(dialog).toHaveCount(0);
  expect(await amountOf(shelf[9].name)).toBe(2);
});

test("a shelf restock that half got through says so, and its retry saves only the rest", async ({ page, isMobile }) => {
  const known = unique("Rice");
  const id = await seedItem(known);
  const shelf = scannedShelf();
  const { dialog, pickPhoto } = await openShelfScan(page, isMobile, [
    { name: known, quantity: 6, matchedItemId: id, matchedItemName: known },
    ...shelf,
  ]);
  await dialog.getByRole("button", { name: t.aiShelfScan.modeRestockLabel, exact: true }).click();
  await pickPhoto();
  const apply = (count: number) =>
    dialog.getByRole("button", { name: format(plural(count, t.aiShelfScan.applyRestockButton), { count }), exact: true });
  await apply(11).scrollIntoViewIfNeeded();

  // Only the request with the new items is lost.
  const loseNewItems = (route: Route) =>
    (route.request().postData() ?? "").includes(shelf[0].name) ? route.abort("connectionfailed") : route.fallback();
  await page.route("**/*", loseNewItems);
  await apply(11).click();
  await expect(toastWith(page, notSaved)).toBeInViewport({ ratio: 1 });
  await expect(toastWith(page, notSaved)).toHaveAttribute("data-front", "true");
  await page.unroute("**/*", loseNewItems);
  await expect(dialog.getByRole("listitem")).toHaveCount(10);
  expect(await amountOf(known)).toBe(6);

  await apply(10).click();
  await expect(dialog).toHaveCount(0);
  expect((await savedItems()).map((item) => item.name).sort()).toEqual([known, ...shelf.map((row) => row.name)].sort());
});

test("the catalog's Not duplicates, merge preview and merge can each be retried", async ({ page }) => {
  const tag = uniqueTag();
  const keeper = `${tag} egg`;
  // Enough of them that the preview is taller than a phone's sheet.
  const merged = ["eggs", "egg.", "egg!", "eggs.", "eggs!", "egg?"].map((word) => `${tag} ${word}`);
  await seedItem(keeper, { quantity: 6 });
  for (const name of merged) await seedItem(name, { quantity: 0 });
  const pair = page.getByRole("listitem", { name: keeper, exact: true });
  const merge = pair.getByRole("button", {
    name: format(plural(merged.length, t.catalog.mergeButton), { count: merged.length, name: keeper }),
    exact: true,
  });
  await open(page, "/dashboard/inventory/items?filter=duplicates", merge);

  const notDuplicates = pair.getByRole("button", { name: t.catalog.notDuplicates, exact: true });
  await dropped(page, () => notDuplicates.click(), notSent);
  await expect(notDuplicates).toBeEnabled();

  const copy = t.catalog.mergeDialog;
  const dialog = page.getByRole("dialog", { name: format(copy.title, { name: keeper }) });
  // While the preview is on its way there is a way out besides the ✕.
  const held = await holdServerActions(page, "/dashboard/inventory/items");
  await merge.click();
  await expect(dialog.getByText(copy.loading)).toBeVisible();
  await dialog.getByRole("button", { name: copy.cancel, exact: true }).click();
  await expect(dialog).toHaveCount(0);
  held.release();
  await waitForDialogHistory(page);

  await dropped(page, () => merge.click(), notSent, dialog);
  await expect(dialog.getByRole("button", { name: copy.cancel, exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: copy.tryAgain, exact: true }).click();
  for (const name of merged) await expect(dialog.getByRole("listitem").getByText(name, { exact: true })).toBeVisible();

  const confirm = dialog.getByRole("button", { name: copy.merge, exact: true });
  await dropped(page, () => confirm.click(), notSent, dialog);
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await savedItems()).map((item) => item.name)).toEqual([keeper]);
});

test("a dropped Not duplicates works on the next tap", async ({ page }) => {
  const tag = uniqueTag();
  await seedItem(`${tag} leek`);
  await seedItem(`${tag} leeks`, { quantity: 0 });
  const button = main(page).getByRole("button", { name: t.catalog.notDuplicates, exact: true });
  await open(page, "/dashboard/inventory/items?filter=duplicates", button);
  await dropped(page, () => button.click(), notSent);
  await button.click();
  await expect(toastWith(page, t.catalog.notDuplicatesDone)).toBeVisible();
  await expect(button).toHaveCount(0);
});

test("the item page's unit, conversion and learned-name saves can each be retried", async ({ page }) => {
  const p = t.itemPage;
  const id = await seedItem(unique("Flour"), { quantity: 2 });
  const alias = `plain flour ${uniqueTag()}`;
  await withDb((client) =>
    client.query(
      `INSERT INTO "ItemAlias" (id, "householdId", "normalizedName", "inventoryItemId") VALUES ($1, $2, $3, $4)`,
      [`${id}-alias`, homeId, alias, id],
    ),
  );
  const removeAlias = main(page).getByRole("button", { name: format(p.removeAliasAriaLabel, { name: alias }) });
  await open(page, `/dashboard/inventory/items/${id}`, removeAlias);
  await dropped(page, () => removeAlias.click(), notSent);
  await expect(removeAlias).toBeEnabled();
  await removeAlias.click();
  await expect(removeAlias).toHaveCount(0);

  // A conversion: saved, then deleted.
  await openItemUnits(page);
  await main(page).getByRole("button", { name: p.addConversion, exact: true }).click();
  const conversion = page.getByRole("dialog", { name: p.conversionDialog.addTitle });
  const unit = conversion.getByRole("combobox", { name: p.conversionDialog.unitLabel });
  const amount = conversion.getByLabel(p.conversionDialog.amountLabel, { exact: true });
  await unit.fill("bucket");
  await unit.press("Tab");
  await amount.fill("5");
  const save = conversion.getByRole("button", { name: p.conversionDialog.save, exact: true });
  await dropped(page, () => save.click(), notSent, conversion);
  await expect(unit).toHaveValue("bucket");
  await expect(amount).toHaveValue("5");
  await save.click();
  await expect(conversion).toHaveCount(0);

  const remove = main(page).getByRole("button", { name: format(p.deleteConversionAriaLabel, { unit: "bucket" }) });
  await remove.click();
  const confirm = page.getByRole("dialog", { name: format(p.confirmDeleteConversion.title, { unit: "bucket" }) });
  const confirmDelete = confirm.getByRole("button", { name: p.confirmDeleteConversion.confirm, exact: true });
  await dropped(page, () => confirmDelete.click(), notSent);
  await expect(confirmDelete).toBeEnabled();
  await confirmDelete.click();
  await expect(confirm).toHaveCount(0);
  await expect(remove).toHaveCount(0);

  await main(page).getByRole("button", { name: p.changeUnit, exact: true }).click();
  const change = page.getByRole("dialog", { name: p.changeUnitDialog.title });
  const newUnit = change.getByRole("combobox", { name: p.changeUnitDialog.newUnitLabel });
  const factor = change.getByRole("textbox", { name: /^How many g is 1 / });
  await newUnit.fill("g");
  await newUnit.press("Tab");
  await factor.fill("500");
  const submit = change.getByRole("button", { name: p.changeUnitDialog.save, exact: true });
  await dropped(page, () => submit.click(), notSent, change);
  await expect(newUnit).toHaveValue("g");
  await expect(factor).toHaveValue("500");
  await submit.click();
  await expect(change).toHaveCount(0);
  await expect.poll(async () => (await savedItems())[0]).toMatchObject({ quantity: 1000, unit: "g" });
});
