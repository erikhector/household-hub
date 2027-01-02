import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import bcrypt from "bcryptjs";
import { en } from "@/lib/i18n/dictionaries/en";
import { format, plural } from "@/lib/i18n/format";
import { unique, uniqueId, withDb } from "./db";
import { E2E_PASSWORD } from "./seed-data";
import {
  addBillOrIncome,
  dismissCookieNotice,
  dropServerActions,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  pickComboboxOption,
  waitForDialogHistory,
  waitForSheetSettled,
} from "./ui";

// UX-222: a save that never reaches the server (a dropped connection) used to
// replace either budget page with the dashboard error boundary, taking the
// typed transaction with it. Now every budget form stays open with what was
// typed, ticked and picked plus an error line, and every click action toasts
// and leaves its row as it was.
//
// Each test has its own owner with two households, the first shared with a
// second member, so the due rows, debts and categories are only its own.
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

const t = en.budget;
const failed = en.errors.requestFailed;

let ownerId = "";
let partnerId = "";
let homeId = "";
let cabinId = "";
let homeName = "";
let cabinName = "";

test.beforeEach(async ({ page, context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  ownerId = uniqueId("e2e-ux222-owner");
  partnerId = uniqueId("e2e-ux222-partner");
  homeId = uniqueId("e2e-ux222-home");
  cabinId = uniqueId("e2e-ux222-cabin");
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
    await client.query(`DELETE FROM "Household" WHERE id = ANY($1)`, [[homeId, cabinId]]);
    await client.query(`DELETE FROM "User" WHERE id = ANY($1)`, [[ownerId, partnerId]]);
  });
});

/** Two expense categories, so a budget shows its tabs, not its set-up card. */
async function seedCategories(householdId = homeId) {
  await withDb((client) =>
    client.query(
      `INSERT INTO "BudgetCategory" (id, "householdId", name, type)
       VALUES ($1, $3, 'Food', 'EXPENSE'), ($2, $3, 'Housing', 'EXPENSE')`,
      [`${householdId}-food`, `${householdId}-housing`, householdId],
    ),
  );
}

