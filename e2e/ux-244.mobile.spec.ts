import { expect, test } from "@playwright/test";
import bcrypt from "bcryptjs";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { uniqueId, withDb } from "./db";
import { E2E_PASSWORD } from "./seed-data";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectOnePrimaryAction,
  expectTargetsApart,
  expectTouchTargets,
  gotoRevealed,
  LOCALES,
  setLocaleCookie,
} from "./ui";

// UX-244 (DESIGN.md M1, M9, Hierarchy): in "Who owes whom" the amount, "Pay
// with Swish" and "Clear debt" sat on one line that couldn't wrap, so a 320 px
// phone, or 200% text, pushed "Clear debt" past the card's edge. Each test
// has its own household: the seeded one collects other specs' split bills,
// which would change who owes whom.
test.use({ storageState: { cookies: [], origins: [] } });

const HEIGHT = 839;

for (const locale of LOCALES) {
  const t = locale === "sv" ? sv : en;
  const dict = t.budget.balances;

  test.describe(`who owes whom on a small phone (${locale})`, () => {
    let prefix = "";
    const email = () => `${prefix}@squirrel.test`;

    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      await setLocaleCookie(context, baseURL!, locale);
      prefix = uniqueId("e2e-ux244");
      const hash = await bcrypt.hash(E2E_PASSWORD, 10);
      await withDb(async (client) => {
        await client.query(
          `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale, "swishNumber")
           VALUES ($1, $2, $5, 'Ada', now(), $6, NULL), ($3, $4, $5, 'Bo', now(), $6, '46701234567')`,
          [`${prefix}-ada`, email(), `${prefix}-bo`, `bo-${email()}`, hash, locale],
        );
        await client.query(`INSERT INTO "Household" (id, name, "currencyCode") VALUES ($1, 'Villa Vinga', 'SEK')`, [
          prefix,
        ]);
        await client.query(
          `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role)
           VALUES ($1, $3, $4, 'OWNER'), ($2, $3, $5, 'CONTRIBUTOR')`,
          [`${prefix}-ma`, `${prefix}-mb`, prefix, `${prefix}-ada`, `${prefix}-bo`],
        );
        await client.query(
          `INSERT INTO "BudgetCategory" (id, "householdId", name, type) VALUES ($1, $2, 'Travel', 'EXPENSE')`,
          [`${prefix}-cat`, prefix],
        );
        // Bo paid all of an 8 599 kr bill split evenly, so Ada owes 4 299,50.
        await client.query(
          `INSERT INTO "Transaction" (id, "householdId", "categoryId", amount, type, description, date)
           VALUES ($1, $2, $3, 8599, 'EXPENSE', 'Cabin', date_trunc('month', now()))`,
          [`${prefix}-tx`, prefix, `${prefix}-cat`],
        );
        await client.query(
          `INSERT INTO "TransactionSplit" (id, "transactionId", "householdMemberId", "amountOwed", "amountPaid")
           VALUES ($1, $3, $4, 4299.5, 0), ($2, $3, $5, 4299.5, 8599)`,
          [`${prefix}-sa`, `${prefix}-sb`, `${prefix}-tx`, `${prefix}-ma`, `${prefix}-mb`],
        );
      });
    });

    test.afterEach(async () => {
      await withDb(async (client) => {
        await client.query(`DELETE FROM "Household" WHERE id = $1`, [prefix]);
        await client.query(`DELETE FROM "User" WHERE id = ANY($1)`, [[`${prefix}-ada`, `${prefix}-bo`]]);
      });
    });

    test("both debt buttons stay inside their row", async ({ page }) => {
      await page.goto("/login");
      const submit = page.getByRole("button", { name: t.auth.login.submit, exact: true });
      await expectHydrated(submit);
      await page.getByLabel(t.auth.login.email).fill(email());
      await page.getByLabel(t.auth.login.password, { exact: true }).fill(E2E_PASSWORD);
      await submit.click();
      await expect(page).toHaveURL(/\/dashboard$/);

      for (const { width, largeText } of [
        { width: 320, largeText: false },
        { width: 412, largeText: false },
        { width: 412, largeText: true },
      ]) {
        await test.step(`${width} px${largeText ? " at 200% text" : ""}`, async () => {
          await page.setViewportSize({ width, height: HEIGHT });
          await gotoRevealed(page, "/dashboard/budget");
          if (largeText) {
            await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
            await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
          }

          const clear = page.getByRole("button", { name: dict.clearButton, exact: true });
          const row = page.getByRole("main").getByRole("listitem").filter({ has: clear });
          const swish = row.getByRole("link", { name: /Swish/ });
          await expect(row).toHaveCount(1);
          await expect(row).toContainText(/4.299[.,]50/);
          await expect(swish).toBeVisible();

          const rowBox = (await row.boundingBox())!;
          for (const button of [swish, clear]) {
            const box = (await button.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(rowBox.x);
            expect(box.x + box.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
            expect(box.y + box.height).toBeLessThanOrEqual(rowBox.y + rowBox.height);
          }
          // The card clips what sticks out, and focusing it scrolled the card.
          const overflow = await row.evaluate((el) => {
            const card = el.closest("[data-slot=card]")!;
            return card.scrollWidth - card.clientWidth;
          });
          expect(overflow).toBe(0);
          await expectTargetsApart(row);
          await expectTouchTargets(page);
          await expectNoHorizontalOverflow(page);
          // "Add transaction" is the page's primary, not "Pay with Swish".
          await expectOnePrimaryAction(page);
        });
      }
    });
  });
}
