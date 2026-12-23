import { expect, test, type Locator, type Page } from "@playwright/test";
import { insertHouseholdCategory, insertHouseholdTemplate, todayUtc } from "./budget-seed";
import { unique, uniqueId, withDb } from "./db";
import {
  E2E_HOUSEHOLD,
  E2E_MEMBER,
  E2E_MEMBER_SV,
  E2E_USER,
  E2E_USER_SV,
  STORAGE_STATE,
  STORAGE_STATE_SV,
} from "./seed";
import { dismissCookieNotice, expectNoHorizontalOverflow, expectTargetsApart, gotoRevealed, LOCALES } from "./ui";

// UX-216 (DESIGN.md M9, "full value reachable"): the Overview's Needs
// attention card cut a bill's name to one line, with the rest only in a
// `title` tooltip, which touch can't open, on a row that leads nowhere.
// Every kind of due row (recurring, planned, shared) now wraps its name and
// category in full, on both budgets.

// Nothing cut off: an ellipsised or clamped box scrolls inside itself. An
// inline element has no box of its own to measure (its client size is 0),
// so the nearest one that lays it out is measured instead.
async function expectNotClipped(locator: Locator, what: string) {
  await expect(locator, what).toBeVisible();
  const size = await locator.evaluate((el) => {
    let box = el;
    while (getComputedStyle(box).display === "inline") box = box.parentElement!;
    return {
      scrollHeight: box.scrollHeight,
      clientHeight: box.clientHeight,
      scrollWidth: box.scrollWidth,
      clientWidth: box.clientWidth,
    };
  });
  expect(size.clientWidth, `${what} has a box to measure`).toBeGreaterThan(0);
  expect(size.scrollWidth, `${what} isn't cut at the side`).toBeLessThanOrEqual(size.clientWidth);
  expect(size.scrollHeight, `${what} shows every line`).toBeLessThanOrEqual(size.clientHeight);
}

const CARD_TITLE = { en: /^Needs attention/, sv: /^Att ta hand om/ } as const;

// Household names go up to 60 characters. Spaces only, no unique() tag: it's
// the household itself that is renamed, for one test, then put back.
const LONG_HOUSEHOLD = "Familjen Andersson Lindqvist i Sundbybergs trädgårdsstad";

/** The shared row's household link stays inside its row. The card clips what
 * sticks out, so the page never overflows and only the edges tell. */
async function expectLinkInsideRow(page: Page, bill: string, width: number) {
  const main = page.getByRole("main");
  const link = main.getByRole("link", { name: LONG_HOUSEHOLD });
  await expectNotClipped(link, `the household link at ${width} px`);
  // The innermost element holding both the bill's name and the link.
  const row = main
    .locator("div")
    .filter({ hasText: bill })
    .filter({ has: page.getByRole("link", { name: LONG_HOUSEHOLD }) })
    .last();
  const contentRight = await row.evaluate((el) => {
    const style = getComputedStyle(el);
    return el.getBoundingClientRect().right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
  });
  const linkRight = await link.evaluate((el) => el.getBoundingClientRect().right);
  // Half a pixel for sub-pixel layout.
  expect(linkRight, `the household link ends inside its row at ${width} px`).toBeLessThanOrEqual(contentRight + 0.5);
}

/** At the project's own width and on a 320 px phone. */
async function expectFullRows(page: Page, locale: (typeof LOCALES)[number], texts: string[], isMobile: boolean) {
  const card = page
    .getByRole("main")
    .locator('[data-slot="card"]')
    .filter({ has: page.getByRole("heading", { name: CARD_TITLE[locale] }) });
  for (const width of [page.viewportSize()!.width, 320]) {
    await page.setViewportSize({ width, height: 800 });
    for (const text of texts) {
      await expectNotClipped(card.getByText(text, { exact: true }), `"${text}" at ${width} px`);
    }
    // No text left to a hover-only tooltip.
    await expect(card.locator("[title]")).toHaveCount(0);
    if (isMobile) await expectTargetsApart(card);
    await expectNoHorizontalOverflow(page);
  }
}

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