/** A monthly bill due now, optionally split 50/50. */
async function seedRecurring(name: string, { split = false } = {}) {
  const id = uniqueId("e2e-ux222-template");
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "RecurringTemplate" (id, "householdId", "categoryId", name, amount, type, frequency, "dayOfMonth")
       VALUES ($1, $2, $3, $4, 900, 'EXPENSE', 'MONTHLY', 1)`,
      [id, homeId, `${homeId}-housing`, name],
    );
    if (split) {
      await client.query(
        `INSERT INTO "RecurringTemplateSplit" (id, "recurringTemplateId", "householdMemberId", "amountOwed")
         VALUES ($1, $3, $4, 450), ($2, $3, $5, 450)`,
        [`${id}-a`, `${id}-b`, id, `${homeId}-owner`, `${homeId}-partner`],
      );
    }
  });
  return id;
}

async function seedPersonalCategories() {
  await withDb((client) =>
    client.query(
      `INSERT INTO "PersonalBudgetCategory" (id, "userId", name, type)
       VALUES ($1, $3, 'Coffee', 'EXPENSE'), ($2, $3, 'Books', 'EXPENSE')`,
      [`${ownerId}-coffee`, `${ownerId}-books`, ownerId],
    ),
  );
}

/** Opens a page and waits until `ready` answers a click. */
async function open(page: Page, url: string, ready: Locator) {
  await page.goto(url);
  await expectHydrated(ready);
  await expectRouterPatched(page);
}

async function expectNoCrash(page: Page) {
  await expect(page.getByText(/hit a problem|something went wrong|you're offline/i)).toHaveCount(0);
}

const errorLine = (scope: Locator) => scope.getByRole("alert").filter({ hasText: failed });

/** Submits a form whose request is dropped: it stays open with the error line
 * in view, above the footer that sticks to a phone sheet's bottom. */
async function submitDropped(page: Page, dialog: Locator, submit: Locator) {
  const connection = await dropServerActions(page);
  await submit.click();
  await expect(errorLine(dialog)).toBeInViewport({ ratio: 1 });
  expect(connection.dropped()).toBe(1);
  await expect
    .poll(async () => {
      const [line, button] = await Promise.all([errorLine(dialog).boundingBox(), submit.boundingBox()]);
      return button!.y - (line!.y + line!.height);
    })
    .toBeGreaterThan(0);
  await expectNoCrash(page);
  return connection;
}

/** Holds Server Action POSTs, as a hanging connection does, until `finish`
 * aborts them or lets them through. Later ones go through as usual. */
async function hangServerActions(page: Page) {
  let finish!: (how: "abort" | "continue") => void;
  const outcome = new Promise<"abort" | "continue">((resolve) => (finish = resolve));
  let held = 0;
  let finished = false;
  await page.route("**/*", async (route: Route) => {
    const request = route.request();
    if (finished || request.method() !== "POST" || !("next-action" in request.headers())) return route.fallback();
    held++;
    return (await outcome) === "abort" ? route.abort("connectionfailed") : route.continue();
  });
  return {
    sent: () => expect.poll(() => held).toBe(1),
    finish: (how: "abort" | "continue") => {
      finished = true;
      finish(how);
    },
  };
}

async function closeDialog(page: Page, dialog: Locator) {
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await waitForDialogHistory(page);
}

async function expectFailedToast(page: Page) {
  await expect(page.getByRole("listitem").filter({ hasText: failed }).first()).toBeVisible();
  await expectNoCrash(page);
}

/** Taps the chip a user sees; the radio itself is visually hidden. */
async function pickChip(dialog: Locator, name: string) {
  await dialog.getByText(name, { exact: true }).click();
  await expect(dialog.getByRole("radio", { name, exact: true })).toBeChecked();
}

const moreFor = (page: Page, name: string) =>
  page.getByRole("main").getByRole("button", { name: format(t.dueWidget.moreAriaLabel, { name }) });

async function rowMenu(page: Page, name: string, item: string) {
  await moreFor(page, name).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

test("a dropped household transaction keeps everything entered, and a retry saves it once", async ({ page }) => {
  await seedCategories();
  const description = unique("Paint");
  const add = page.getByRole("main").getByRole("button", { name: t.addTransaction }).first();
  await open(page, "/dashboard/budget", add);
  await add.click();
  const dialog = page.getByRole("dialog", { name: t.addTransactionDialogTitle });
  const amount = dialog.getByLabel(t.amountLabel, { exact: true });
  const submit = dialog.getByRole("button", { name: t.add, exact: true });
  const ada = dialog.getByRole("textbox", { name: format(t.split.amountAriaLabel, { name: "Ada" }) });
  const bo = dialog.getByRole("textbox", { name: format(t.split.amountAriaLabel, { name: "Bo" }) });

  await amount.fill("300");
  await pickChip(dialog, "Food");
  await dialog.getByLabel(t.descriptionLabel).fill(description);
  await dialog.getByRole("checkbox", { name: t.split.toggleLabel }).check();
  await ada.fill("200");
  await bo.fill("100");

  const expectKept = async () => {
    await expect(amount).toHaveValue("300");
    await expect(dialog.getByRole("radio", { name: "Food", exact: true })).toBeChecked();
    await expect(dialog.getByLabel(t.descriptionLabel)).toHaveValue(description);
    await expect(dialog.getByRole("checkbox", { name: t.split.toggleLabel })).toBeChecked();
    await expect(ada).toHaveValue("200");
    await expect(bo).toHaveValue("100");
  };
  let connection = await submitDropped(page, dialog, submit);
  await expectKept();

  await connection.restore();
  await submit.click();
  await expect(dialog).toHaveCount(0);
  const saved = await withDb(async (client) => {
    const { rows } = await client.query<{ categoryId: string; amount: number; owed: number[] }>(
      `SELECT t."categoryId", t.amount, array_agg(s."amountOwed" ORDER BY s."amountOwed" DESC) AS owed
       FROM "Transaction" t JOIN "TransactionSplit" s ON s."transactionId" = t.id
       WHERE t."householdId" = $1 AND t.description = $2 GROUP BY t.id`,
      [homeId, description],
    );
    return rows;
  });
  expect(saved).toEqual([{ categoryId: `${homeId}-food`, amount: 300, owed: [200, 100] }]);

  // The saved toast's Undo is a request of its own: dropped, it says so.
  connection = await dropServerActions(page);
  await page.getByRole("button", { name: t.swipe.undo, exact: true }).click();
  await expect(page.getByRole("listitem").filter({ hasText: t.undoFailedToast })).toBeVisible();
  await connection.restore();

  // A cancelled attempt's error doesn't greet the next opening.
  await open(page, "/dashboard/budget", add);
  await add.click();
  await amount.fill("5");
  await pickChip(dialog, "Food");
  await submitDropped(page, dialog, submit);
  await closeDialog(page, dialog);
  await add.click();
  await expect(amount).toHaveValue("");
  await expect(errorLine(dialog)).toHaveCount(0);
});

test("a dropped personal transaction keeps everything entered, and a retry saves it once", async ({ page }) => {
  await seedCategories();
  await seedPersonalCategories();
  const p = en.personalBudget;
  const description = unique("Paperback");
  const shared = unique("Pizza night");
  const add = page.getByRole("main").getByRole("button", { name: t.addTransaction }).first();
  await open(page, "/dashboard/personal-budget", add);
  await add.click();
  const dialog = page.getByRole("dialog", { name: p.addTransactionDialogTitle });
  const amount = dialog.getByLabel(p.amountLabel, { exact: true });
  const repeats = dialog.getByRole("checkbox", { name: t.repeatsLabel });
  const submit = dialog.getByRole("button", { name: t.add, exact: true });

  await amount.fill("119");
  await pickChip(dialog, "Books");
  await dialog.getByLabel(t.descriptionLabel).fill(description);
  await repeats.check();
  let connection = await submitDropped(page, dialog, submit);
  await expect(amount).toHaveValue("119");
  await expect(dialog.getByRole("radio", { name: "Books", exact: true })).toBeChecked();
  await expect(dialog.getByLabel(t.descriptionLabel)).toHaveValue(description);
  await expect(repeats).toBeChecked();

  await connection.restore();
  await submit.click();
  await expect(dialog).toHaveCount(0);
  await waitForDialogHistory(page);
  const personal = await withDb(async (client) => {
    const { rows } = await client.query<{ categoryId: string; repeats: boolean }>(
      `SELECT "categoryId", "recurringTemplateId" IS NOT NULL AS repeats
       FROM "PersonalTransaction" WHERE "userId" = $1 AND description = $2`,
      [ownerId, description],
    );
    return rows;
  });
  expect(personal).toEqual([{ categoryId: `${ownerId}-books`, repeats: true }]);

  // The same sheet as a household expense.
  await add.click();
  const split = dialog.getByRole("checkbox", { name: p.logShared.splitToggle });
  await amount.fill("400");
  await split.check();
  await pickChip(dialog, "Housing");
  await dialog.getByLabel(t.descriptionLabel).fill(shared);
  connection = await submitDropped(page, dialog, submit);
  await expect(split).toBeChecked();
  await expect(dialog.getByRole("radio", { name: "Housing", exact: true })).toBeChecked();
  await connection.restore();
  await submit.click();
  await expect(dialog).toHaveCount(0);
  const household = await withDb(async (client) => {
    const { rows } = await client.query<{ categoryId: string }>(
      `SELECT "categoryId" FROM "Transaction" WHERE "householdId" = $1 AND description = $2`,
      [homeId, shared],
    );
    return rows;
  });
  expect(household).toEqual([{ categoryId: `${homeId}-housing` }]);
});

test("a save that fails after its sheet was closed toasts, and never lands on the next sheet", async ({ page }) => {
  await seedCategories();
  const add = page.getByRole("main").getByRole("button", { name: t.addTransaction }).first();
  const dialog = page.getByRole("dialog", { name: t.addTransactionDialogTitle });
  const amount = dialog.getByLabel(t.amountLabel, { exact: true });
  const submitAndClose = async () => {
    await open(page, "/dashboard/budget", add);
    await add.click();
    await amount.fill("60");
    await pickChip(dialog, "Food");
    const connection = await hangServerActions(page);
    await dialog.getByRole("button", { name: t.add, exact: true }).click();
    await connection.sent();
    await closeDialog(page, dialog);
    return connection;
  };

  // Failed with the sheet closed: a toast, and a clean sheet next time.
  let connection = await submitAndClose();
  connection.finish("abort");
  await expectFailedToast(page);
  await add.click();
  await expect(amount).toHaveValue("");
  await expect(errorLine(dialog)).toHaveCount(0);

  // Failed with the sheet open again: the new entry is left alone.
  connection = await submitAndClose();
  await add.click();
  await amount.fill("75");
  connection.finish("abort");
  await expectFailedToast(page);
  await expect(errorLine(dialog)).toHaveCount(0);
  await expect(amount).toHaveValue("75");
});

test("a save that arrives late leaves a sheet opened since as it is", async ({ page }) => {
  await seedCategories();
  const c = t.categories;
  const main = page.getByRole("main");
  const add = main.getByRole("button", { name: c.addCategory, exact: true });
  await open(page, "/dashboard/budget?tab=manage", add);
  const dialog = page.getByRole("dialog", { name: c.addDialogTitle });
  const field = dialog.getByLabel(c.nameLabel, { exact: true });
  const first = unique("Garden");
  const second = unique("Travel");

  await add.click();
  await field.fill(first);
  const connection = await hangServerActions(page);
  const submit = dialog.getByRole("button", { name: c.add, exact: true });
  await submit.click();
  await connection.sent();
  await closeDialog(page, dialog);
  await add.click();
  await field.fill(second);
  connection.finish("continue");
  // Enabled again once the first save has settled.
  await expect(submit).toBeEnabled();
  await expect(dialog).toBeVisible();
  await expect(field).toHaveValue(second);
  await submit.click();
  await expect(dialog).toHaveCount(0);
  for (const name of [first, second]) {
    await expect(main.getByRole("button", { name: format(c.editAriaLabel, { name }) })).toBeVisible();
  }
});

test("a dropped category save keeps the form, and a dropped delete keeps the category", async ({ page }) => {
  await seedCategories();
  const c = t.categories;
  const main = page.getByRole("main");
  const add = main.getByRole("button", { name: c.addCategory, exact: true });
  await open(page, "/dashboard/budget?tab=manage", add);

  await add.click();
  const adding = page.getByRole("dialog", { name: c.addDialogTitle });
  const name = unique("Garden");
  await adding.getByLabel(c.nameLabel, { exact: true }).fill(name);
  await adding.getByLabel(c.limitLabel).fill("750");
  await adding.getByRole("checkbox", { name: c.rolloverLabel }).check();
  let connection = await submitDropped(page, adding, adding.getByRole("button", { name: c.add, exact: true }));
  await expect(adding.getByLabel(c.nameLabel, { exact: true })).toHaveValue(name);
  await expect(adding.getByLabel(c.limitLabel)).toHaveValue("750");
  await expect(adding.getByRole("checkbox", { name: c.rolloverLabel })).toBeChecked();
  await connection.restore();
  await adding.getByRole("button", { name: c.add, exact: true }).click();
  await expect(adding).toHaveCount(0);
  await waitForDialogHistory(page);

  const chip = main.getByRole("button", { name: format(c.editAriaLabel, { name }) });
  await chip.click();
  const editing = page.getByRole("dialog", { name: c.editDialogTitle });
  const renamed = `${name} shed`;
  await editing.getByLabel(c.nameLabel, { exact: true }).fill(renamed);
  await editing.getByLabel(c.limitLabel).fill("800");
  connection = await submitDropped(page, editing, editing.getByRole("button", { name: c.save, exact: true }));
  await expect(editing.getByLabel(c.nameLabel, { exact: true })).toHaveValue(renamed);
  await expect(editing.getByLabel(c.limitLabel)).toHaveValue("800");

  await editing.getByRole("button", { name: format(c.deleteAriaLabel, { name }) }).click();
  const confirm = page.getByRole("dialog", { name: format(c.confirmDelete.title, { name }) });
  await waitForSheetSettled(confirm);
  await confirm.getByRole("button", { name: c.confirmDelete.confirm, exact: true }).click();
  await expectFailedToast(page);
  await connection.restore();
  await open(page, "/dashboard/budget?tab=manage", add);
  await expect(chip).toBeVisible();
});

test("a dropped bill save keeps what was typed, for a recurring item and a planned bill", async ({ page }) => {
  await seedCategories();
  const rent = unique("Rent");
  await seedRecurring(rent);
  const main = page.getByRole("main");
  await open(page, "/dashboard/budget?tab=manage", moreFor(page, rent));

  await rowMenu(page, rent, t.swipe.edit);
  const r = t.recurring;
  const recurring = page.getByRole("dialog", { name: r.editDialogTitle });
  const rentNow = `${rent} flat`;
  await recurring.getByLabel(r.nameLabel, { exact: true }).fill(rentNow);
  await recurring.getByLabel(r.amountLabel).fill("950");
  await recurring.getByLabel(r.dayOfMonthLabel).fill("25");
  await recurring.getByRole("checkbox", { name: r.split.toggleLabel }).check();
  const saveRecurring = recurring.getByRole("button", { name: r.save, exact: true });
  let connection = await submitDropped(page, recurring, saveRecurring);
  await expect(recurring.getByLabel(r.nameLabel, { exact: true })).toHaveValue(rentNow);
  await expect(recurring.getByLabel(r.amountLabel)).toHaveValue("950");
  await expect(recurring.getByLabel(r.dayOfMonthLabel)).toHaveValue("25");
  await expect(recurring.getByRole("checkbox", { name: r.split.toggleLabel })).toBeChecked();
  await expect(recurring.getByRole("combobox", { name: t.categoryLabel })).toHaveValue("Housing");
  await connection.restore();
  await saveRecurring.click();
  await expect(recurring).toHaveCount(0);
  await waitForDialogHistory(page);
  // The split was still ticked for the retry, so it was saved too.
  const rentRow = main.getByRole("listitem").filter({ hasText: rentNow });
  await expect(rentRow.getByText(r.split.splitBadge, { exact: true })).toBeVisible();

  const bill = t.planned;
  await addBillOrIncome(page, "One-off bill");
  const planned = page.getByRole("dialog", { name: bill.addDialogTitle });
  const service = unique("Car service");
  await planned.getByLabel(bill.nameLabel, { exact: true }).fill(service);
  await planned.getByRole("combobox", { name: bill.categoryLabel }).fill("Food");
  await pickComboboxOption(page.getByRole("option", { name: "Food", exact: true }));
  await planned.getByLabel(bill.amountLabel, { exact: true }).fill("3000");
  await planned.getByRole("checkbox", { name: bill.splitLabel }).check();
  const saveBill = planned.getByRole("button", { name: bill.save, exact: true });
  connection = await submitDropped(page, planned, saveBill);
  await expect(planned.getByLabel(bill.nameLabel, { exact: true })).toHaveValue(service);
  await expect(planned.getByRole("combobox", { name: bill.categoryLabel })).toHaveValue("Food");
  await expect(planned.getByLabel(bill.amountLabel, { exact: true })).toHaveValue("3000");
  await expect(planned.getByRole("checkbox", { name: bill.splitLabel })).toBeChecked();
  await connection.restore();
  await saveBill.click();
  await expect(planned).toHaveCount(0);
  await waitForDialogHistory(page);

  // Editing it is the same form.
  await rowMenu(page, service, t.swipe.edit);
  const editing = page.getByRole("dialog", { name: bill.editDialogTitle });
  await editing.getByLabel(bill.nameLabel, { exact: true }).fill(`${service} again`);
  await submitDropped(page, editing, editing.getByRole("button", { name: bill.save, exact: true }));
  await expect(editing.getByLabel(bill.nameLabel, { exact: true })).toHaveValue(`${service} again`);
});

test("a dropped Clear debt keeps the amount and date, and a retry records it", async ({ page, isMobile }) => {
  await seedCategories();
  const id = uniqueId("e2e-ux222-bill");
  const longName = "Bartholomea-Wilhelmina Fredriksdotter Lindqvist af Ekenstam";
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "Transaction" (id, "householdId", "categoryId", amount, type, description, date)
       VALUES ($1, $2, $3, 200, 'EXPENSE', 'Sofa', now())`,
      [id, homeId, `${homeId}-food`],
    );
    // Ada paid it all, so Bo owes Ada 100.
    await client.query(
      `INSERT INTO "TransactionSplit" (id, "transactionId", "householdMemberId", "amountOwed", "amountPaid")
       VALUES ($1, $3, $4, 100, 200), ($2, $3, $5, 100, 0)`,
      [`${id}-a`, `${id}-b`, id, `${homeId}-owner`, `${homeId}-partner`],
    );
    // Two repayments, so their remove buttons have a neighbour (M3), and a
    // long name to show in full (M9).
    await client.query(
      `INSERT INTO "MemberSettlement" (id, "householdId", "fromMemberId", "toMemberId", amount, date)
       VALUES ($1, $3, $5, $4, 10, now()), ($2, $3, $5, $4, 10, now())`,
      [`${id}-r1`, `${id}-r2`, homeId, `${homeId}-owner`, `${homeId}-partner`],
    );
    await client.query(`UPDATE "User" SET "displayName" = $2 WHERE id = $1`, [partnerId, longName]);
  });
  const b = t.balances;
  const clear = page.getByRole("main").getByRole("button", { name: format(b.clearAriaLabel, { from: longName, to: "Ada" }), exact: true });
  await open(page, "/dashboard/budget", clear);
  const names = page.getByRole("main").getByRole("listitem").getByText(longName, { exact: true }).filter({ visible: true });
  await expect(names).toHaveCount(3);
  for (const name of await names.all()) {
    expect(await name.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  }
  await expectNoHorizontalOverflow(page);
  if (isMobile) await expectTargetsApart(page.getByRole("main").locator('[data-slot="card"]').filter({ hasText: b.title }));
  await clear.click();
  const dialog = page.getByRole("dialog", { name: b.clearDialogTitle });
  const amount = dialog.getByLabel(b.amountLabel, { exact: true });
  const date = dialog.getByLabel(b.dateLabel, { exact: true });
  const submit = dialog.getByRole("button", { name: b.confirm, exact: true });
  await amount.fill("40");
  await date.fill("2026-01-15");
  const connection = await submitDropped(page, dialog, submit);
  await expect(amount).toHaveValue("40");
  await expect(date).toHaveValue("2026-01-15");
  await connection.restore();
  await submit.click();
  await expect(dialog).toHaveCount(0);
  const repayments = await withDb(async (client) => {
    const { rows } = await client.query<{ amount: number }>(
      `SELECT amount FROM "MemberSettlement" WHERE "householdId" = $1 AND amount <> 10`,
      [homeId],
    );
    return rows.map((row) => row.amount);
  });
  expect(repayments).toEqual([40]);
});

