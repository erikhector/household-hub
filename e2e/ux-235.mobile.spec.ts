import { expect, test, type Locator, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { E2E_WORKER } from "./seed-data";
import { dismissCookieNotice, expectHydrated, expectTouchTargets, gotoRevealed, LOCALES } from "./ui";

// UX-235: on Android the keyboard shrinks the page, and the Next up dock,
// fixed to its bottom, used to land on the price field or the add line being
// typed in. It steps aside while a field on the page has focus and is back
// afterwards. Chromium has no on-screen keyboard, so taking its height off
// the viewport stands in for one, which is what `resizes-content` does.
// Screenshots for a look at the layout, as smoke.spec.ts does.
const shots = process.env.E2E_SCREENSHOT_DIR;
// `keyboard` is what one takes off the height, `dockRows` how many items the
// dock shows. Held sideways a phone is wider than `sm`, so the dock is the
// desktop layout's sticky one, and a short screen gets one item in it.
const SIZES = [
  { width: 412, height: 839, keyboard: 290, dockRows: 3 },
  { width: 320, height: 568, keyboard: 290, dockRows: 3 },
  { width: 863, height: 393, keyboard: 200, dockRows: 1 },
  { width: 740, height: 360, keyboard: 190, dockRows: 1 },
];

const T = {
  en: {
    dock: "Next up",
    more: "More actions for",
    addPrice: "Add price",
    price: "Estimated price for",
    edit: "Edit estimated price for",
    save: "Save price",
    cancel: "Cancel editing price",
    invalid: "Enter a valid price",
    add: "Add to the list",
    intoCart: /, into the cart$/,
  },
  sv: {
    dock: "Näst på tur",
    more: "Fler åtgärder för",
    addPrice: "Lägg till pris",
    price: "Uppskattat pris för",
    edit: "Redigera uppskattat pris för",
    save: "Spara pris",
    cancel: "Avbryt prisredigering",
    invalid: "Ange ett giltigt pris",
    add: "Lägg till på listan",
    intoCart: /, i vagnen$/,
  },
};

// A list long enough to scroll, its rows linked so the price is behind the
// row's ⋯, plus one inventory item that isn't on it for the add line to
// suggest. The name takes three lines at 320 px.
async function seedList(tag: string) {
  const listId = uniqueId("e2e-ux235-list");
  const names = Array.from({ length: 8 }, (_, i) => `Row${"abcdefgh"[i]} ${tag}`);
  const suggested = `Zucchini ${tag}`;
  await withDb(async (client) => {
    await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      listId,
      E2E_HOUSEHOLD.id,
      `Groceries for the long weekend at the summer cottage ${tag}`,
    ]);
    for (const [i, name] of [...names, suggested].entries()) {
      const inventoryId = uniqueId("e2e-ux235-inv");
      await client.query(
        `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "updatedAt")
         VALUES ($1, $2, $3, $4, 0, 'pcs', now())`,
        [inventoryId, E2E_HOUSEHOLD.id, name, `Aisle ${tag}`],
      );
      if (name === suggested) continue;
      await client.query(
        `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, unit, purchased, "inventoryItemId", "createdAt")
         VALUES ($1, $2, $3, 'pcs', false, $4, now() + $5 * interval '1 second')`,
        [uniqueId("e2e-ux235-item"), listId, name, inventoryId, i],
      );
    }
  });
  return { path: `/dashboard/shopping-list/${listId}`, names, suggested };
}

test.afterAll(async () => {
  await withDb(async (client) => {
    for (const table of ["ShoppingList", "InventoryItem"]) {
      await client.query(`DELETE FROM "${table}" WHERE id LIKE $1 AND "householdId" = $2`, [
        `e2e-ux235-%-w${E2E_WORKER}-%`,
        E2E_HOUSEHOLD.id,
      ]);
    }
  });
});

const setKeyboard = (page: Page, size: (typeof SIZES)[number], open: boolean) =>
  page.setViewportSize({ width: size.width, height: size.height - (open ? size.keyboard : 0) });

// Nothing lies over `target`, at its middle (where a finger lands) or its
// top and bottom edges (so a field's text isn't half behind a sticky bar).
async function expectOnTop(target: Locator, what: string) {
  await expect
    .poll(
      () =>
        target.evaluate((el) => {
          const box = el.getBoundingClientRect();
          for (const y of [box.y + box.height / 2, box.y + 2, box.bottom - 2]) {
            const hit = document.elementFromPoint(box.x + box.width / 2, y);
            if (!el.contains(hit)) return `covered by ${hit?.outerHTML.slice(0, 120) ?? "nothing (off screen)"}`;
          }
          return "on top";
        }),
      { message: what },
    )
    .toBe("on top");
}

