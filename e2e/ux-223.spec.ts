import { expect, test, type Locator, type Page } from "@playwright/test";
import { insertHouseholdCategory, insertHouseholdTransaction, insertPersonalCategory, insertPersonalTransaction } from "./budget-seed";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_MEMBER, E2E_MEMBER_SV, E2E_USER, E2E_USER_SV, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  expectTouchTargets,
  gotoRevealed,
  LOCALES,
} from "./ui";

// UX-223 (DESIGN.md M1, M3): beside the sidebar on a tablet, or on a phone
// in landscape, the Activity table was wider than its column, so what a
// transaction cost was cut off and Edit and Delete were off the screen. The
// phone's compact rows now stay until `lg` (1024 px), where the table takes
// over. It also runs on the `tablet` and `landscape` projects
// (playwright.config.ts), where it broke.
const LG = 1024;

const TEXT = {
  en: { edit: "Edit transaction", remove: "Delete transaction", undo: "Undo", split: "Split", shared: "Shared" },
  sv: { edit: "Redigera transaktion", remove: "Ta bort transaktion", undo: "Ångra", split: "Delad", shared: "Delad" },
} as const;

// "1,249.50" in English, "1 249,50" (a no-break space) in Swedish.
const FULL = /1[\s\u00a0\u202f,]249[.,]50/;
const SHARE = /624[.,]75/;

/** `target` is inside `main`'s own content column, measured before anything
 * scrolls it into view: a table in a sideways scroller overflows its own
 * box, not the page, so expectNoHorizontalOverflow can't see it. */
async function expectInColumn(page: Page, target: Locator, what: string) {
  await expect(target, what).toBeVisible();
  const column = await page.getByRole("main").evaluate((el) => {
    const box = el.getBoundingClientRect();
    return { left: box.left, right: box.left + el.clientWidth };
  });
  const box = (await target.boundingBox())!;
  expect(box.x, `${what} starts inside main`).toBeGreaterThanOrEqual(column.left);
  expect(box.x + box.width, `${what} ends inside main`).toBeLessThanOrEqual(column.right);
}

/** Edit opens the sheet, its Delete removes the row, and Undo (which leaves
 * nothing to send) brings it back. The click is a mouse's, on the touch
 * projects too, where the row's swipe wouldn't answer it. */
async function expectEditAndDelete(page: Page, opener: Locator, row: Locator, t: (typeof TEXT)[keyof typeof TEXT]) {
  await expectHydrated(opener);
  await expectRouterPatched(page);
  await opener.click();
  const sheet = page.getByRole("dialog", { name: t.edit });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: t.remove }).click();
  await expect(sheet).toBeHidden();
  await expect(row).toHaveCount(0);
  await page.getByRole("button", { name: t.undo }).click();
  await expect(row).toBeVisible();
}

for (const locale of LOCALES) {
  test.describe(`activity amounts and actions (${locale})`, () => {
    // Signed in, the language comes from the account (see smoke.spec.ts).
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
    });

    for (const budget of ["household", "personal"] as const) {
      test(`the ${budget} budget shows a long transaction's whole amount and its actions`, async ({ page }, testInfo) => {
        const t = TEXT[locale];
        const userId = locale === "sv" ? E2E_USER_SV.id : E2E_USER.id;
        const long = unique("Weekly groceries and cleaning supplies for the whole family at the big store");
        const category = unique("Groceries and household");
        const ids = { category: uniqueId("e2e-ux223-cat"), tx: uniqueId("e2e-ux223-tx") };
        const own = { category: uniqueId("e2e-ux223-pcat"), tx: uniqueId("e2e-ux223-ptx") };
        const ownLong = unique("Birthday present and wrapping paper for a very good friend from school");
        await withDb(async (client) => {
          // Split in two, with one half still unpaid, so the row carries both
          // the "Split" and the "left due" badge. It is also the shared row
          // on each member's personal budget.
          await insertHouseholdCategory(client, { id: ids.category, name: category });
          await insertHouseholdTransaction(client, { id: ids.tx, categoryId: ids.category, amount: 1249.5, description: long });
          await client.query(
            `INSERT INTO "TransactionSplit" (id, "transactionId", "householdMemberId", "amountOwed", "amountPaid")
             VALUES ($1, $3, $4, 624.75, 624.75), ($2, $3, $5, 624.75, 0)`,
            [uniqueId("e2e-ux223-split-a"), uniqueId("e2e-ux223-split-b"), ids.tx, E2E_MEMBER, E2E_MEMBER_SV],
          );
          await insertPersonalCategory(client, { id: own.category, name: unique("Presents"), userId });
          await insertPersonalTransaction(client, {
            id: own.tx,
            categoryId: own.category,
            amount: 1249.5,
            description: ownLong,
            userId,
          });
        });
        try {
          await gotoRevealed(page, `/dashboard/${budget === "household" ? "budget" : "personal-budget"}?tab=transactions`);
          const main = page.getByRole("main");
          const { width, height } = page.viewportSize()!;
          const touch = testInfo.project.name !== "desktop";
          // The tablet run also covers the ends of the band: the narrowest
          // width with the sidebar, and the first with the table.
          const widths = testInfo.project.name === "tablet" ? [width, 640, LG - 1, LG] : [width];
          for (const w of widths) {
            await test.step(`${w} px wide`, async () => {
              if (w !== width) await page.setViewportSize({ width: w, height });
              const table = w >= LG;
              await expect(main.getByRole("table")).toHaveCount(table ? 1 : 0);

              const title = budget === "household" ? long : ownLong;
              const row = table
                ? main.getByRole("row").filter({ hasText: title })
                : main.getByRole("button", { name: new RegExp(`^${title}`) });
              await expectInColumn(page, row.getByText(FULL), "the amount");
              if (budget === "household") await expectInColumn(page, row.getByText(t.split, { exact: true }), "the split badge");
              const edit = table ? row.getByRole("button", { name: t.edit }) : row;
              await expectInColumn(page, edit, "Edit");
              if (table) await expectInColumn(page, row.getByRole("button", { name: t.remove }), "Delete");

              if (budget === "personal") {
                const sharedRow = main.getByRole(table ? "row" : "listitem").filter({ hasText: category });
                await expectInColumn(page, sharedRow.getByText(t.shared, { exact: true }), "the shared badge");
                await expectInColumn(page, sharedRow.getByText(SHARE).last(), "your share");
                await expectInColumn(page, sharedRow.getByRole("link"), "the household budget link");
              }

              await expectNoHorizontalOverflow(page);
              // M3 is a touch rule; the desktop project, with a mouse, is denser.
              if (touch) {
                await expectTouchTargets(page);
                if (table) await expectTargetsApart(row);
              }
              await expectEditAndDelete(page, edit, row, t);
            });
          }
        } finally {
          await withDb(async (client) => {
            await client.query(`DELETE FROM "Transaction" WHERE id = $1 AND "householdId" = $2`, [ids.tx, E2E_HOUSEHOLD.id]);
            await client.query(`DELETE FROM "BudgetCategory" WHERE id = $1 AND "householdId" = $2`, [ids.category, E2E_HOUSEHOLD.id]);
            await client.query(`DELETE FROM "PersonalTransaction" WHERE id = $1 AND "userId" = $2`, [own.tx, userId]);
            await client.query(`DELETE FROM "PersonalBudgetCategory" WHERE id = $1 AND "userId" = $2`, [own.category, userId]);
          });
        }
      });
    }
  });
}
