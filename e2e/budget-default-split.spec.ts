import { expect, test, type Page } from "@playwright/test";
import bcrypt from "bcryptjs";
import { uniqueId, withDb } from "./db";
import { dismissCookieNotice, expectHydrated, expectNoHorizontalOverflow, expectRouterPatched } from "./ui";

// GAP-93: the owner saves a 60/40 default split in the Household page's
// Default split card, and every new split starts from it: the household
// budget's Add transaction with "Split this expense", and Personal Budget's
// Add transaction with "Split with household". "Split evenly" stays one tap
// away, and the card's "Split evenly instead" can be undone from its toast.
// A fresh two-member household and accounts keep it away from the
// seeded worker household, whose other specs expect even splits.
test.use({ storageState: { cookies: [], origins: [] } });

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

const PASSWORD = "e2e-password-123";
const OWNER = "Owner Ada";
const PARTNER = "Partner Bo";

async function logIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test("a saved 60/40 default split seeds new splits on both budgets", async ({ page }) => {
  const ownerId = uniqueId("e2e-gap93-owner");
  const partnerId = uniqueId("e2e-gap93-partner");
  const householdId = uniqueId("e2e-gap93-household");
  const ownerEmail = `${ownerId}@squirrel.test`;
  await withDb(async (client) => {
    const hash = await bcrypt.hash(PASSWORD, 10);
    await client.query(
      `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale)
       VALUES ($1, $2, $3, $6, now(), 'en'), ($4, $5, $3, $7, now(), 'en')`,
      [ownerId, ownerEmail, hash, partnerId, `${partnerId}@squirrel.test`, OWNER, PARTNER],
    );
    await client.query(`INSERT INTO "Household" (id, name) VALUES ($1, 'Villa Delning')`, [householdId]);
    await client.query(
      `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role)
       VALUES ($1, $3, $4, 'OWNER'), ($2, $3, $5, 'CONTRIBUTOR')`,
      [uniqueId("e2e-gap93-om"), uniqueId("e2e-gap93-pm"), householdId, ownerId, partnerId],
    );
    await client.query(
      `INSERT INTO "BudgetCategory" (id, "householdId", name, type) VALUES ($1, $2, 'Groceries', 'EXPENSE')`,
      [uniqueId("e2e-gap93-cat"), householdId],
    );
    // A personal category, so Personal Budget's sheet starts as a personal
    // expense and the "Split with household" switch can be turned on.
    await client.query(
      `INSERT INTO "PersonalBudgetCategory" (id, "userId", name, type) VALUES ($1, $2, 'Coffee', 'EXPENSE')`,
      [uniqueId("e2e-gap93-pcat"), ownerId],
    );
  });

  try {
    await logIn(page, ownerEmail);

    // The owner sets 60/40 in the Default split card.
    await page.goto("/dashboard/household?tab=settings");
    const main = page.getByRole("main");
    const ownerShare = main.getByRole("textbox", { name: `${OWNER}'s share in percent` });
    const partnerShare = main.getByRole("textbox", { name: `${PARTNER}'s share in percent` });
    await expectHydrated(ownerShare);
    await expect(main.getByText("No default saved, so new expenses are split evenly.")).toBeVisible();
    await ownerShare.fill("70");
    await partnerShare.fill("40");
    // The card says what's off before it lets the owner save.
    await expect(main.getByText("10% too much. The shares must add up to 100%.")).toBeVisible();
    const save = main.getByRole("button", { name: "Save default split" });
    await expect(save).toBeDisabled();
    await ownerShare.fill("60");
    await expect(save).toBeEnabled();
    await save.click();
    await expect(page.getByText("Default split saved")).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // (a) The household budget: ticking "Split this expense" on 500 starts 60/40.
    await page.goto("/dashboard/budget");
    const addHousehold = page.getByRole("button", { name: "Add transaction" }).first();
    await expectHydrated(addHousehold);
    await expectRouterPatched(page);
    await addHousehold.click();
    const dialog = page.getByRole("dialog", { name: "Add transaction" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Amount", { exact: true }).fill("500");
    await dialog.getByRole("checkbox", { name: "Split this expense" }).check();
    await expect(dialog.getByLabel(`Amount for ${OWNER}`)).toHaveValue("300.00");
    await expect(dialog.getByLabel(`Amount for ${PARTNER}`)).toHaveValue("200.00");
    // "Split evenly" is still one tap away, and the default one tap back.
    await dialog.getByRole("button", { name: "Split evenly" }).click();
    await expect(dialog.getByLabel(`Amount for ${OWNER}`)).toHaveValue("250.00");
    await dialog.getByRole("button", { name: "Use default split" }).click();
    await expect(dialog.getByLabel(`Amount for ${OWNER}`)).toHaveValue("300.00");
    await expect(dialog.getByLabel(`Amount for ${PARTNER}`)).toHaveValue("200.00");
    await expectNoHorizontalOverflow(page);

    // (b) Personal Budget: "Split with household" on 500, then Change.
    await page.goto("/dashboard/personal-budget");
    const addPersonal = page.getByRole("main").getByRole("button", { name: "Add transaction" });
    await expectHydrated(addPersonal);
    await expectRouterPatched(page);
    await addPersonal.click();
    const sheet = page.getByRole("dialog", { name: "Add transaction" });
    await expect(sheet).toBeVisible();
    await sheet.getByLabel("Amount", { exact: true }).fill("500");
    await sheet.getByLabel("Split with household").check();
    await expect(sheet.getByText(new RegExp(`${PARTNER}'s share 200[\\s  ,.]?00`))).toBeVisible();
    await sheet.getByRole("button", { name: "Change" }).click();
    await expect(sheet.getByLabel(`Amount for ${OWNER}`)).toHaveValue("300.00");
    await expect(sheet.getByLabel(`Amount for ${PARTNER}`)).toHaveValue("200.00");
    await expectNoHorizontalOverflow(page);

    // (c) It saved: after a reload the card still shows 60 and 40.
    await page.goto("/dashboard/household?tab=settings");
    await page.reload();
    await expect(main.getByRole("textbox", { name: `${OWNER}'s share in percent` })).toHaveValue("60");
    await expect(main.getByRole("textbox", { name: `${PARTNER}'s share in percent` })).toHaveValue("40");
    const clear = main.getByRole("button", { name: "Split evenly instead" });
    await expectHydrated(clear);

    // (d) "Split evenly instead" wipes every share in one tap, so its toast
    // offers Undo, which puts the saved 60/40 back (and it stays after a
    // reload).
    await clear.click();
    await expect(page.getByText("New expenses will be split evenly")).toBeVisible();
    await expect(main.getByRole("textbox", { name: `${OWNER}'s share in percent` })).toHaveValue("50");
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    // The fields go back only once the restore has saved.
    await expect(main.getByRole("textbox", { name: `${OWNER}'s share in percent` })).toHaveValue("60");
    await expect(main.getByRole("textbox", { name: `${PARTNER}'s share in percent` })).toHaveValue("40");
    await page.reload();
    await expect(main.getByRole("textbox", { name: `${OWNER}'s share in percent` })).toHaveValue("60");
    await expect(main.getByRole("textbox", { name: `${PARTNER}'s share in percent` })).toHaveValue("40");

    // (e) Without Undo the clear sticks: after a reload the card is back to
    // the even split.
    await expectHydrated(clear);
    await clear.click();
    await expect(page.getByText("New expenses will be split evenly")).toBeVisible();
    await expect(main.getByText("No default saved, so new expenses are split evenly.")).toBeVisible();
    await page.reload();
    await expect(main.getByText("No default saved, so new expenses are split evenly.")).toBeVisible();
    await expect(main.getByRole("textbox", { name: `${OWNER}'s share in percent` })).toHaveValue("50");
    await expect(clear).toHaveCount(0);
  } finally {
    await withDb(async (client) => {
      await client.query(`DELETE FROM "Household" WHERE id = $1`, [householdId]);
      await client.query(`DELETE FROM "User" WHERE id = ANY($1)`, [[ownerId, partnerId]]);
    });
  }
});