for (const locale of LOCALES) {
  test.describe(`Needs attention names (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    const user = locale === "sv" ? E2E_USER_SV : E2E_USER;

    let categoryId: string;
    let category: string;
    let recurring: string;
    let planned: string;

    test.beforeEach(async () => {
      categoryId = uniqueId("e2e-cat-ux216");
      category = unique("Subscriptions and household insurance");
      recurring = unique("Broadband and streaming bundle with Telia");
      planned = unique("Chimney sweeping and ventilation inspection");
    });

    // Only the rows hanging off the category this test seeded (a template's
    // splits go with it), then the category.
    test.afterEach(async () => {
      await withDb(async (client) => {
        await client.query(`UPDATE "Household" SET name = $1 WHERE id = $2`, [E2E_HOUSEHOLD.name, E2E_HOUSEHOLD.id]);
        for (const table of ["RecurringTemplate", "PlannedExpense", "BudgetCategory"]) {
          const column = table === "BudgetCategory" ? "id" : "categoryId";
          await client.query(`DELETE FROM "${table}" WHERE "householdId" = $1 AND "${column}" = $2`, [
            E2E_HOUSEHOLD.id,
            categoryId,
          ]);
        }
        for (const table of ["PersonalRecurringTemplate", "PersonalPlannedExpense", "PersonalBudgetCategory"]) {
          const column = table === "PersonalBudgetCategory" ? "id" : "categoryId";
          await client.query(`DELETE FROM "${table}" WHERE "userId" = $1 AND "${column}" = $2`, [user.id, categoryId]);
        }
      });
    });

    test("the household budget shows recurring and planned names in full", async ({ page, isMobile }) => {
      await withDb(async (client) => {
        await insertHouseholdCategory(client, { id: categoryId, name: category });
        await insertHouseholdTemplate(client, { id: uniqueId("e2e-tpl-ux216"), categoryId, name: recurring, amount: 549 });
        await client.query(
          `INSERT INTO "PlannedExpense" (id, "householdId", "categoryId", name, amount, "dueDate") VALUES ($1, $2, $3, $4, 1250, $5)`,
          [uniqueId("e2e-plan-ux216"), E2E_HOUSEHOLD.id, categoryId, planned, todayUtc().toISOString().replace("Z", "")],
        );
      });
      await gotoRevealed(page, "/dashboard/budget");
      // Both rows are in this category, so its name is checked per row.
      const main = page.getByRole("main");
      const categories = main.getByText(category, { exact: true }).filter({ visible: true });
      await expectFullRows(page, locale, [recurring, planned], !!isMobile);
      await expect(categories).toHaveCount(2);
      for (const shown of await categories.all()) await expectNotClipped(shown, "a row's category at 320 px");
    });

    test("the personal budget shows recurring, planned and shared names in full", async ({ page, isMobile }) => {
      const shared = unique("Electricity and district heating for the flat");
      const sharedCategory = unique("Housing costs and utilities for everyone");
      await withDb(async (client) => {
        await client.query(
          `INSERT INTO "PersonalBudgetCategory" (id, "userId", name, type) VALUES ($1, $2, $3, 'EXPENSE')`,
          [categoryId, user.id, category],
        );
        await client.query(
          `INSERT INTO "PersonalRecurringTemplate" (id, "userId", "categoryId", name, amount, type, frequency, "dayOfMonth")
           VALUES ($1, $2, $3, $4, 549, 'EXPENSE', 'MONTHLY', 1)`,
          [uniqueId("e2e-ptpl-ux216"), user.id, categoryId, recurring],
        );
        await client.query(
          `INSERT INTO "PersonalPlannedExpense" (id, "userId", "categoryId", name, amount, "dueDate") VALUES ($1, $2, $3, $4, 1250, $5)`,
          [uniqueId("e2e-pplan-ux216"), user.id, categoryId, planned, todayUtc().toISOString().replace("Z", "")],
        );
        await client.query(`UPDATE "Household" SET name = $1 WHERE id = $2`, [LONG_HOUSEHOLD, E2E_HOUSEHOLD.id]);
        // A household bill split between the two members: the shared row.
        const templateId = uniqueId("e2e-stpl-ux216");
        await insertHouseholdCategory(client, { id: categoryId, name: sharedCategory });
        await insertHouseholdTemplate(client, { id: templateId, categoryId, name: shared, amount: 1800 });
        for (const member of [E2E_MEMBER, E2E_MEMBER_SV]) {
          await client.query(
            `INSERT INTO "RecurringTemplateSplit" (id, "recurringTemplateId", "householdMemberId", "amountOwed") VALUES ($1, $2, $3, 900)`,
            [uniqueId("e2e-split-ux216"), templateId, member],
          );
        }
      });
      await gotoRevealed(page, "/dashboard/personal-budget");
      const ownWidth = page.viewportSize()!.width;
      await expectLinkInsideRow(page, shared, ownWidth);
      await expectFullRows(page, locale, [recurring, planned, shared, sharedCategory], !!isMobile);
      // expectFullRows leaves the page at 320 px.
      await expectLinkInsideRow(page, shared, 320);
    });
  });
}
