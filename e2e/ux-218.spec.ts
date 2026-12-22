import { expect, test, type Locator, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { unique, uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { E2E_WORKER } from "./seed-data";
import { dismissCookieNotice, expectHydrated, holdServerActions } from "./ui";

// UX-218: ticking an item makes the rows below it glide up, and a press on
// one of those rows used to be released somewhere else: a mouse ticked
// nothing, a finger ticked the row that had slid in under it. The list now
// holds its glides still while it's pressed (use-flip-list.ts). These tests
// press where the row is drawn at that moment, unlike Playwright's click(),
// which first waits for a row to be still.
test.use({ serviceWorkers: "block" });

const HOLD_MS = 80;
const LIST_PREFIX = "e2e-ux218-list";

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

test.afterAll(async () => {
  await withDb((client) =>
    client.query(`DELETE FROM "ShoppingList" WHERE id LIKE $1 AND "householdId" = $2`, [
      `${LIST_PREFIX}-w${E2E_WORKER}-%`,
      E2E_HOUSEHOLD.id,
    ]),
  );
});

/** Opens a list of these items, in this order, all in the "Other" aisle. */
async function openList(page: Page, items = ["Qux", "Zap", "Yak", "Vim"]) {
  const t = uniqueTag();
  const names = items.map((name) => `${name} ${t}`);
  const listId = uniqueId(LIST_PREFIX);
  await withDb(async (client) => {
    await client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
      listId,
      E2E_HOUSEHOLD.id,
      `Glide ${t}`,
    ]);
    for (const [i, name] of names.entries()) {
      await client.query(
        `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, "createdAt") VALUES ($1, $2, $3, now() + $4 * interval '1 second')`,
        [uniqueId("e2e-ux218-item"), listId, name, i],
      );
    }
  });
  await page.goto(`/dashboard/shopping-list/${listId}`);
  const boxes = names.map((name) => page.getByRole("checkbox", { name: new RegExp(`^${name}\\b`) }));
  for (const box of boxes) await expectHydrated(box);
  return boxes;
}

type Press = { down: (x: number, y: number) => Promise<unknown>; up: () => Promise<unknown> };

const mouse = (page: Page): Press => ({
  down: async (x, y) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
  },
  up: () => page.mouse.up(),
});

async function touch(page: Page): Promise<Press> {
  const cdp = await page.context().newCDPSession(page);
  return {
    down: (x, y) => cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }),
    up: () => cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }),
  };
}

/** Stops the rows in the first frame that draws `box`'s row gliding, returns
 * the box's centre there, and lets them glide on the moment a press lands.
 * A press sent from here arrives some 10-50 ms after it's asked for, by when
 * a moving row is elsewhere and the press would rightly be another row's; a
 * finger lands on what it sees. `landed` tells whether it hit this row (on a
 * loaded run the list can change again first, and end the glide). */
async function stopAtGlideStart(box: Locator) {
  const row = await box.evaluateHandle((el) => el.closest<HTMLElement>("[data-flip-key]")!);
  const at = await row.evaluate(async (el) => {
    const gliding = () => el.getAnimations().some((animation) => animation.id === "flip-move" && animation.playState === "running");
    const giveUp = performance.now() + 20_000;
    while (!gliding()) {
      if (performance.now() > giveUp) throw new Error("the row never glided");
      await new Promise(requestAnimationFrame);
    }
    const glides = document.getAnimations().filter((animation) => animation.id === "flip-move" && animation.playState === "running");
    for (const glide of glides) glide.pause();
    // On the window, so it runs before the app's own listener.
    window.addEventListener(
      "pointerdown",
      (event) => {
        for (const glide of glides) if (glide.playState === "paused") glide.play();
        el.dataset.pressLanded = String(gliding() && el.contains(event.target as Node));
      },
      { capture: true, once: true },
    );
    const { left, top, width, height } = el.querySelector('[role="checkbox"], input')!.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  });
  return { ...at, landed: () => row.evaluate((el) => el.dataset.pressLanded === "true") };
}

/** Only `ticked` are in the cart; the others are still to buy. */
async function expectInCart(page: Page, boxes: Locator[], ticked: Locator[]) {
  const cart = page.getByRole("button", { name: /^In the cart/ });
  await expect(cart).toContainText(String(ticked.length));
  await cart.click();
  const inCart = page.locator("#in-the-cart");
  await expect(inCart.getByRole("checkbox")).toHaveCount(ticked.length);
  for (const box of boxes) {
    if (ticked.includes(box)) await expect(box).toBeChecked();
    else await expect(box).not.toBeChecked();
  }
}

async function pressAsGlideStarts(page: Page, press: Press) {
  // A press that came too late for the glide says nothing about it: again,
  // on a new list. One that lands is held to its result, once.
  for (let attempt = 0; attempt < 5; attempt++) {
    const boxes = await openList(page);
    const [first, second] = boxes;
    // The list also changes when a save answers, which ends the glide: hold
    // the saves until the press is over.
    const held = await holdServerActions(page, new URL(page.url()).pathname);
    const stopped = stopAtGlideStart(second);
    await first.click();
    const { x, y, landed } = await stopped;
    await press.down(x, y);
    await page.waitForTimeout(HOLD_MS);
    await press.up();
    if (!(await landed())) {
      held.release();
      continue;
    }
    await expectInCart(page, boxes, [first, second]);
    held.release();
    await expect.poll(held.answered).toBe(2);
    return;
  }
  throw new Error("no press landed on the row while it glided");
}

const centre = (box: Locator) =>
  box.evaluate((el) => {
    const { left, top, width, height } = el.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  });