// A real tap at the target's middle, once. Playwright's click() would wait
// for whatever covers it to go away, which is what's being tested.
async function tapMiddle(page: Page, target: Locator) {
  const box = (await target.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

/** Opens the price editor from the row's ⋯, once the menu has stopped moving:
 * click() on an item that is still zooming in retries by scrolling it to the
 * screen's bottom edge, which flips the menu above its row and the click
 * lands on nothing. */
async function tapAddPrice(page: Page, t: (typeof T)["en" | "sv"], name: string) {
  const more = page.getByRole("button", { name: `${t.more} ${name}` });
  await expectHydrated(more);
  await more.click();
  const item = page.getByRole("menuitem", { name: t.addPrice });
  await expect(item).toBeVisible();
  await page.getByRole("menu").evaluate((menu) => Promise.all(menu.getAnimations().map((animation) => animation.finished)));
  await item.click();
}

for (const locale of LOCALES) {
  for (const size of SIZES) {
    test.describe(`typing on a shopping list (${locale}, ${size.width} px)`, () => {
      test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE, viewport: { width: size.width, height: size.height } });
      test.beforeEach(async ({ context, baseURL }) => {
        await dismissCookieNotice(context, baseURL!);
      });
      const t = T[locale];

      for (const which of ["first", "last"] as const) {
        test(`the ${which} row's price can be seen, saved and cancelled over the keyboard`, async ({ page }) => {
          const { path, names } = await seedList(uniqueTag());
          const name = which === "first" ? names[0] : names[names.length - 1];
          await gotoRevealed(page, path);
          const dock = page.getByRole("region", { name: t.dock });
          const dockRows = dock.getByRole("button", { name: t.intoCart });
          await expect(dockRows).toHaveCount(size.dockRows);

          const input = page.getByRole("textbox", { name: `${t.price} ${name}` });
          const openEditor = async () => {
            await tapAddPrice(page, t, name);
            await expect(input).toBeFocused();
            await expect(dock).toBeHidden();
            await setKeyboard(page, size, true);
          };
          const save = page.getByRole("button", { name: t.save });
          const cancel = page.getByRole("button", { name: t.cancel });

          await openEditor();
          await expectOnTop(input, "the price field");
          await expectOnTop(save, "✓");
          await expectOnTop(cancel, "✕");
          // The row's ⋯ menu shrinks while it fades out, and its 44 px items
          // read 42-43 px if they're measured before it's gone.
          await expect(page.getByRole("menuitem")).toHaveCount(0);
          await expectTouchTargets(page);
          if (shots) await page.screenshot({ path: `${shots}/ux235-${locale}-${size.width}-${which}-price.png` });

          // ✕ lands on the first tap, and the dock is back.
          await tapMiddle(page, cancel);
          await expect(input).toHaveCount(0);
          await expect(dockRows.first()).toBeVisible();
          await setKeyboard(page, size, false);
          await expect(dockRows).toHaveCount(size.dockRows);

          // A refused price keeps its field and message in the clear.
          await openEditor();
          await input.fill("-1");
          await expectOnTop(save, "✓");
          await tapMiddle(page, save);
          await expectOnTop(page.getByRole("main").getByText(t.invalid), "the error message");
          await expectOnTop(input, "the price field with its error");
          await expect(input).toBeFocused();
          await expect(dock).toBeHidden();

          // So does ✓: the price is saved, and the dock is back with its rows.
          await input.fill("12");
          await expectOnTop(save, "✓");
          await tapMiddle(page, save);
          const price = page.getByRole("button", { name: `${t.edit} ${name}` });
          await expect(price).toContainText("12");
          await setKeyboard(page, size, false);
          await expect(dockRows).toHaveCount(size.dockRows);
          await expect(dockRows.first()).toBeVisible();
          // The shopper's own shown/hidden choice wasn't used for it.
          expect(await page.evaluate(() => localStorage.getItem("shopping.nextUpDock"))).toBeNull();
          await page.reload();
          await expect(price).toContainText("12");
        });
      }

      test("the add line and its first suggestion are in the clear over the keyboard", async ({ page }) => {
        const { path, suggested } = await seedList(uniqueTag());
        await gotoRevealed(page, path);
        const dock = page.getByRole("region", { name: t.dock });
        await expect(dock).toBeVisible();
        const add = page.getByRole("combobox", { name: t.add });
        await expectHydrated(add);
        await add.focus();
        await expect(dock).toBeHidden();
        await setKeyboard(page, size, true);
        await add.pressSequentially(suggested.slice(0, 12));
        const option = page.getByRole("option", { name: suggested });
        await expectOnTop(add, "the add line");
        await expectOnTop(option, "the first suggestion");
        if (shots) await page.screenshot({ path: `${shots}/ux235-${locale}-${size.width}-add.png` });

        await tapMiddle(page, option);
        await expect(page.getByRole("checkbox", { name: new RegExp(`^${suggested}`) })).toBeVisible();
        // The line keeps focus for the next item, so the dock stays away...
        await expect(add).toBeFocused();
        await expect(dock).toBeHidden();
        // ...until the keyboard is put away, with or without a blur
        // (Android's Back leaves the field focused).
        await setKeyboard(page, size, false);
        await expect(dock.getByRole("button", { name: t.intoCart }).first()).toBeVisible();
        // From sm (640 px) the add line isn't sticky, so there it scrolls off
        // with the page when the row just added is brought into view.
        if (size.width < 640) await expectOnTop(add, "the add line without the keyboard");
      });
    });
  }
}

