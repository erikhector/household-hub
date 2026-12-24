import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import bcrypt from "bcryptjs";
import { en } from "@/lib/i18n/dictionaries/en";
import { format } from "@/lib/i18n/format";
import { unique, uniqueId, withDb } from "./db";
import { E2E_PASSWORD } from "./seed-data";
import { dismissCookieNotice, expectHydrated, expectRouterPatched, openPalette, waitForDialogHistory } from "./ui";

// UX-220: a save that never reaches the server (a dropped connection) used to
// throw to the dashboard error boundary, which replaced the page and took what
// was typed with it. Now the task sheet, the household name, the default split
// and the create dialog keep the input and show an error line, and every
// click action on the household's settings toasts and goes back to what was
// saved.
//
// Each test has its own owner with two households, and the first of them has a
// second member. That is what the switch, the delete and the default split
// need, and it means the delete only ever touches a household made here.
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

const failed = en.errors.requestFailed;
const settings = en.household;

let ownerId = "";
let partnerId = "";
let homeId = "";
let cabinId = "";
let homeName = "";
let cabinName = "";

test.beforeEach(async ({ page, context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  ownerId = uniqueId("e2e-ux220-owner");
  partnerId = uniqueId("e2e-ux220-partner");
  homeId = uniqueId("e2e-ux220-home");
  cabinId = uniqueId("e2e-ux220-cabin");
  homeName = unique("Home");
  cabinName = unique("Cabin");
  await withDb(async (client) => {
    const hash = await bcrypt.hash(E2E_PASSWORD, 10);
    await client.query(
      `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale)
       VALUES ($1, $2, $5, 'Ada', now(), 'en'), ($3, $4, $5, 'Bo', now(), 'en')`,
      [ownerId, `${ownerId}@squirrel.test`, partnerId, `${partnerId}@squirrel.test`, hash],
    );
    // One at a time so createdAt orders them: Home is the first, so active.
    for (const [id, name] of [
      [homeId, homeName],
      [cabinId, cabinName],
    ]) {
      await client.query(`INSERT INTO "Household" (id, name) VALUES ($1, $2)`, [id, name]);
      await client.query(
        `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'OWNER')`,
        [`${id}-owner`, id, ownerId],
      );
    }
    await client.query(
      `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'CONTRIBUTOR')`,
      [`${homeId}-partner`, homeId, partnerId],
    );
    await client.query(`INSERT INTO "BudgetCategory" (id, "householdId", name, type) VALUES ($1, $2, 'Food', 'EXPENSE')`, [
      `${homeId}-category`,
      homeId,
    ]);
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
    // Every household this test's own user is in: the two above and any the
    // create dialog made.
    await client.query(
      `DELETE FROM "Household" WHERE id IN (SELECT "householdId" FROM "HouseholdMember" WHERE "userId" = $1)`,
      [ownerId],
    );
    await client.query(`DELETE FROM "User" WHERE id = ANY($1)`, [[ownerId, partnerId]]);
  });
});

/** Aborts every Server Action POST until `restore()`; page loads still work.
 * `dropped()` counts them, so a check can tell a refused save from one that
 * was never sent. With `"response"` the server gets the request and does the
 * work, and only its answer is lost. */
async function dropServerActions(page: Page, lose: "request" | "response" = "request") {
  let count = 0;
  const pattern = "**/*";
  const handler = async (route: Route) => {
    const request = route.request();
    if (request.method() !== "POST" || !("next-action" in request.headers())) return route.fallback();
    if (lose === "response") await route.fetch({ maxRedirects: 0 });
    count++;
    return route.abort("connectionfailed");
  };
  await page.route(pattern, handler);
  return { dropped: () => count, restore: () => page.unroute(pattern, handler) };
}

async function expectNoCrash(page: Page) {
  await expect(page.getByText(/hit a problem|something went wrong|you're offline/i)).toHaveCount(0);
}

async function expectFailedToast(page: Page) {
  await expect(page.getByRole("listitem").filter({ hasText: failed }).first()).toBeVisible();
  await expectNoCrash(page);
}

const errorLine = (scope: Page | Locator) => scope.getByRole("alert").filter({ hasText: failed });

async function openSettings(page: Page) {
  await page.goto("/dashboard/household?tab=settings");
  await expectHydrated(page.getByRole("textbox", { name: settings.rename.label, exact: true }));
  await expectRouterPatched(page);
}

test("a dropped task save keeps the sheet and what was typed, and a retry saves it", async ({ page }) => {
  const t = en.tasks;
  const title = unique("Descale the kettle");
  const notes = "Vinegar is under the sink";
  const repeat = t.recurrenceNamedOption.twoWeeks;

  await page.goto("/dashboard/tasks");
  const add = page.getByRole("button", { name: t.addTask });
  await expectHydrated(add);
  await expectRouterPatched(page);
  await add.click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("textbox", { name: t.addTaskAriaLabel }).fill(title);
  await sheet.getByRole("textbox", { name: t.notesLabel }).fill(notes);
  await sheet.getByRole("combobox", { name: t.recurrenceLabel }).click();
  await page.getByRole("option", { name: repeat }).click();

  const connection = await dropServerActions(page);
  // From the top of the form, where the error line is out of sight on a phone.
  await sheet.getByRole("textbox", { name: t.addTaskAriaLabel }).scrollIntoViewIfNeeded();
  const submit = sheet.getByRole("button", { name: t.add, exact: true });
  await submit.click();
  await expect(errorLine(sheet)).toBeInViewport({ ratio: 1 });
  // Above the footer that sticks to the sheet's bottom, not behind it.
  await expect
    .poll(async () => {
      const [line, button] = await Promise.all([errorLine(sheet).boundingBox(), submit.boundingBox()]);
      return button!.y - (line!.y + line!.height);
    })
    .toBeGreaterThan(0);
  await expectNoCrash(page);
  await expect(sheet.getByRole("textbox", { name: t.addTaskAriaLabel })).toHaveValue(title);
  await expect(sheet.getByRole("textbox", { name: t.notesLabel })).toHaveValue(notes);
  await expect(sheet.getByRole("combobox", { name: t.recurrenceLabel })).toContainText(repeat);

  await connection.restore();
  await submit.click();
  await expect(sheet).toHaveCount(0);
  await waitForDialogHistory(page);
  await page.reload();
  const row = page.getByRole("main").getByRole("button", { name: title, exact: true });
  await expectHydrated(row);
  await expectRouterPatched(page);
  await row.click();
  await expect(sheet.getByRole("textbox", { name: t.notesLabel })).toHaveValue(notes);
  await expect(sheet.getByRole("combobox", { name: t.editTask.recurrenceLabel })).toContainText(repeat);

  // The edit sheet is the same form. Cancelled, its error is gone next time.
  const field = sheet.getByRole("textbox", { name: t.addTaskAriaLabel });
  await field.fill(`${title} again`);
  await dropServerActions(page);
  await sheet.getByRole("button", { name: t.editTask.save, exact: true }).click();
  await expect(errorLine(sheet)).toBeVisible();
  await expect(field).toHaveValue(`${title} again`);
  await sheet.getByRole("button", { name: t.editTask.cancel, exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await waitForDialogHistory(page);
  await row.click();
  await expect(field).toHaveValue(title);
  await expect(errorLine(sheet)).toHaveCount(0);
  await sheet.getByRole("button", { name: t.editTask.cancel, exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await waitForDialogHistory(page);

  // So is the add sheet's, and what was typed, when the command palette opens
  // it (`?add=1`) rather than its own button.
  await add.click();
  await field.fill(title);
  await submit.click();
  await expect(errorLine(sheet)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await waitForDialogHistory(page);
  const palette = await openPalette(page);
  await palette.getByRole("combobox", { name: en.commandPalette.inputLabel }).fill(en.commandPalette.addTask);
  await page.keyboard.press("Enter");
  await expect(field).toBeVisible({ timeout: 20_000 });
  await expect(field).toHaveValue("");
  await expect(errorLine(sheet)).toHaveCount(0);
});

test("a dropped household rename keeps the typed name, and a retry saves it", async ({ page }) => {
  const t = settings.rename;
  const newName = unique("Villa");
  await openSettings(page);
  const field = page.getByRole("textbox", { name: t.label, exact: true });
  const save = page.getByRole("button", { name: t.save });

  await field.fill(newName);
  const connection = await dropServerActions(page);
  await save.click();
  await expect(errorLine(page)).toBeVisible();
  await expectNoCrash(page);
  await expect(field).toHaveValue(newName);

  await connection.restore();
  await save.click();
  await expect(page.getByText(t.savedToast)).toBeVisible();
  await expect(errorLine(page)).toHaveCount(0);
  await page.reload();
  await expect(field).toHaveValue(newName);
});

test("a dropped settings change toasts and goes back to what was saved", async ({ page }) => {
  // Nine settings, each with a page load of its own (which also clears the
  // last one's toast).
  test.slow();
  await openSettings(page);
  const connection = await dropServerActions(page);
  const main = page.getByRole("main");

  async function dropsBack(act: () => Promise<void>, expectSaved: () => Promise<void>) {
    const before = connection.dropped();
    await expectSaved();
    await act();
    await expectFailedToast(page);
    expect(connection.dropped()).toBe(before + 1);
    await expectSaved();
    await openSettings(page);
  }

  for (const label of [settings.shoppingSettings.autoAddLabel, settings.acornStash.label]) {
    const box = main.getByRole("checkbox", { name: label });
    const saved = await box.isChecked();
    await dropsBack(
      () => box.click(),
      () => expect(box).toBeChecked({ checked: saved }),
    );
  }

  const vegetarian = en.mealPlanning.recipeTags.vegetarian;
  const diet = main
    .getByRole("group", { name: settings.requiredDiet.groupLabel })
    .getByRole("button", { name: vegetarian, exact: true });
  await dropsBack(
    () => diet.click(),
    () => expect(diet).toHaveAttribute("aria-pressed", "false"),
  );

  const themes = settings.weekdayThemes;
  await main.getByText(themes.monday, { exact: true }).click();
  const theme = main
    .getByRole("group", { name: format(themes.groupLabel, { day: themes.monday }) })
    .getByRole("button", { name: vegetarian, exact: true });
  await dropsBack(
    () => theme.click(),
    () => expect(theme).toHaveAttribute("aria-pressed", "false"),
  );

  for (const [label, option] of [
    [settings.inventorySync.label, null],
    [settings.shoppingExpense.label, "Food"],
    [settings.currency.label, /\(EUR\)/],
    [settings.budgetMonth.label, "25"],
  ] as const) {
    const select = main.getByRole("combobox", { name: label });
    const saved = (await select.textContent())!;
    // Inventory sync has two choices: take whichever isn't the saved one.
    const other =
      option ??
      [settings.inventorySync.onCheck, settings.inventorySync.onPutAway].find((choice) => !saved.includes(choice))!;
    await dropsBack(
      async () => {
        await select.click();
        await page.getByRole("option", { name: other, exact: true }).click();
      },
      () => expect(select).toHaveText(saved),
    );
  }

  const enable = main.getByRole("button", { name: settings.calendarFeed.enable });
  await dropsBack(
    () => enable.click(),
    () => expect(enable).toBeEnabled(),
  );
});

test("a dropped default split save keeps the shares, and a dropped clear or Undo changes nothing", async ({ page }) => {
  const t = settings.defaultSplit;
  await openSettings(page);
  const main = page.getByRole("main");
  const ada = main.getByRole("textbox", { name: format(t.shareAriaLabel, { name: "Ada" }) });
  const bo = main.getByRole("textbox", { name: format(t.shareAriaLabel, { name: "Bo" }) });
  const save = main.getByRole("button", { name: t.save });
  const clear = main.getByRole("button", { name: t.clear });

  async function savedShares() {
    return withDb(async (client) => {
      const { rows } = await client.query<{ weight: number | null }>(
        `SELECT "defaultSplitWeight" AS weight FROM "HouseholdMember" WHERE "householdId" = $1 ORDER BY role::text DESC`,
        [homeId],
      );
      return rows.map((row) => row.weight);
    });
  }

  await ada.fill("70");
  await bo.fill("30");
  let connection = await dropServerActions(page);
  await save.click();
  await expect(errorLine(main)).toBeVisible();
  await expectNoCrash(page);
  await expect(ada).toHaveValue("70");
  await expect(bo).toHaveValue("30");

  await connection.restore();
  await save.click();
  await expect(page.getByText(t.savedToast)).toBeVisible();
  await expect(errorLine(main)).toHaveCount(0);
  expect(await savedShares()).toEqual([70, 30]);

  connection = await dropServerActions(page);
  await clear.click();
  await expectFailedToast(page);
  await expect(ada).toHaveValue("70");
  await expect(bo).toHaveValue("30");
  expect(await savedShares()).toEqual([70, 30]);

  // A fresh page, so the next failed toast is the Undo's own.
  await connection.restore();
  await openSettings(page);
  await clear.click();
  await expect(page.getByText(t.clearedToast)).toBeVisible();
  await expect(ada).toHaveValue("50");
  await dropServerActions(page);
  await page.getByRole("button", { name: t.undo, exact: true }).click();
  await expectFailedToast(page);
  await expect(ada).toHaveValue("50");
  expect(await savedShares()).toEqual([null, null]);
});

/** The header (phone) or sidebar (desktop) button that opens the switcher. */
async function openSwitcher(page: Page, isMobile: boolean, name: string) {
  const trigger = page
    .getByRole(isMobile ? "banner" : "complementary")
    .getByRole("button", { name: new RegExp(name) });
  await expectHydrated(trigger);
  await expectRouterPatched(page);
  await trigger.click();
  return trigger;
}

test("a dropped household switch toasts and stays, and a retry switches", async ({ page, isMobile }) => {
  const connection = await dropServerActions(page);
  const trigger = await openSwitcher(page, isMobile, homeName);
  await page.getByRole("menuitem", { name: new RegExp(cabinName) }).click();
  await expectFailedToast(page);
  await expect(trigger).toBeVisible();
  await page.reload();
  await expect(trigger).toBeVisible();

  await connection.restore();
  await openSwitcher(page, isMobile, homeName);
  await page.getByRole("menuitem", { name: new RegExp(cabinName) }).click();
  await expect(
    page.getByRole(isMobile ? "banner" : "complementary").getByRole("button", { name: new RegExp(cabinName) }),
  ).toBeVisible();
});

test("a dropped household creation keeps the dialog and the name, and a retry creates it", async ({
  page,
  isMobile,
}) => {
  const t = settings.switcher;
  const newName = unique("Boathouse");
  const dialog = page.getByRole("dialog", { name: t.createNew });
  const field = dialog.getByRole("textbox", { name: t.nameLabel });
  const create = dialog.getByRole("button", { name: t.create });

  const connection = await dropServerActions(page);
  await openSwitcher(page, isMobile, homeName);
  await page.getByRole("menuitem", { name: t.createMenuItem }).click();
  await field.fill(newName);
  await create.click();
  await expect(errorLine(dialog)).toBeVisible();
  await expectNoCrash(page);
  await expect(field).toHaveValue(newName);

  // Closed and opened again, it starts clean.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await waitForDialogHistory(page);
  await openSwitcher(page, isMobile, homeName);
  await page.getByRole("menuitem", { name: t.createMenuItem }).click();
  await expect(field).toHaveValue("");
  await expect(errorLine(dialog)).toHaveCount(0);

  await field.fill(newName);
  await connection.restore();
  await create.click();
  await expect(
    page.getByRole(isMobile ? "banner" : "complementary").getByRole("button", { name: new RegExp(newName) }),
  ).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

/** The ids of the households the test's own user is still in. */
async function households() {
  return withDb(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `SELECT "householdId" AS id FROM "HouseholdMember" WHERE "userId" = $1`,
      [ownerId],
    );
    return rows.map((row) => row.id).sort();
  });
}

test("a dropped household delete toasts and deletes nothing, and a retry deletes it", async ({ page }) => {
  const t = settings.delete;
  const both = [homeId, cabinId].sort();

  await openSettings(page);
  const open = page.getByRole("main").getByRole("button", { name: t.trigger });
  const dialog = page.getByRole("dialog", { name: format(t.title, { name: homeName }) });

  // The check before the dialog opens.
  let connection = await dropServerActions(page);
  await open.click();
  await expectFailedToast(page);
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeEnabled();

  // The delete itself: the dialog stays, name typed, for the retry. A fresh
  // page first, so the failed toast is its own.
  await connection.restore();
  await openSettings(page);
  await open.click();
  const confirm = dialog.getByRole("textbox", { name: format(t.confirmLabel, { name: homeName }) });
  await confirm.fill(homeName);
  connection = await dropServerActions(page);
  await dialog.getByRole("button", { name: t.confirmButton }).click();
  await expectFailedToast(page);
  await expect(confirm).toHaveValue(homeName);
  expect(await households()).toEqual(both);

  await connection.restore();
  await dialog.getByRole("button", { name: t.confirmButton }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(dialog).toHaveCount(0);
  expect(await households()).toEqual([cabinId]);
});

// Only the answer is lost: the household is gone and the session has moved on
// to the next one, so a retry that deleted "the current household" would take
// that too. A third household, since the last one can't be deleted anyway.
test("a retry after a household delete whose answer was lost deletes nothing more", async ({ page }) => {
  const t = settings.delete;
  const boatId = uniqueId("e2e-ux220-boat");
  await withDb(async (client) => {
    await client.query(`INSERT INTO "Household" (id, name) VALUES ($1, $2)`, [boatId, unique("Boat")]);
    await client.query(`INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'OWNER')`, [
      `${boatId}-owner`,
      boatId,
      ownerId,
    ]);
  });
  const others = [cabinId, boatId].sort();

  await openSettings(page);
  await page.getByRole("main").getByRole("button", { name: t.trigger }).click();
  const dialog = page.getByRole("dialog", { name: format(t.title, { name: homeName }) });
  const confirm = dialog.getByRole("textbox", { name: format(t.confirmLabel, { name: homeName }) });
  await confirm.fill(homeName);
  const connection = await dropServerActions(page, "response");
  await dialog.getByRole("button", { name: t.confirmButton }).click();
  await expectFailedToast(page);
  await expect(confirm).toHaveValue(homeName);
  expect(await households()).toEqual(others);

  await connection.restore();
  await dialog.getByRole("button", { name: t.confirmButton }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(dialog).toHaveCount(0);
  expect(await households()).toEqual(others);
});
