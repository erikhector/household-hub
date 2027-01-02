import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Client } from "pg";
import { uniqueId, withDb } from "./db";
import { startOwnSession } from "./session";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectTargetsApart,
  gotoRevealed,
  LOCALES,
  setLocaleCookie,
} from "./ui";

// UX-245 (Accessibility, M10): with two bills due, a screen reader's button
// list read "Log, Log, Log payment, Log payment". Each row button on both
// budgets now names its row after its visible words. The names below are
// written out, not built from the dictionaries, so a wrong template fails.
//
// Each test has its own household of three: the seeded one collects other
// specs' bills, and two debts at once take three people.
test.use({ storageState: { cookies: [], origins: [] } });

const T = {
  en: {
    needsAttention: /^Needs attention/,
    whoOwesWhom: "Who owes whom",
    billsAndIncome: "Bills & income",
    log: "Log",
    logPayment: "Log payment",
    logIncome: "Log income",
    undo: "Undo",
    resume: "Resume",
    clear: "Clear debt",
    for: "for",
    clearDebts: ["Clear debt: Anna to Erik", "Clear debt: Maja to Erik"],
    repayments: [
      "Remove repayment: Anna to Erik, SEK 60.00, May 4, 2026",
      "Remove repayment: Anna to Erik, SEK 50.00, May 3, 2026",
    ],
    hide: "Hide amounts",
    hiddenRepayments: [
      "Remove repayment: Anna to Erik, SEK ••••, May 4, 2026",
      "Remove repayment: Anna to Erik, SEK ••••, May 3, 2026",
    ],
  },
  sv: {
    needsAttention: /^Att ta hand om/,
    whoOwesWhom: "Vem är skyldig vem",
    billsAndIncome: "Räkningar & inkomster",
    log: "Logga",
    logPayment: "Logga betalning",
    logIncome: "Logga inkomst",
    undo: "Ångra",
    resume: "Återuppta",
    clear: "Reglera skuld",
    for: "för",
    clearDebts: ["Reglera skuld: Anna till Erik", "Reglera skuld: Maja till Erik"],
    repayments: [
      "Ta bort återbetalning: Anna till Erik, 60,00 kr, 4 maj 2026",
      "Ta bort återbetalning: Anna till Erik, 50,00 kr, 3 maj 2026",
    ],
    hide: "Dölj belopp",
    hiddenRepayments: [
      "Ta bort återbetalning: Anna till Erik, •••• kr, 4 maj 2026",
      "Ta bort återbetalning: Anna till Erik, •••• kr, 3 maj 2026",
    ],
  },
} as const;

// Two rows of each kind. The household's due items are split, so on Anna's
// personal budget they are the shared bills.
const ROWS = {
  household: {
    due: ["Rent", "Broadband"],
    accounted: ["Water", "Parking"],
    paused: ["Gym", "Magazine"],
    bills: ["Dentist", "Car service"],
    income: ["Tax refund", "Bonus"],
  },
  personal: {
    due: ["Phone plan", "Music"],
    accounted: ["Podcast", "Cloud storage"],
    paused: ["Yoga", "Newspaper"],
    bills: ["Glasses", "Passport"],
    income: ["Gift", "Sold bike"],
  },
} as const;

let id = "";
let month = "";
const user = (who: string) => `${id}-${who}`;
const member = (who: string) => `${id}-m-${who}`;
const PEOPLE = ["anna", "erik", "maja"];

