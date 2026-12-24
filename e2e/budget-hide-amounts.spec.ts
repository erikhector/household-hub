import { expect, test, type Page } from "@playwright/test";
import {
  budgetTag,
  insertHouseholdCategory,
  insertHouseholdTemplate,
  insertHouseholdTransaction,
  insertPersonalCategory,
  insertPersonalTransaction,
} from "./budget-seed";
import { withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_USER, E2E_USER_SV, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectTouchTargets,
  LOCALES,
  type Locale,
} from "./ui";

// GAP-97: the eye button in the header of both budget pages swaps every
// money figure for "••••", on Home's Safe to spend too, and a cookie keeps it
// that way on this device.

const T = {
  en: {
    hide: "Hide amounts",
    show: "Show amounts",
    hidden: "Amounts hidden",
    how: "How we got this number",
    prices: "Grocery prices, stores and waste",
    you: "You",
    household: "Household",
    amount: "4,321.75",
    masked: /SEK\s••••/,
    itemPrice: "17.35",
    failed: "That didn't go through",
  },
  sv: {
    hide: "Dölj belopp",
    show: "Visa belopp",
    hidden: "Beloppen är dolda",
    how: "Så räknade vi",
    prices: "Matpriser, butiker och svinn",
    you: "Du",
    household: "Hushållet",
    amount: "4 321,75",
    masked: /••••\skr/,
    itemPrice: "17,35",
    failed: "Det gick inte igenom",
  },
} as const;

const BUDGETS = ["/dashboard/budget", "/dashboard/personal-budget"] as const;

/** A money figure: always two decimals. A percentage has one or none. */
const MONEY = /\d[.,]\d{2}(?!\d)/;

let currencyBefore: string | null = null;
let tag = "";