test("a dropped payment on a shared bill keeps the form, and a retry logs it once", async ({ page }) => {
  await seedCategories();
  await seedPersonalCategories();
  const rent = unique("Rent");
  await seedRecurring(rent, { split: true });
  const s = en.personalBudget.logShared;
  const log = page.getByRole("main").getByRole("button", { name: format(s.logPaymentAriaLabel, { name: rent }), exact: true });
  await open(page, "/dashboard/personal-budget", log);
  await log.click();
  const dialog = page.getByRole("dialog", { name: format(s.paymentDialogTitle, { name: rent }) });
  const category = dialog.getByRole("combobox", { name: s.categoryLabel });
  const note = `${rent} paid late`;
  // Every text field moves on until the last payment (M4).
  for (const field of [dialog.getByLabel(s.amountLabelFull), dialog.getByLabel(s.descriptionLabel)]) {
    await expect(field).toHaveAttribute("enterkeyhint", "next");
  }
  await expect(dialog.locator('input[name="splitPaid"]').last()).toHaveAttribute("enterkeyhint", "done");
  await dialog.getByLabel(s.descriptionLabel).fill(note);
  await category.fill("Food");
  await pickComboboxOption(page.getByRole("option", { name: "Food", exact: true }));
  const submit = dialog.getByRole("button", { name: s.add, exact: true });
  const connection = await submitDropped(page, dialog, submit);
  await expect(dialog.getByLabel(s.descriptionLabel)).toHaveValue(note);
  await expect(category).toHaveValue("Food");
  await expect(dialog.getByLabel(s.amountLabelFull)).toHaveValue("900");
  await connection.restore();
  await submit.click();
  await expect(dialog).toHaveCount(0);
  const logged = await withDb(async (client) => {
    const { rows } = await client.query<{ categoryId: string }>(
      `SELECT "categoryId" FROM "Transaction" WHERE "householdId" = $1 AND description = $2`,
      [homeId, note],
    );
    return rows;
  });
  expect(logged).toEqual([{ categoryId: `${homeId}-food` }]);
});