/** One budget's categories, recurring items and planned items. */
async function seedBudget(client: Client, budget: keyof typeof ROWS) {
  const household = budget === "household";
  const prefix = household ? "" : "Personal";
  const ownerColumn = household ? "householdId" : "userId";
  const owner = household ? id : user("anna");
  const ackColumn = household ? "recurringTemplateId" : "personalRecurringTemplateId";
  const rows = ROWS[budget];
  const categoryId = (type: string) => `${id}-${budget}-${type}`;
  for (const type of ["EXPENSE", "INCOME"]) {
    await client.query(`INSERT INTO "${prefix}BudgetCategory" (id, "${ownerColumn}", name, type) VALUES ($1, $2, $3, $4)`, [
      categoryId(type),
      owner,
      type === "INCOME" ? "Extra" : "Home",
      type,
    ]);
  }
  for (const kind of ["due", "accounted", "paused"] as const) {
    for (const [i, name] of rows[kind].entries()) {
      const templateId = `${id}-${budget}-${kind}-${i}`;
      await client.query(
        `INSERT INTO "${prefix}RecurringTemplate" (id, "${ownerColumn}", "categoryId", name, amount, type, frequency, "dayOfMonth", active)
         VALUES ($1, $2, $3, $4, 300, 'EXPENSE', 'MONTHLY', 1, $5)`,
        [templateId, owner, categoryId("EXPENSE"), name, kind !== "paused"],
      );
      if (kind === "accounted") {
        await client.query(
          `INSERT INTO "${prefix}RecurringTemplateAck" (id, "${ackColumn}", "periodKey") VALUES ($1, $2, $3)`,
          [`${templateId}-ack`, templateId, month],
        );
      }
      if (household && kind === "due") {
        for (const who of PEOPLE) {
          await client.query(
            `INSERT INTO "RecurringTemplateSplit" (id, "recurringTemplateId", "householdMemberId", "amountOwed") VALUES ($1, $2, $3, 100)`,
            [`${templateId}-${who}`, templateId, member(who)],
          );
        }
      }
    }
  }
  for (const [kind, type] of [["bills", "EXPENSE"], ["income", "INCOME"]] as const) {
    for (const [i, name] of rows[kind].entries()) {
      await client.query(
        `INSERT INTO "${prefix}PlannedExpense" (id, "${ownerColumn}", "categoryId", name, amount, "dueDate") VALUES ($1, $2, $3, $4, 200, $5)`,
        [`${id}-${budget}-${kind}-${i}`, owner, categoryId(type), name, `${month}-15 12:00:00`],
      );
    }
  }
}

/** Erik paid a 900 bill split three ways, and Anna has paid back 50 and then
 * 60: she and Maja both still owe Erik. */
async function seedDebts(client: Client) {
  await client.query(
    `INSERT INTO "Transaction" (id, "householdId", "categoryId", amount, type, description, date)
     VALUES ($1, $2, $3, 900, 'EXPENSE', 'Cabin', '2026-05-01 12:00:00')`,
    [`${id}-tx`, id, `${id}-household-EXPENSE`],
  );
  for (const who of PEOPLE) {
    await client.query(
      `INSERT INTO "TransactionSplit" (id, "transactionId", "householdMemberId", "amountOwed", "amountPaid") VALUES ($1, $2, $3, 300, $4)`,
      [`${id}-tx-${who}`, `${id}-tx`, member(who), who === "erik" ? 900 : 0],
    );
  }
  await client.query(
    `INSERT INTO "MemberSettlement" (id, "householdId", "fromMemberId", "toMemberId", amount, date)
     VALUES ($1, $3, $4, $5, 50, '2026-05-03 12:00:00'), ($2, $3, $4, $5, 60, '2026-05-04 12:00:00')`,
    [`${id}-r1`, `${id}-r2`, id, member("anna"), member("erik")],
  );
}

/** Every button a screen reader finds in `card`, by accessible name. */
async function buttonNames(card: Locator) {
  const snapshot = await card.ariaSnapshot();
  return Array.from(snapshot.matchAll(/\bbutton "([^"]+)"/g), (match) => match[1]);
}

/** `card` has one button per name, its name starts with the words on it, and
 * no two of the card's buttons share a name. */
async function expectNamedButtons(card: Locator, expected: { visible: string | null; names: readonly string[] }[]) {
  for (const { visible, names } of expected) {
    for (const name of names) {
      const button = card.getByRole("button", { name, exact: true });
      await expect(button).toBeVisible();
      await expect(button).toHaveText(visible ?? "");
      if (visible) expect(name.startsWith(visible)).toBe(true);
    }
  }
  const all = await buttonNames(card);
  for (const name of expected.flatMap(({ names }) => names)) expect(all).toContain(name);
  expect(all.filter((name, i) => all.indexOf(name) !== i)).toEqual([]);
}