async function seed(userId: string) {
  await withDb(async (client) => {
    const month = { income: `e2e-hide-in-${tag}`, spent: `e2e-hide-out-${tag}` };
    await insertHouseholdCategory(client, { id: month.income, name: `Lön ${tag}`, type: "INCOME" });
    await insertHouseholdCategory(client, { id: month.spent, name: `Hyra ${tag}`, monthlyLimit: 4500 });
    await insertHouseholdTransaction(client, { id: `${month.income}-1`, categoryId: month.income, amount: 98765.43, type: "INCOME" });
    await insertHouseholdTransaction(client, { id: `${month.spent}-1`, categoryId: month.spent, amount: 4321.75, description: `Row ${tag}` });
    // Logged against a recurring item, so Insights' fixed chart (its readout,
    // scale, button names and hidden table) has a month to draw.
    await insertHouseholdTemplate(client, { id: `e2e-hide-tpl-${tag}`, categoryId: month.spent, name: `Bill ${tag}`, amount: 4321.75 });
    await client.query(`UPDATE "Transaction" SET "recurringTemplateId" = $1 WHERE id = $2`, [
      `e2e-hide-tpl-${tag}`,
      `${month.spent}-1`,
    ]);
    const own = { income: `e2e-hide-pin-${tag}`, spent: `e2e-hide-pout-${tag}` };
    await insertPersonalCategory(client, { id: own.income, name: `Lön ${tag}`, type: "INCOME", userId });
    await insertPersonalCategory(client, { id: own.spent, name: `Hyra ${tag}`, userId });
    await insertPersonalTransaction(client, { id: `${own.income}-1`, categoryId: own.income, amount: 98765.43, type: "INCOME", userId });
    await insertPersonalTransaction(client, { id: `${own.spent}-1`, categoryId: own.spent, amount: 4321.75, description: `Row ${tag}`, userId });
    // One item with a price in two shops: "Cheapest store" keeps it, "On
    // hand now" hides the pantry's total.
    await client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "lastKnownPrice", "updatedAt")
       VALUES ($1, $2, $3, 'Pantry', 2, 'pcs', 17.35, now())`,
      [`e2e-hide-inv-${tag}`, E2E_HOUSEHOLD.id, `Mjöl ${tag}`],
    );
    for (const [store, price] of [["ICA", 17.35], ["Coop", 21.15]] as const) {
      await client.query(
        `INSERT INTO "PriceHistory" (id, "inventoryItemId", price, quantity, unit, store, date) VALUES ($1, $2, $3, 1, 'pcs', $4, now())`,
        [`e2e-hide-ph-${store}-${tag}`, `e2e-hide-inv-${tag}`, price, store],
      );
    }
  });
}

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  tag = budgetTag();
  // The household's placeholder keeps its currency, so it needs one.
  await withDb(async (client) => {
    const { rows } = await client.query<{ currencyCode: string | null }>(
      `SELECT "currencyCode" FROM "Household" WHERE id = $1`,
      [E2E_HOUSEHOLD.id],
    );
    currencyBefore = rows[0].currencyCode;
    await client.query(`UPDATE "Household" SET "currencyCode" = 'SEK' WHERE id = $1`, [E2E_HOUSEHOLD.id]);
  });
});

test.afterEach(async () => {
  await withDb(async (client) => {
    const like = [`e2e-hide-%${tag}%`];
    await client.query(`UPDATE "Household" SET "currencyCode" = $1 WHERE id = $2`, [currencyBefore, E2E_HOUSEHOLD.id]);
    // One added through the sheet has an id of its own.
    await client.query(`DELETE FROM "Transaction" WHERE "categoryId" LIKE $1`, like);
    for (const table of ["PriceHistory", "InventoryItem", "RecurringTemplate", "BudgetCategory", "PersonalTransaction", "PersonalBudgetCategory"]) {
      await client.query(`DELETE FROM "${table}" WHERE id LIKE $1`, like);
    }
  });
});

/** The seeded transaction: a phone row is a button, a desktop one a table row. */
function txRow(page: Page, isMobile: boolean) {
  const main = page.getByRole("main");
  return isMobile
    ? main.getByRole("button", { name: new RegExp(`^Row ${tag}`) })
    : main.getByRole("row").filter({ hasText: `Row ${tag}` });
}

/** Every money figure left anywhere in the page: text (hidden tabs and
 * folded sections included), accessible names and tooltips. Item prices are
 * left out, as the page leaves them visible. */
async function moneyLeft(page: Page, itemPrices: readonly string[]) {
  const texts = await page.getByRole("main").evaluate((main) => {
    const found: string[] = [];
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      // A row's text is split over nodes; the whole element reads as one.
      found.push(walker.currentNode.parentElement?.textContent ?? "");
    }
    for (const el of main.querySelectorAll("[aria-label], [title], [aria-valuetext]")) {
      for (const name of ["aria-label", "title", "aria-valuetext"]) found.push(el.getAttribute(name) ?? "");
    }
    return found;
  });
  return [...new Set(texts)].filter((text) => MONEY.test(text) && !itemPrices.some((price) => text.includes(price)));
}

async function toggle(page: Page, name: string) {
  const button = page.getByRole("main").getByRole("button", { name, exact: true });
  await expectHydrated(button);
  await button.click();
}

/** The choice is saved. The page changes at the tap, before the cookie is
 * written, so a navigation straight after it could still get the old page. */
async function expectSaved(page: Page, nextName: string) {
  await expect(page.getByRole("main").getByRole("button", { name: nextName, exact: true })).toHaveAttribute(
    "aria-busy",
    "false",
    { timeout: 20_000 },
  );
}

function safeCard(page: Page, locale: Locale) {
  return page.getByRole("main").locator('[data-slot="card"]').filter({ hasText: T[locale].how });
}

for (const locale of LOCALES) {
  test.describe(`hide amounts (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    const t = T[locale];
    const userId = locale === "sv" ? E2E_USER_SV.id : E2E_USER.id;
    const tile = (page: Page, budget: string, label: string) =>
      page.getByRole("main").locator(`a[href="${budget}"]`).filter({ hasText: label });

    for (const path of BUDGETS) {
      const household = path === "/dashboard/budget";

      test(`${path}: hides every figure, on Home too, and stays that way until shown again`, async ({
        page,
        isMobile,
      }) => {
        await seed(userId);
        // From Home, so the browser holds a copy of it with the figures on.
        await page.goto("/dashboard");
        await expect(tile(page, path, household ? t.household : t.you)).toContainText(MONEY);
        await tile(page, path, household ? t.household : t.you).click();
        await expect(page).toHaveURL(new RegExp(`${path}$`));
        await expect(safeCard(page, locale)).toContainText(MONEY);
        await expect(page.getByRole("main").getByText(t.hidden)).toHaveCount(0);

        await toggle(page, t.hide);
        await expect(page.getByRole("main").getByText(t.hidden)).toBeVisible();
        await expect(page.getByRole("main").getByRole("button", { name: t.show, exact: true })).toBeVisible();
        await expect(safeCard(page, locale)).not.toContainText(MONEY);
        await expect(safeCard(page, locale)).toContainText(household ? t.masked : "••••");
        if (isMobile) await expectTouchTargets(page);
        await expectNoHorizontalOverflow(page);

        // Back to Home, from the browser's own copy: masked, both tiles.
        await expectSaved(page, t.show);
        await page.goBack();
        await expect(tile(page, BUDGETS[0], t.household)).toContainText(t.masked);
        await expect(tile(page, BUDGETS[1], t.you)).toContainText("••••");
        await expect(tile(page, BUDGETS[0], t.household)).not.toContainText(MONEY);
        await expect(tile(page, BUDGETS[1], t.you)).not.toContainText(MONEY);

        // A fresh load is masked from the server, on every tab.
        await page.goto(`${path}?tab=transactions`);
        await expect(txRow(page, isMobile)).toContainText("••••");
        await expect(txRow(page, isMobile)).not.toContainText(MONEY);
        await page.reload();
        await expect(page.getByRole("main").getByText(t.hidden)).toBeVisible();
        await expect(txRow(page, isMobile)).toContainText("••••");
        if (household) await expect(page.getByRole("main").getByText(t.prices)).toBeAttached();
        await expect.poll(() => moneyLeft(page, [t.itemPrice])).toEqual([]);

        await toggle(page, t.show);
        await expect(txRow(page, isMobile)).toContainText(new RegExp(t.amount.replace(" ", "\\s")));
        await expect(page.getByRole("main").getByText(t.hidden)).toHaveCount(0);
        await expectSaved(page, t.hide);
        await page.goto("/dashboard");
        await expect(tile(page, path, household ? t.household : t.you)).toContainText(MONEY);
      });
    }

    test("Insights masks the chart's scale and names but not a shop's item price", async ({ page }) => {
      await seed(userId);
      await page.goto("/dashboard/budget?tab=insights&prices=1");
      const main = page.getByRole("main");
      const bar = main.locator("button[aria-pressed][aria-label*=':']").filter({ visible: true }).last();
      await expect(bar).toHaveAttribute("aria-label", MONEY);
      await toggle(page, t.hide);
      await expect(bar).toHaveAttribute("aria-label", /••••/);
      await expect(bar).not.toHaveAttribute("aria-label", MONEY);
      const scale = bar.locator("xpath=ancestor::div[contains(@class,'flex-1')][1]/preceding-sibling::div");
      await expect(scale).toHaveText("••••••••••••");
      // What a shop charges isn't the household's money.
      const prices = main.locator("details").filter({ hasText: t.prices });
      await expect(prices.getByText(t.itemPrice).first()).toBeVisible();
      await expect(prices.getByText(/^≈\s/).first()).toContainText(t.masked);
      await expect.poll(() => moneyLeft(page, [t.itemPrice])).toEqual([]);
    });
  });
}