test("a dropped action on a recurring item toasts and leaves its row as it was", async ({ page }) => {
  // Seven actions, each with a page load of its own (which also clears the
  // last one's toast).
  test.slow();
  await seedCategories();
  const r = t.recurring;
  const rent = unique("Rent");
  const id = await seedRecurring(rent);
  const row = page.getByRole("main").getByRole("listitem").filter({ hasText: rent });
  const setup = "/dashboard/budget?tab=manage";

  async function dropsBack(url: string, act: () => Promise<void>, expectUnchanged: () => Promise<void>) {
    await open(page, url, moreFor(page, rent));
    await expectUnchanged();
    const connection = await dropServerActions(page);
    await act();
    await expectFailedToast(page);
    expect(connection.dropped()).toBe(1);
    await expect(moreFor(page, rent)).toBeEnabled();
    await expectUnchanged();
    await connection.restore();
  }
  const stillDue = () => expect(row.getByText(r.sectionDue, { exact: true })).toBeVisible();

  for (const item of [r.logAsIs, r.markAccountedFor]) {
    await dropsBack(
      "/dashboard/budget",
      () => rowMenu(page, rent, item),
      () => expect(moreFor(page, rent)).toBeVisible(),
    );
  }
  for (const item of [r.markAccountedFor, r.pause]) await dropsBack(setup, () => rowMenu(page, rent, item), stillDue);
  await dropsBack(
    setup,
    async () => {
      await rowMenu(page, rent, t.swipe.delete);
      const confirm = page.getByRole("dialog", { name: format(r.confirmDelete.title, { name: rent }) });
      await confirm.getByRole("button", { name: r.confirmDelete.confirm, exact: true }).click();
      await expect(confirm).toHaveCount(0);
    },
    stillDue,
  );

  await rowMenu(page, rent, r.markAccountedFor);
  const undo = row.getByRole("button", { name: format(r.undoAriaLabel, { name: rent }), exact: true });
  await expect(undo).toBeVisible();
  await dropsBack(
    setup,
    () => undo.click(),
    () => expect(undo).toBeVisible(),
  );

  await withDb((client) => client.query(`UPDATE "RecurringTemplate" SET active = false WHERE id = $1`, [id]));
  const resume = row.getByRole("button", { name: format(r.resumeAriaLabel, { name: rent }), exact: true });
  await dropsBack(
    setup,
    () => resume.click(),
    () => expect(resume).toBeVisible(),
  );
});