const cardWith = (page: Page, title: Locator) =>
  page.getByRole("main").locator('[data-slot="card"]').filter({ has: title }).filter({ visible: true });

for (const locale of LOCALES) {
  const t = T[locale];
  const rowNames = (words: string, names: readonly string[]) => ({
    visible: words,
    names: names.map((name) => `${words} ${name}`),
  });
  const plannedNames = (words: string, names: readonly string[]) => ({
    visible: words,
    names: names.map((name) => `${words} ${t.for} ${name}`),
  });

  test.describe(`budget row button names (${locale})`, () => {
    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      await setLocaleCookie(context, baseURL!, locale);
      id = uniqueId("e2e-ux245");
      const now = new Date();
      month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
      await withDb(async (client) => {
        await client.query(`INSERT INTO "Household" (id, name, "currencyCode") VALUES ($1, 'Villa Vinga', 'SEK')`, [id]);
        for (const who of PEOPLE) {
          await client.query(
            `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale) VALUES ($1, $2, 'x', $3, now(), $4)`,
            [user(who), `${user(who)}@squirrel.test`, who[0].toUpperCase() + who.slice(1), locale],
          );
          await client.query(`INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, $4)`, [
            member(who),
            id,
            user(who),
            who === "anna" ? "OWNER" : "CONTRIBUTOR",
          ]);
        }
        await seedBudget(client, "household");
        await seedBudget(client, "personal");
        await seedDebts(client);
      });
      await startOwnSession(context, baseURL!, user("anna"));
    });

    test.afterEach(async () => {
      await withDb(async (client) => {
        await client.query(`DELETE FROM "Household" WHERE id = $1`, [id]);
        await client.query(`DELETE FROM "User" WHERE id = ANY($1)`, [PEOPLE.map(user)]);
      });
    });

    for (const [budget, path] of [
      ["household", "/dashboard/budget"],
      ["personal", "/dashboard/personal-budget"],
    ] as const) {
      const rows = ROWS[budget];
      const planned = [plannedNames(t.logPayment, rows.bills), plannedNames(t.logIncome, rows.income)];

      test(`the ${budget} budget's due and Setup buttons name their row`, async ({ page, isMobile }) => {
        await gotoRevealed(page, `${path}?month=${month}`);
        const needs = cardWith(page, page.getByRole("heading", { name: t.needsAttention }));
        await expectNamedButtons(needs, [
          rowNames(t.log, rows.due),
          ...planned,
          // Anna's shares of the household's split bills.
          ...(budget === "personal" ? [plannedNames(t.logPayment, ROWS.household.due)] : []),
        ]);
        if (isMobile) await expectTargetsApart(needs);
        await expectNoHorizontalOverflow(page);

        await gotoRevealed(page, `${path}?month=${month}&tab=manage`);
        const setup = page.getByRole("main").getByRole("region", { name: t.billsAndIncome, exact: true });
        await expectNamedButtons(setup, [
          rowNames(t.undo, rows.accounted),
          rowNames(t.resume, rows.paused),
          ...planned,
        ]);
        if (isMobile) await expectTargetsApart(setup);
        await expectNoHorizontalOverflow(page);
      });
    }

    test("who owes whom names the people, and hides the amount when asked", async ({ page, isMobile }) => {
      await gotoRevealed(page, `/dashboard/budget?month=${month}`);
      const card = cardWith(page, page.getByText(t.whoOwesWhom, { exact: true }));
      const clearDebts = { visible: t.clear, names: t.clearDebts };
      await expectNamedButtons(card, [clearDebts, { visible: null, names: t.repayments }]);
      if (isMobile) await expectTargetsApart(card);
      await expectNoHorizontalOverflow(page);

      const hide = page.getByRole("button", { name: t.hide, exact: true });
      await expectHydrated(hide);
      await hide.click();
      await expectNamedButtons(card, [clearDebts, { visible: null, names: t.hiddenRepayments }]);
    });
  });
}