test.describe("a failed save", () => {
  // No service worker. The root layout registers one that claims each fresh
  // test page a moment after load, and with it about one tap in fifteen was
  // sent past the page.route() below: the save meant to fail reached the
  // server and stuck, so there was no toast and the amounts stayed hidden
  // (MAINT-138). Nothing here tests the worker.
  test.use({ serviceWorkers: "block" });

  test("a tap that can't be saved shows the amounts again and says so", async ({ page }) => {
    await seed(E2E_USER.id);
    await page.goto("/dashboard/budget");
    await expect(safeCard(page, "en")).toContainText(MONEY);
    await page.route("**/dashboard/budget", (route) =>
      route.request().method() === "POST" ? route.abort() : route.continue(),
    );
    await toggle(page, T.en.hide);
    await expect(page.getByText(T.en.failed)).toBeVisible();
    await expect(safeCard(page, "en")).toContainText(MONEY);
    await expect(page.getByRole("main").getByRole("button", { name: T.en.hide, exact: true })).toBeVisible();
  });
});

test("the Add sheet keeps what is typed readable, but its toast is masked", async ({ page }) => {
  await seed(E2E_USER.id);
  await page.goto("/dashboard/budget?tab=transactions");
  await toggle(page, T.en.hide);
  await expect(page.getByRole("main").getByText(T.en.hidden)).toBeVisible();
  await page.getByRole("button", { name: "Add transaction" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add transaction" });
  const amount = dialog.getByLabel("Amount", { exact: true });
  await amount.fill("129.50");
  await dialog.getByText(`Hyra ${tag}`, { exact: true }).click();
  await expect(dialog.getByRole("radio", { name: `Hyra ${tag}` })).toBeChecked();
  await expect(amount).toHaveValue("129.50");
  await dialog.getByRole("button", { name: "Add transaction" }).click();
  await expect(page.getByText(new RegExp(`Added SEK\\s•••• to Hyra ${tag}`))).toBeVisible();
});