/** The press is already down when the ticked row leaves, and stays down past
 * the list's next change (that row's drop-out ending), so the rows have to
 * be held through both and then still glide home. */
async function pressBeforeGlide(page: Page, press: Press) {
  const boxes = await openList(page);
  const [first, second, third] = boxes;
  const pressedAt = await centre(second);
  const thirdAt = await centre(third);
  // One step in the page, so the press lands inside the 200 ms the ticked
  // box fills for, before any row moves.
  await first.evaluate((el: HTMLElement) => el.click());
  await press.down(pressedAt.x, pressedAt.y);
  await expect(first).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(await centre(second), "the pressed row stays under the press").toEqual(pressedAt);
  await press.up();
  // Let go, the list moves on: the third row ends up two rows higher, where
  // the first one was.
  await expect.poll(async () => (await centre(third)).y).toBeLessThan(pressedAt.y);
  expect(thirdAt.y).toBeGreaterThan(pressedAt.y);
  await expectInCart(page, boxes, [first, second]);
}

/** Where an element is laid out: without the 8 px its entrance rises from. */
const laidOut = (locator: Locator) =>
  locator.evaluate((el) => {
    const { top, bottom } = el.getBoundingClientRect();
    const risenFrom = Number.parseFloat(getComputedStyle(el).translate.split(" ")[1] ?? "0");
    return { top: top - risenFrom, bottom: bottom - risenFrom };
  });

/** Presses the last of two rows as the first is ticked, and returns once
 * "In the cart" has entered below it, with the press still down. `y` is where
 * it's pressed: low on the checkbox, since on a phone the button lands from
 * the checkbox's middle down. */
async function pressLastRowOnFirstTick(page: Page, press: Press, [first, last]: Locator[]) {
  const { x, y } = await last.evaluate((el) => {
    const { left, bottom, width } = el.getBoundingClientRect();
    return { x: left + width / 2, y: bottom - 2 };
  });
  const cart = page.getByRole("button", { name: new RegExp(`^${en.shoppingList.shoppingMode.inCart}`) });
  await expect(cart).toHaveCount(0);
  await first.evaluate((el: HTMLElement) => el.click());
  await press.down(x, y);
  await cart.waitFor({ state: "attached", timeout: 20_000 });
  return { cart, y };
}

async function pressUnderEnteringCart(page: Page, press: Press) {
  const boxes = await openList(page, ["Qux", "Zap"]);
  const { cart, y } = await pressLastRowOnFirstTick(page, press, boxes);
  // Released before the button's 200 ms entrance ends.
  await page.waitForTimeout(120);
  const button = await laidOut(cart);
  expect(button.top, "the button lands over the pressed checkbox").toBeLessThan(y);
  expect(button.bottom).toBeGreaterThan(y);
  await press.up();
  // Both ticked is a finished list. A press that opened the cart instead, or
  // did nothing, leaves one to buy.
  await expect(page.getByRole("main").getByText(en.shoppingList.clearedTitle, { exact: true })).toBeVisible();
}

/** Another member's item comes with the first tick's save, into the place the
 * pressed row is still drawn at, and the list changes again after that. */
async function pressUnderEnteringRow(page: Page, press: Press) {
  const boxes = await openList(page, ["Qux", "Zap"]);
  const path = new URL(page.url()).pathname;
  const added = unique("Yak");
  await withDb((client) =>
    client.query(
      `INSERT INTO "ShoppingListItem" (id, "shoppingListId", name, "createdAt") VALUES ($1, $2, $3, now() + interval '1 minute')`,
      [uniqueId("e2e-ux218-item"), path.split("/").pop(), added],
    ),
  );
  const { y } = await pressLastRowOnFirstTick(page, press, boxes);
  const newBox = page.getByRole("checkbox", { name: new RegExp(`^${added}\\b`) });
  await newBox.waitFor({ state: "attached", timeout: 20_000 });
  // Past the ticked row's drop-out and the new row's own entrance.
  await page.waitForTimeout(400);
  const newRow = await laidOut(page.locator("[data-flip-key]").filter({ has: newBox }).last());
  expect(newRow.top, "the new row lands over the pressed checkbox").toBeLessThan(y);
  expect(newRow.bottom).toBeGreaterThan(y);
  await press.up();
  await expectInCart(page, [...boxes, newBox], boxes);
}

test("a mouse press on a gliding row ticks that row", async ({ page }) => {
  await pressAsGlideStarts(page, mouse(page));
});

test("a mouse press held while the rows start to move ticks the row it started on", async ({ page }) => {
  await pressBeforeGlide(page, mouse(page));
});

test("a touch on a gliding row ticks that row", async ({ page, hasTouch }) => {
  test.skip(!hasTouch, "touch is a phone's input");
  await pressAsGlideStarts(page, await touch(page));
});

test("a touch held while the rows start to move ticks the row it started on", async ({ page, hasTouch }) => {
  test.skip(!hasTouch, "touch is a phone's input");
  await pressBeforeGlide(page, await touch(page));
});

test('a mouse press on the last row ticks it as "In the cart" enters over it', async ({ page }) => {
  await pressUnderEnteringCart(page, mouse(page));
});

test("a mouse press held while a new row enters over it ticks the row it started on", async ({ page }) => {
  await pressUnderEnteringRow(page, mouse(page));
});

test('a touch on the last row ticks it as "In the cart" enters over it', async ({ page, hasTouch }) => {
  test.skip(!hasTouch, "touch is a phone's input");
  await pressUnderEnteringCart(page, await touch(page));
});

test("a touch held while a new row enters over it ticks the row it started on", async ({ page, hasTouch }) => {
  test.skip(!hasTouch, "touch is a phone's input");
  await pressUnderEnteringRow(page, await touch(page));
});