// Some keyboards slide in over several resizes, or grow once they're up (a
// suggestion strip). The field has to stay clear of the last step, not only
// of the first one that is big enough to be a keyboard.
test.describe("a keyboard that opens in steps", () => {
  test.beforeEach(async ({ context, baseURL }) => {
    await dismissCookieNotice(context, baseURL!);
  });
  const t = T.en;

  for (const { width, heights } of [
    { width: 412, heights: [839, 739, 639, 549] },
    { width: 320, heights: [568, 468, 368, 278] },
    { width: 320, heights: [568, 318, 278] },
  ]) {
    test(`the price stays in view (${width} px wide, ${heights.join(" to ")})`, async ({ page }) => {
      const { path, names } = await seedList(uniqueTag());
      await page.setViewportSize({ width, height: heights[0] });
      await gotoRevealed(page, path);
      for (const name of [names[0], names[3], names[7]]) {
        await tapAddPrice(page, t, name);
        const input = page.getByRole("textbox", { name: `${t.price} ${name}` });
        await expect(input).toBeFocused();
        for (const height of heights.slice(1)) {
          await page.setViewportSize({ width, height });
          // Two frames, so the page has seen this step before the next one.
          await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        }
        await expectOnTop(input, `the price field of ${name}`);
        await expectOnTop(page.getByRole("button", { name: t.save }), `✓ of ${name}`);
        const cancel = page.getByRole("button", { name: t.cancel });
        await expectOnTop(cancel, `✕ of ${name}`);
        await tapMiddle(page, cancel);
        await expect(input).toHaveCount(0);
        await page.setViewportSize({ width, height: heights[0] });
      }
    });
  }
});

// A save on a bad connection can fail seconds after ✓, when the shopper is
// already typing the next item. The rest of the word used to go into the
// price. The service worker is blocked so the save can't slip past
// page.route().
test.describe("a price save that fails late", () => {
  test.use({ serviceWorkers: "block" });
  test.beforeEach(async ({ context, baseURL }) => {
    await dismissCookieNotice(context, baseURL!);
  });
  const t = T.en;

  /** Taps ✓ on a price of 12 for `name` with the save held, and returns what
   * makes it fail and waits until the row has dealt with that. */
  async function saveHeld(page: Page, path: string, name: string) {
    let fail!: () => void;
    const gate = new Promise<void>((resolve) => (fail = resolve));
    let held = 0;
    await page.route(
      (url) => url.pathname === path,
      async (route) => {
        const request = route.request();
        if (request.method() !== "POST" || !("next-action" in request.headers())) return route.fallback();
        held++;
        await gate;
        await route.abort("connectionfailed");
      },
    );
    const input = page.getByRole("textbox", { name: `${t.price} ${name}` });
    await input.fill("12");
    await tapMiddle(page, page.getByRole("button", { name: t.save }));
    await expect.poll(() => held).toBe(1);
    await expect(input).toBeDisabled();
    return async () => {
      fail();
      await expect(page.getByRole("main").getByText(en.shoppingList.saveFailedToast)).toBeAttached();
      await expect(input).toBeEnabled();
      // Two frames, so a focus or scroll that follows the failure has happened.
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    };
  }

  // Upright the add line is sticky. Held sideways it isn't, so there showing
  // the last row's message would scroll it off the screen.
  for (const size of [SIZES[0], SIZES[2]]) {
    test(`leaves the add line alone while it's typed in (${size.width} px)`, async ({ page }) => {
      const { path, names } = await seedList(uniqueTag());
      const name = names[names.length - 1];
      await page.setViewportSize({ width: size.width, height: size.height });
      await gotoRevealed(page, path);
      await tapAddPrice(page, t, name);
      const price = page.getByRole("textbox", { name: `${t.price} ${name}` });
      await expect(price).toBeFocused();
      await setKeyboard(page, size, true);
      await expectOnTop(page.getByRole("button", { name: t.save }), "✓");
      const failSave = await saveHeld(page, path, name);

      const add = page.getByRole("combobox", { name: t.add });
      await add.tap();
      await expect(add).toBeFocused();
      await page.keyboard.type("mil");
      await failSave();
      await page.keyboard.type("34");

      await expect(add).toHaveValue("mil34");
      await expect(add).toBeFocused();
      await expect(price).toHaveValue("12");
      await expectOnTop(add, "the add line");
    });
  }

  test("goes back to the price when nothing else is typed in", async ({ page }) => {
    const { path, names } = await seedList(uniqueTag());
    await gotoRevealed(page, path);
    await tapAddPrice(page, t, names[0]);
    const price = page.getByRole("textbox", { name: `${t.price} ${names[0]}` });
    await expect(price).toBeFocused();
    await setKeyboard(page, SIZES[0], true);
    await expectOnTop(page.getByRole("button", { name: t.save }), "✓");
    const failSave = await saveHeld(page, path, names[0]);
    await failSave();
    await expect(price).toBeFocused();
    await expect(price).toHaveValue("12");
    await expect(page.getByRole("region", { name: t.dock })).toBeHidden();
    await expectOnTop(page.getByRole("main").getByText(en.shoppingList.saveFailedToast), "the error message");
  });
});
