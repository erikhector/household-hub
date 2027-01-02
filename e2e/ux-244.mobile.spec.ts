import { expect, type Locator, test } from "@playwright/test";
import bcrypt from "bcryptjs";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format } from "@/lib/i18n/format";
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
// phone, or 200% text, pushed "Clear debt" past the card's edge. In the same
// card's two lists, 200% text squeezed the names to one letter per line. Each
// test has its own household: the seeded one collects other specs' split
// bills, which would change who owes whom.
test.use({ storageState: { cookies: [], origins: [] } });

const HEIGHT = 839;
const BILL = "Electricity bill";

// The words of `row` broken across lines. `wrap-anywhere` lets a squeezed name
// shrink to one letter per line without anything overflowing, so only the
// text itself shows the collapse.
function brokenWords(row: Locator) {
  return row.evaluate((el) => {
    const broken: string[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const word of node.textContent!.matchAll(/\p{L}+/gu)) {
        const range = document.createRange();
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        const lines = new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top)));
        if (lines.size > 1) broken.push(word[0]);
      }
    }
    return broken;
  });
}

for (const locale of LOCALES) {
  const t = locale === "sv" ? sv : en;
  const dict = t.budget.balances;
  // UX-245: the amount and the date follow.
  const repaidName = format(dict.deleteRepaymentAriaLabel.split(", ")[0], { from: "Ada", to: "Bo" });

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
        // Bo paid all of a 10 999 kr bill split evenly and Ada has paid back
        // 1 200, so Ada owes 4 299,50. Bo's half of the power bill is unpaid:
        // it's due to the bill, not to Ada, so it doesn't change the debt.
        await client.query(
          `INSERT INTO "Transaction" (id, "householdId", "categoryId", amount, type, description, date)
           VALUES ($1, $3, $4, 10999, 'EXPENSE', 'Cabin', date_trunc('month', now())),
                  ($2, $3, $4, 8599, 'EXPENSE', $5, date_trunc('month', now()))`,
          [`${prefix}-tx`, `${prefix}-tx2`, prefix, `${prefix}-cat`, BILL],
        );
        await client.query(
          `INSERT INTO "TransactionSplit" (id, "transactionId", "householdMemberId", "amountOwed", "amountPaid")
           VALUES ($1, $3, $4, 5499.5, 0), ($2, $3, $5, 5499.5, 10999),
                  ($6, $8, $4, 4299.5, 4299.5), ($7, $8, $5, 4299.5, 0)`,
          [
            `${prefix}-sa`,
            `${prefix}-sb`,
            `${prefix}-tx`,
            `${prefix}-ma`,
            `${prefix}-mb`,
            `${prefix}-sa2`,
            `${prefix}-sb2`,
            `${prefix}-tx2`,
          ],
        );
        await client.query(
          `INSERT INTO "MemberSettlement" (id, "householdId", "fromMemberId", "toMemberId", amount, date)
           VALUES ($1, $2, $3, $4, 1200, date_trunc('month', now()))`,
          [`${prefix}-repaid`, prefix, `${prefix}-ma`, `${prefix}-mb`],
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

          const clear = page.getByRole("button", { name: format(dict.clearAriaLabel, { from: "Ada", to: "Bo" }), exact: true });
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
          const card = page.locator("[data-slot=card]").filter({ has: clear });
          const bill = card.getByRole("listitem").filter({ hasText: BILL });
          const repayment = card
            .getByRole("listitem")
            .filter({ has: page.getByRole("button", { name: repaidName }) });
          for (const listRow of [bill, repayment]) {
            await expect(listRow).toHaveCount(1);
            expect(await brokenWords(listRow)).toEqual([]);
          }
          // "kvar att betala" ran past the row (1 px of slack for rounding).
          expect(await bill.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
          // The card clips what sticks out, and focusing it scrolled the card.
          const overflow = await card.evaluate((el) => el.scrollWidth - el.clientWidth);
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