test("a dropped starter set keeps its ticks, and a dropped currency change goes back", async ({ page }) => {
  const s = t.starterCategories;
  const main = page.getByRole("main");
  const chip = (name: string) => main.getByRole("button", { name, exact: true });
  await open(page, "/dashboard/budget", chip("Salary"));

  const currency = main.getByRole("combobox", { name: t.onboarding.currencyLabel });
  const saved = (await currency.textContent())!;
  let connection = await dropServerActions(page);
  await currency.click();
  await page.getByRole("option", { name: /\(EUR\)/ }).click();
  await expectFailedToast(page);
  await expect(currency).toHaveText(saved);

  // A fresh page, so the next failed toast is its own.
  await connection.restore();
  await open(page, "/dashboard/budget", chip("Salary"));
  await chip("Salary").click();
  const count = s.items.length - 1;
  const add = main.getByRole("button", { name: format(plural(count, s.addSelected), { count }) });
  connection = await dropServerActions(page);
  await add.click();
  await expectFailedToast(page);
  await expect(add).toBeEnabled();
  await expect(chip("Salary")).toHaveAttribute("aria-pressed", "false");
  await expect(chip("Groceries")).toHaveAttribute("aria-pressed", "true");

  await connection.restore();
  await add.click();
  await expect(page.getByText(format(plural(count, s.addedToast), { count }))).toBeVisible();
});

test("a dropped switch from the read-only banner toasts and stays, and a retry switches", async ({ page }) => {
  await seedCategories();
  await seedCategories(cabinId);
  const b = t.readOnlyHousehold;
  const main = page.getByRole("main");
  const button = main.getByRole("button", { name: format(b.switchButton, { household: cabinName }) });
  await open(page, `/dashboard/budget?household=${cabinId}`, button);
  const connection = await dropServerActions(page);
  await button.click();
  await expectFailedToast(page);
  await expect(button).toBeEnabled();

  await connection.restore();
  await button.click();
  await expect(button).toHaveCount(0);
  await expect(main.getByRole("button", { name: t.addTransaction }).first()).toBeVisible();
  await expectNoCrash(page);
});
