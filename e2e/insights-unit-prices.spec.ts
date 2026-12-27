import { expect, test } from "@playwright/test";
import { uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { dismissCookieNotice, expectNoHorizontalOverflow, LOCALES, type Locale } from "./ui";

// GAP-106: Insights compares what one unit cost, not what the whole line
// did. Purchases go straight to Postgres with the dates, stores and amounts
// each test needs, and are read back through the price cards.

const T = {
  en: {
    cheapestTitle: "Cheapest store",
    cheapest: (store: string) => `Cheapest at ${store}: `,
    perPiece: /15\.00\s\/\spcs/,
    fell: "-25.0%",
    perKilo: /60\.00\s\/\skg/,
    basketNote: "Every store is priced for the same amount: what you bought last time.",
  },
  sv: {
    cheapestTitle: "Billigast butik",
    cheapest: (store: string) => `Billigast hos ${store}: `,
    perPiece: /15,00\s(kr\s)?\/\sst/,
    // The locale's minus sign and space before the percent sign.
    fell: /^[-−]25,0\s%$/,
    perKilo: /60,00\s(kr\s)?\/\skg/,
    basketNote: "Alla butiker räknas på samma mängd: den du köpte senast.",
  },
} as const;

type Purchase = { price: number; quantity: number; unit: string; store: string };

const prefix = uniqueId("e2e-gap106");

/** An item with these purchases, oldest first, one a day up to yesterday. */
async function seedItem(name: string, purchases: Purchase[]) {
  const id = uniqueId(prefix);
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
       VALUES ($1, $2, $3, 'Dairy', 0, $4, now())`,
      [id, E2E_HOUSEHOLD.id, name, purchases[0].unit],
    );
    for (const [i, p] of purchases.entries()) {
      await client.query(
        `INSERT INTO "PriceHistory" (id, "inventoryItemId", price, quantity, unit, store, date)
         VALUES ($1, $2, $3, $4, $5, $6, now() - make_interval(days => $7))`,
        [`${id}-${i}`, id, p.price, p.quantity, p.unit, p.store, purchases.length - i],
      );
    }
  });
  return id;
}

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test.afterEach(async () => {
  await withDb(async (client) => {
    // PriceHistory and the list's rows go with their parents.
    for (const table of ["ShoppingList", "InventoryItem"]) {
      await client.query(`DELETE FROM "${table}" WHERE id LIKE $1 AND "householdId" = $2`, [`${prefix}%`, E2E_HOUSEHOLD.id]);
    }
  });
});

for (const locale of LOCALES as readonly Locale[]) {
  const t = T[locale];

  test.describe(`unit prices in Insights (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });

    test("the cheapest store and the trend go by the price per unit", async ({ page }) => {
      const tag = uniqueTag();
      const name = `Oat milk ${tag}`;
      const storeA = `Store A ${tag}`;
      const storeB = `Store B ${tag}`;
      await seedItem(name, [
        { price: 20, quantity: 1, unit: "pcs", store: storeB },
        { price: 15, quantity: 1, unit: "pcs", store: storeA },
        { price: 30, quantity: 2, unit: "pcs", store: storeA },
      ]);

      await page.goto("/dashboard/budget?tab=insights&prices=1");
      const main = page.getByRole("main");
      await expect(main.getByText(t.cheapestTitle, { exact: true })).toBeVisible();

      // By line price B's 20 beat A's 30.
      const cheapest = main.getByText(t.cheapest(storeA));
      await expect(cheapest).toBeVisible();
      await expect(cheapest).toContainText(t.perPiece);
      await expect(main.getByText(t.cheapest(storeB))).toHaveCount(0);

      // And 20 → 30 was a 50% rise. The sparkline names every point, so it
      // finds this item's card; the change sits beside its name.
      const card = main.locator("div").filter({ hasText: name }).filter({ has: page.getByRole("img") }).last();
      await expect(card.getByText(t.fell)).toBeVisible();
      await expect(card.getByText(t.perPiece)).toBeVisible();
      await expectNoHorizontalOverflow(page);
    });

    test("the list costs the same amount at every store, and grams read as per kg", async ({ page }) => {
      const tag = uniqueTag();
      const storeA = `Store A ${tag}`;
      const storeB = `Store B ${tag}`;
      const cheese = `Cheese ${tag}`;
      const juice = `Juice ${tag}`;
      const items = [
        // 80 per kg at B, 60 at A; bought 500 g last.
        [cheese, await seedItem(cheese, [
          { price: 80, quantity: 1, unit: "kg", store: storeB },
          { price: 30, quantity: 500, unit: "g", store: storeA },
        ])],
        // 20 each at B, 15 at A; bought 2 last.
        [juice, await seedItem(juice, [
          { price: 20, quantity: 1, unit: "pcs", store: storeB },
          { price: 30, quantity: 2, unit: "pcs", store: storeA },
        ])],
      ];
      const listId = uniqueId(prefix);
      await withDb(async (client) => {
        await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
          listId,
          E2E_HOUSEHOLD.id,
          `Shop ${tag}`,
        ]);
        for (const [name, id] of items) {
          await client.query(
            `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, quantity, unit, purchased, "inventoryItemId")
             VALUES ($1, $2, $3, 1, 'pcs', false, $4)`,
            [`${id}-row`, listId, name, id],
          );
        }
      });

      await page.goto("/dashboard/budget?tab=insights&prices=1");
      const main = page.getByRole("main");
      await expect(main.getByText(t.basketNote)).toBeVisible();
      await expect(main.getByText(t.perKilo).first()).toBeVisible();

      // 0.5 kg and 2 pcs: 30 + 30 at A, 40 + 40 at B.
      const rowOf = (store: string) => main.locator("div").filter({ has: page.getByText(store, { exact: true }) }).last();
      await expect(rowOf(storeA)).toContainText(/60[.,]00/);
      await expect(rowOf(storeB)).toContainText(/80[.,]00/);
      await expectNoHorizontalOverflow(page);
    });
  });
}
