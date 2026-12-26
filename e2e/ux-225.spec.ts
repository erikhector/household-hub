import { expect, test, type Locator, type Page } from "@playwright/test";
import bcrypt from "bcryptjs";
import { SHOPPING_TICK_QUEUE_STORAGE_KEY } from "@/lib/cookie-inventory";
import { en } from "@/lib/i18n/dictionaries/en";
import { format } from "@/lib/i18n/format";
import { mondayOf, unique, uniqueId, withDb } from "./db";
import { E2E_PASSWORD } from "./seed-data";
import { dismissCookieNotice, dropServerActions, expectHydrated, expectRouterPatched, waitForDialogHistory } from "./ui";

// UX-225: a save that never reaches the server (a dropped connection) on the
// Profile, Home, the notifications and the menus used to throw to an error
// boundary: the page went, and from the More menu or the email banner the
// bottom bar with it. Now a form keeps what was typed under an error line, and
// a tap toasts and goes back to what was saved.
//
// Each test has its own user and (empty) household, so changing the name or
// logging out never touches the user another spec is signed in as. Every
// delete-account request here is aborted.
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: "block" });

const failed = en.errors.requestFailed;
const profile = en.profile;

let userId = "";
let homeId = "";

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  userId = uniqueId("e2e-ux225-user");
  homeId = uniqueId("e2e-ux225-home");
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale)
       VALUES ($1, $2, $3, 'Ada', now(), 'en')`,
      [userId, `${userId}@squirrel.test`, await bcrypt.hash(E2E_PASSWORD, 10)],
    );
    await client.query(`INSERT INTO "Household" (id, name) VALUES ($1, $2)`, [homeId, unique("Home")]);
    await client.query(
      `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'OWNER')`,
      [`${homeId}-owner`, homeId, userId],
    );
  });
});

test.afterEach(async () => {
  await withDb(async (client) => {
    await client.query(`DELETE FROM "Household" WHERE id = $1`, [homeId]);
    await client.query(`DELETE FROM "User" WHERE id = $1`, [userId]);
  });
});

async function logIn(page: Page) {
  await page.goto("/login");
  const submit = page.getByRole("button", { name: en.auth.login.submit });
  await expectHydrated(submit);
  await page.getByLabel(en.auth.login.email).fill(`${userId}@squirrel.test`);
  await page.getByLabel(en.auth.login.password, { exact: true }).fill(E2E_PASSWORD);
  await submit.click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

/** A fresh load, which also clears the last failed toast. */
async function openFresh(page: Page, path: string, ready: Locator) {
  await page.goto(path);
  await expectHydrated(ready);
  await expectRouterPatched(page);
}

/** Neither error boundary, and the bottom bar or sidebar is still there. */
async function expectShellStays(page: Page) {
  await expect(page.getByText(/hit a problem|something went wrong|you're offline/i)).toHaveCount(0);
  await expect(
    page.getByRole("navigation").getByRole("link", { name: en.nav.inventory, exact: true }),
  ).toBeVisible();
}

async function expectFailedToast(page: Page) {
  await expect(page.getByRole("listitem").filter({ hasText: failed }).first()).toBeVisible();
  await expectShellStays(page);
}

const errorLine = (scope: Page | Locator) => scope.getByRole("alert").filter({ hasText: failed });

const formWith = (page: Page, field: Locator) => page.getByRole("main").locator("form").filter({ has: field });

async function openProfile(page: Page) {
  await openFresh(page, "/dashboard/profile", page.getByLabel(profile.displayNameForm.label));
}

test("dropped profile saves keep what was typed, and a retry saves the name", async ({ page }) => {
  await logIn(page);
  await openProfile(page);
  const connection = await dropServerActions(page);

  const name = page.getByLabel(profile.displayNameForm.label);
  const nameForm = formWith(page, name);
  const saveName = nameForm.getByRole("button", { name: profile.displayNameForm.save });
  const newName = unique("Ada");
  await name.fill(newName);
  await saveName.click();
  await expect(errorLine(nameForm)).toBeVisible();
  await expect(name).toHaveValue(newName);

  const email = page.getByLabel(profile.emailForm.newEmailLabel);
  const emailForm = formWith(page, email);
  await email.fill("typed@squirrel.test");
  await emailForm.getByLabel(profile.emailForm.currentPasswordLabel).fill(E2E_PASSWORD);
  await emailForm.getByRole("button", { name: profile.emailForm.save }).click();
  await expect(errorLine(emailForm)).toBeVisible();
  await expect(email).toHaveValue("typed@squirrel.test");

  const newPassword = page.getByLabel(profile.passwordForm.newPasswordLabel, { exact: true });
  const passwordForm = formWith(page, newPassword);
  await passwordForm.getByLabel(profile.passwordForm.currentPasswordLabel).fill(E2E_PASSWORD);
  await newPassword.fill("another-password-1");
  await passwordForm.getByLabel(profile.passwordForm.confirmPasswordLabel).fill("another-password-1");
  await passwordForm.getByRole("button", { name: profile.passwordForm.save }).click();
  await expect(errorLine(passwordForm)).toBeVisible();
  await expect(newPassword).toBeVisible();

  const swish = page.getByLabel(profile.swishForm.label);
  const swishForm = formWith(page, swish);
  await swish.fill("0701234567");
  await swishForm.getByRole("button", { name: profile.swishForm.save }).click();
  await expect(errorLine(swishForm)).toBeVisible();
  await expect(swish).toHaveValue("0701234567");

  await page.getByText(profile.agentTokens.title, { exact: true }).click();
  const token = page.getByLabel(profile.agentTokens.nameLabel);
  const tokenForm = formWith(page, token);
  await token.fill("Claude at home");
  await tokenForm.getByRole("button", { name: profile.agentTokens.create }).click();
  await expect(errorLine(tokenForm)).toBeVisible();
  await expect(token).toHaveValue("Claude at home");

  expect(connection.dropped()).toBe(5);
  // One failure never cost another form its text.
  await expect(name).toHaveValue(newName);
  await expect(email).toHaveValue("typed@squirrel.test");
  await expectShellStays(page);

  await connection.restore();
  // Solid, as there is still something to save (UX-24).
  await expect(saveName).toHaveClass(/(^| )bg-primary /);
  await saveName.click();
  await expect(errorLine(nameForm)).toHaveCount(0);
  await expect(page.getByText(profile.displayNameForm.saved, { exact: true }).first()).toBeVisible();

  // The saved number is shown formatted, not as it was typed.
  await swishForm.getByRole("button", { name: profile.swishForm.save }).click();
  await expect(swish).toHaveValue("070-123 45 67");
  await expect(errorLine(swishForm)).toHaveCount(0);

  // A made token empties the field for the next one, and stays on screen
  // when that one is dropped: it can't be shown again.
  await tokenForm.getByRole("button", { name: profile.agentTokens.create }).click();
  const made = page.getByLabel(profile.agentTokens.tokenLabel, { exact: true });
  await expect(made).toBeVisible();
  await expect(token).toHaveValue("");
  const secret = await made.inputValue();
  await dropServerActions(page);
  await token.fill("Claude at work");
  await tokenForm.getByRole("button", { name: profile.agentTokens.create }).click();
  await expect(errorLine(tokenForm)).toBeVisible();
  await expect(made).toHaveValue(secret);

  await openProfile(page);
  await expect(name).toHaveValue(newName);
});

test("a dropped account delete keeps the dialog open and deletes nothing", async ({ page }) => {
  await logIn(page);
  await openFresh(page, "/dashboard/profile?open=danger", page.getByLabel(profile.displayNameForm.label));
  const connection = await dropServerActions(page);
  const open = page.getByRole("button", { name: profile.deleteAccount.trigger });
  await open.click();
  const dialog = page.getByRole("dialog", { name: profile.deleteAccount.title });
  const password = dialog.getByLabel(profile.deleteAccount.confirmLabel);
  await password.fill(E2E_PASSWORD);
  await dialog.getByRole("button", { name: profile.deleteAccount.confirmButton }).click();
  await expect(errorLine(dialog)).toBeVisible();
  await expect(password).toHaveValue(E2E_PASSWORD);
  expect(connection.dropped()).toBe(1);

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await waitForDialogHistory(page);
  await expectShellStays(page);
  // Opened again, it starts clean.
  await open.click();
  await expect(password).toHaveValue("");
  await expect(errorLine(dialog)).toHaveCount(0);

  const { rowCount } = await withDb((client) => client.query(`SELECT 1 FROM "User" WHERE id = $1`, [userId]));
  expect(rowCount).toBe(1);
});

test("a dropped preference toasts and goes back to what was saved", async ({ page }) => {
  // Five settings, each with a page load of its own.
  test.slow();
  await logIn(page);
  await openProfile(page);
  const connection = await dropServerActions(page);
  const main = page.getByRole("main");

  for (const label of [
    profile.weeklyDigest.label,
    profile.tonightsDinner.label,
    profile.taskDue.label,
    profile.eventReminders.label,
  ]) {
    const box = main.getByRole("checkbox", { name: label });
    const before = connection.dropped();
    const saved = await box.isChecked();
    await box.click();
    await expectFailedToast(page);
    expect(connection.dropped()).toBe(before + 1);
    await expect(box).toBeChecked({ checked: saved });
    await expect(box).toBeEnabled();
    await openProfile(page);
  }

  const languages = main.getByRole("group", { name: en.language.heading });
  await languages.getByText(en.language.swedish, { exact: true }).click();
  await expectFailedToast(page);
  await expect(languages.getByRole("radio", { name: en.language.english })).toBeChecked();
  await expect(languages.getByRole("radio", { name: en.language.english })).toBeEnabled();
});

/** The menu (More on a phone) or sidebar control named `name`. */
async function shellControl(page: Page, isMobile: boolean, name: RegExp) {
  if (!isMobile) {
    const button = page.getByRole("complementary").getByRole("button", { name });
    await expectHydrated(button);
    return button;
  }
  const more = page.getByRole("navigation").getByRole("button", { name: new RegExp(`${en.nav.more}$`) });
  await expectHydrated(more);
  await more.click();
  return page.getByRole("menuitem", { name });
}

test("a dropped language change or logout keeps the page, and a retry logs out", async ({ page, isMobile }) => {
  await logIn(page);
  const heading = page.getByRole("main").getByRole("heading", { level: 1 });
  await openFresh(page, "/dashboard/inventory", heading);
  const connection = await dropServerActions(page);

  await (await shellControl(page, isMobile, new RegExp(`^(Language: English|${en.language.toggleLabel})$`))).click();
  await expectFailedToast(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  // A tick still waiting to sync outlives a logout that didn't happen.
  await openFresh(page, "/dashboard/inventory", heading);
  const queue = JSON.stringify([{ itemId: `${homeId}-item`, purchased: true }]);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [SHOPPING_TICK_QUEUE_STORAGE_KEY, queue]);
  const queued = () => page.evaluate((key) => localStorage.getItem(key), SHOPPING_TICK_QUEUE_STORAGE_KEY);
  await (await shellControl(page, isMobile, new RegExp(`^${en.nav.logOut}$`))).click();
  await expectFailedToast(page);
  await expect(page).toHaveURL(/\/dashboard\/inventory$/);
  expect(await queued()).toBe(queue);

  // The Profile's own button is the same hook.
  await openProfile(page);
  const logOut = page.getByRole("main").getByRole("button", { name: en.nav.logOut });
  await logOut.click();
  await expectFailedToast(page);
  await expect(logOut).toBeEnabled();
  expect(connection.dropped()).toBe(3);

  await connection.restore();
  await logOut.click();
  await expect(page).toHaveURL(/\/login$/);
  await expect.poll(queued).toBeNull();
});

test("a dropped language change on a signed-out page toasts and stays", async ({ page }) => {
  await page.goto("/login");
  const toggle = page.getByRole("button", { name: new RegExp(en.language.toggleLabel) });
  await expectHydrated(toggle);
  await dropServerActions(page);
  await toggle.click();
  await expect(page.getByRole("listitem").filter({ hasText: failed })).toBeVisible();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveText("Language: English");
  await expect(page.getByLabel(en.auth.login.email)).toBeVisible();
});

test("a dropped dismissal keeps the notifications, in the bell and on their page", async ({ page, isMobile }) => {
  const t = en.notifications;
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt") VALUES ($1, $2, 'Oats', 'Pantry', 0, 'pcs', now())`,
      [`${homeId}-item`, homeId],
    );
    await client.query(
      `INSERT INTO "Notification" (id, "householdId", kind, "inventoryItemId")
       VALUES ($1, $3, 'OUT_OF_STOCK', $4), ($2, $3, 'EXPIRING_SOON', $4)`,
      [`${homeId}-out`, `${homeId}-soon`, homeId, `${homeId}-item`],
    );
  });
  await logIn(page);
  const heading = page.getByRole("main").getByRole("heading", { level: 1 });
  const connection = await dropServerActions(page);
  const dismiss = page.getByRole("menuitem", { name: t.dismiss, exact: true });

  for (const [index, name] of [t.dismiss, t.dismissAll].entries()) {
    await openFresh(page, "/dashboard/inventory", heading);
    const bell = await shellControl(page, isMobile, new RegExp(t.title));
    await bell.click();
    const item = page.getByRole("menuitem", { name, exact: true }).first();
    await item.click();
    // By text: the open menu hides the page, toasts included, from roles.
    await expect(page.getByText(failed)).toBeVisible();
    expect(connection.dropped()).toBe(index + 1);
    // The panel is still open, both alerts in it, ready for another try.
    await expect(dismiss).toHaveCount(2);
    await expect(item).toBeEnabled();
    while ((await page.getByRole("menu").count()) > 0) {
      const open = await page.getByRole("menu").count();
      await page.keyboard.press("Escape");
      await expect.poll(() => page.getByRole("menu").count()).toBeLessThan(open);
    }
    await expectShellStays(page);
  }

  const markAll = page.getByRole("main").getByRole("button", { name: t.history.markAllRead });
  await openFresh(page, "/dashboard/notifications", markAll);
  await markAll.click();
  await expectFailedToast(page);
  await expect(markAll).toBeEnabled();
  await expect(page.getByRole("main").getByText(t.history.unread, { exact: true })).toHaveCount(2);
});

test("a dropped tap on Home's setup and sample cards keeps them", async ({ page }) => {
  await logIn(page);
  const connection = await dropServerActions(page);
  const main = page.getByRole("main");
  const setup = en.dashboard.gettingStarted;
  for (const [index, name] of [setup.skip, setup.dismiss, en.dashboard.sampleData.tryButton].entries()) {
    const button = main.getByRole("button", { name, exact: true });
    await openFresh(page, "/dashboard", button);
    await button.click();
    await expectFailedToast(page);
    expect(connection.dropped()).toBe(index + 1);
    await expect(button).toBeEnabled();
  }

  // The same form still does its job once the connection is back.
  await connection.restore();
  await main.getByRole("button", { name: setup.dismiss, exact: true }).click();
  await expect(main.getByRole("heading", { name: setup.title })).toHaveCount(0);
});

test("a dropped add of tonight's missing ingredients toasts and keeps the button", async ({ page }) => {
  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  await withDb(async (client) => {
    await client.query(`INSERT INTO "Recipe" (id, "householdId", name, servings) VALUES ($1, $2, 'Tacos', 4)`, [
      `${homeId}-recipe`,
      homeId,
    ]);
    await client.query(
      `INSERT INTO "RecipeIngredient" (id, "recipeId", name, quantity, unit) VALUES ($1, $2, 'Lime', 1, 'pcs')`,
      [`${homeId}-lime`, `${homeId}-recipe`],
    );
    await client.query(`INSERT INTO "MealPlan" (id, "householdId", "weekStartDate") VALUES ($1, $2, $3)`, [
      `${homeId}-plan`,
      homeId,
      mondayOf(today),
    ]);
    await client.query(
      `INSERT INTO "MealPlanEntry" (id, "mealPlanId", date, "mealType", "recipeId", portions)
       VALUES ($1, $2, $3, 'DINNER', $4, 4)`,
      [`${homeId}-meal`, `${homeId}-plan`, today, `${homeId}-recipe`],
    );
  });
  await logIn(page);
  const add = page.getByRole("main").getByRole("button", { name: format(en.dashboard.today.addMissingAriaLabel.one, { count: 1 }) });
  await openFresh(page, "/dashboard", add);
  const connection = await dropServerActions(page);
  await add.click();
  await expectFailedToast(page);
  expect(connection.dropped()).toBe(1);
  await expect(add).toBeEnabled();
});

test("a dropped verification email says so, in the banner and on the Profile", async ({ page }) => {
  await logIn(page);
  // After the login, which asks for a verified address.
  await withDb((client) => client.query(`UPDATE "User" SET "emailVerifiedAt" = NULL WHERE id = $1`, [userId]));
  const connection = await dropServerActions(page);
  const main = page.getByRole("main");

  const inBanner = page.getByRole("button", { name: en.emailVerification.resend }).first();
  await openFresh(page, "/dashboard/inventory", inBanner);
  await inBanner.click();
  await expect(errorLine(page)).toBeVisible();
  await expect(inBanner).toBeEnabled();
  await expectShellStays(page);

  await openProfile(page);
  const onProfile = main.getByRole("button", { name: profile.emailForm.resendVerification });
  await onProfile.click();
  await expect(errorLine(main)).toBeVisible();
  await expect(main.getByText(profile.emailForm.notVerified)).toBeVisible();
  await expect(onProfile).toBeEnabled();
  expect(connection.dropped()).toBe(2);
  await expectShellStays(page);
});
