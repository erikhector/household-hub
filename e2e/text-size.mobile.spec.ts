import { expect, test, type Locator, type Page } from "@playwright/test";
import bcrypt from "bcryptjs";
import type { Client } from "pg";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format } from "@/lib/i18n/format";
import { hashToken } from "@/lib/token-hash";
import { DASHBOARD_ROUTES, PUBLIC_ROUTES, type UiRoute } from "./routes";
import { E2E_HOUSEHOLD, E2E_USER, E2E_USER_SV, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { budgetTag, insertHouseholdCategory, todayUtc } from "./budget-seed";
import { mondayOf, unique, uniqueId, withDb } from "./db";
import { E2E_PASSWORD, E2E_SHOPPING_LIST, E2E_WORKER } from "./seed-data";
import {
  cutOff,
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectTargetsApart,
  gotoRevealed,
  LOCALES,
  setLocaleCookie,
} from "./ui";

// UX-9: with the root font-size at 200% (Android "Font size", iOS Larger
// Text in the installed app) every rem-sized control doubles while the
// phone stays 412 px wide, so anything built from fixed-width siblings or
// `nowrap` buttons scrolled sideways. Swedish is checked too, its words
// are longer.
test.skip(({ isMobile }) => !isMobile, "text size is a phone setting");

// UX-150: at 200% the bottom bar's labels used to break inside a word
// ("Overvi/ew") and the floating primary action slid under the taller bar.
// A label now stays on one line (truncated, never split), and whatever floats
// above the bar clears the bar's real, measured box.
async function expectBottomBarHolds(page: Page) {
  const nav = page.locator("nav.fixed.bottom-0");
  await expect(nav).toBeVisible();
  const labels = await nav.evaluate((el) =>
    [...el.querySelectorAll<HTMLElement>("a > span:last-child, button > span:last-child")].map((span) => ({
      text: (span.textContent ?? "").trim(),
      lines: Math.round(span.getBoundingClientRect().height / parseFloat(getComputedStyle(span).lineHeight)),
      hyphens: getComputedStyle(span).hyphens,
      wrap: getComputedStyle(span).overflowWrap,
    })),
  );
  expect(labels.length).toBeGreaterThanOrEqual(5);
  for (const label of labels) {
    expect(label.lines, `"${label.text}" wraps`).toBe(1);
    expect(label.hyphens, `"${label.text}" hyphenates`).toBe("manual");
    expect(label.wrap, `"${label.text}" breaks anywhere`).toBe("normal");
  }
  const navBox = (await nav.boundingBox())!;
  const floating = page.locator("[data-primary-action]");
  for (const box of await Promise.all((await floating.all()).map((el) => el.boundingBox()))) {
    if (!box) continue;
    expect(box.y + box.height, "floating action sits above the bar").toBeLessThanOrEqual(navBox.y + 0.5);
  }
}

async function expectSurvivesDoubleText(page: Page, route: UiRoute) {
  await page.goto(route.path);
  // After navigation so it survives hydration; the app sizes everything in
  // rem, so one rule on the root is the whole setting.
  await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
  await page.waitForLoadState("networkidle");
  await expectNoHorizontalOverflow(page);
  // A button that wraps its label must grow with it: Button's `max-sm:h-11`
  // beats a bare `h-auto`, which left wrapped text spilling out of a 44 px
  // box. Same rule everywhere, so every visible button is checked.
  const clipped = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-slot="button"]')]
      .filter((el) => el.getBoundingClientRect().width > 0 && el.scrollHeight > el.clientHeight + 1)
      .map((el) => `${(el.textContent ?? "").trim().slice(0, 40)} (${el.scrollHeight}px > ${el.clientHeight}px)`),
  );
  expect(clipped, "buttons whose wrapped text overflows their box").toEqual([]);
  if (route.path.startsWith("/dashboard")) await expectBottomBarHolds(page);
}

for (const locale of LOCALES) {
  test.describe(`dashboard at 200% text (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
    });
    for (const route of DASHBOARD_ROUTES) {
      test(`${route.pattern} has no sideways scroll`, async ({ page }) => {
        await expectSurvivesDoubleText(page, route);
      });
    }
  });

  test.describe(`empty meal week at 200% text (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    test("the first-dinner button clears the bottom bar", async ({ page, context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      // A far-future week nobody plans in, so it is empty for every run.
      await page.goto("/dashboard/meal-planning?week=2032-03-02");
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await page.waitForLoadState("networkidle");
      const first = page.locator("main button[aria-haspopup='dialog']").first();
      await first.scrollIntoViewIfNeeded();
      const [box, navBox] = await Promise.all([first.boundingBox(), page.locator("nav.fixed.bottom-0").boundingBox()]);
      expect(box!.y + box!.height).toBeLessThanOrEqual(navBox!.y + 0.5);
      await expectBottomBarHolds(page);
    });
  });

  // UX-149: the week switcher's arrows used to shrink under the label and
  // draw on top of it, with the date cut off at the left edge. UX-221: they
  // then grew to 88 px (the Button base's min width is in rem) and pushed
  // "Next week" under the ⋯ button, so a tap on it opened the ⋯ menu.
  test.describe(`meal planner week switcher at 200% text (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    const names =
      locale === "sv"
        ? { previous: "Föregående vecka", next: "Nästa vecka", more: "Fler planeringsåtgärder", choose: /^Välj vecka/ }
        : { previous: "Previous week", next: "Next week", more: "More planner actions", choose: /^Choose week/ };

    // Today's week, and one across New Year with "This week" under its name:
    // the longest label the switcher shows.
    for (const [what, path] of [
      ["this week", "/dashboard/meal-planning"],
      ["a week across New Year", "/dashboard/meal-planning?week=2032-12-27"],
    ]) {
      test(`arrows, label and ⋯ keep apart and Next week works (${what})`, async ({ page, context, baseURL }) => {
        await dismissCookieNotice(context, baseURL!);
        await page.goto(path);
        await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
        await page.waitForLoadState("networkidle");
        await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
        const main = page.getByRole("main");
        const next = main.getByRole("link", { name: names.next });
        // GAP-85: the week label is the "Choose week" button.
        const label = main.getByRole("button", { name: names.choose });
        const controls = {
          "previous week": main.getByRole("link", { name: names.previous }),
          "the week label": label,
          "next week": next,
          "the ⋯ button": main.getByRole("button", { name: names.more }),
        };
        const measure = () =>
          Promise.all(Object.entries(controls).map(async ([name, el]) => ({ name, ...(await el.boundingBox())! })));
        const viewport = page.viewportSize()!;
        // At this size the page title fills most of the first screen.
        await label.evaluate((el) => el.scrollIntoView({ block: "center" }));
        // Buttons animate their size, so poll until the row has settled.
        await expect
          .poll(
            async () => {
              const boxes = await measure();
              const problems: string[] = [];
              for (const [i, a] of boxes.entries()) {
                if (a.width < 44 || a.height < 44) problems.push(`${a.name} is ${a.width}x${a.height}`);
                if (a.x < 0 || a.x + a.width > viewport.width || a.y < 0 || a.y + a.height > viewport.height)
                  problems.push(`${a.name} is outside the viewport`);
                for (const b of boxes.slice(i + 1)) {
                  const apart =
                    a.x + a.width <= b.x + 0.5 ||
                    b.x + b.width <= a.x + 0.5 ||
                    a.y + a.height <= b.y + 0.5 ||
                    b.y + b.height <= a.y + 0.5;
                  if (!apart) problems.push(`${a.name} and ${b.name} intersect`);
                }
              }
              return problems;
            },
            { timeout: 20_000 },
          )
          .toEqual([]);
        expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth + 1), "label text is cut off").toBe(false);

        const nextWeek = new URL((await next.getAttribute("href"))!, baseURL).searchParams.get("week")!;
        const shown = (await label.textContent())!;
        await next.tap();
        await expect(page).toHaveURL(new RegExp(`week=${nextWeek}$`), { timeout: 20_000 });
        await expect(label).not.toHaveText(shown, { timeout: 20_000 });
      });
    }
  });

  // The week-picks tray's header ("Picked for this week", its count and
  // "Pick meals") was a non-wrapping row, so in Swedish the button pushed
  // the page sideways once the tray held a pick. The route sweep above only
  // sees whatever this week happens to hold, so this seeds a pick into a
  // far-future week of its own (one per locale, both in the worker's
  // household).
  test.describe(`meal week with picks at 200% text (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    const week = locale === "sv" ? "2032-08-09" : "2032-08-02";
    const dropWeek = (client: Client) =>
      // The plan's picks go with it.
      client.query(`DELETE FROM "MealPlan" WHERE "householdId" = $1 AND "weekStartDate" = $2::date`, [
        E2E_HOUSEHOLD.id,
        week,
      ]);
    test.afterEach(async () => {
      await withDb(dropWeek);
    });
    test("the tray header has no sideways scroll", async ({ page, context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      await withDb(async (client) => {
        await dropWeek(client);
        const plan = await client.query<{ id: string }>(
          `INSERT INTO "MealPlan" (id, "householdId", "weekStartDate") VALUES ($1, $2, $3) RETURNING id`,
          [`e2e-plan-text-size-${E2E_WORKER}-${locale}`, E2E_HOUSEHOLD.id, week],
        );
        await client.query(
          `INSERT INTO "MealPlanPick" (id, "mealPlanId", "freeformName", portions) VALUES ($1, $2, $3, 4)`,
          [`e2e-pick-text-size-${E2E_WORKER}-${locale}`, plan.rows[0].id, `Lasagne ${E2E_WORKER}`],
        );
      });
      await page.goto(`/dashboard/meal-planning?week=${week}`);
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await page.waitForLoadState("networkidle");
      await expect(page.getByRole("region", { name: locale === "sv" ? /Veckans val/ : /Picked for this week/ })).toBeVisible();
      await expectNoHorizontalOverflow(page);
    });
  });

  // Home's "Add to list" sits in the Shopping & pantry card's header. A
  // Card clips its overflow, so a button pushed past the card's edge is cut
  // off without scrolling the page, and the route sweep above can't see it:
  // this checks every Home button stays inside its own card.
  test.describe(`Home card buttons at 200% text (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    test("stay inside their card", async ({ page, context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      await page.goto("/dashboard");
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await page.waitForLoadState("networkidle");
      await expect(
        page.getByRole("main").getByRole("button", { name: locale === "sv" ? "Lägg till på listan" : "Add to list" }),
      ).toBeVisible();
      const clipped = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('main [data-slot="card"] [data-slot="button"]')]
          .filter((el) => el.getBoundingClientRect().width > 0)
          .filter((el) => {
            const b = el.getBoundingClientRect();
            const c = el.closest<HTMLElement>('[data-slot="card"]')!.getBoundingClientRect();
            return b.left < c.left - 0.5 || b.right > c.right + 0.5;
          })
          .map((el) => (el.textContent ?? "").trim()),
      );
      expect(clipped, "buttons cut off at their card's edge").toEqual([]);
    });
  });

  // UX-226: the seed has no notifications and nothing planned for tonight,
  // so the route sweep above passed while a notification's message was 21 px
  // wide beside its time ("T a.") and Home's "Missing …" line ran out of its
  // card, which clips it instead of scrolling the page.
  test.describe(`notifications and Home's warnings at 200% text and at 320 px (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    const words =
      locale === "sv"
        ? {
            item: "Extra jungfruolivolja från Kalamata",
            out: "Extra jungfruolivolja från Kalamata har tagit slut",
            missing: /^Saknar Basmatiris, /,
            restock: "1 är slut, 1 börjar ta slut",
          }
        : {
            item: "Extra virgin olive oil from Kalamata",
            out: "Extra virgin olive oil from Kalamata is out of stock",
            missing: /^Missing Basmatiris, /,
            restock: "1 out of stock, 1 running low",
          };
    let householdId: string;

    // Its own household, made the active one: the worker's shared one holds
    // whatever dinners and stock earlier specs left.
    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      householdId = uniqueId("e2e-ux226-household");
      await context.addCookies([{ name: "active_household", value: householdId, url: baseURL! }]);
      const today = todayUtc();
      const [itemId, planId] = [uniqueId("e2e-ux226-item"), uniqueId("e2e-ux226-plan")];
      await withDb(async (client) => {
        await client.query(`INSERT INTO "Household" (id, name) VALUES ($1, 'Text size')`, [householdId]);
        await client.query(
          `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'OWNER')`,
          [uniqueId("e2e-ux226-member"), householdId, (locale === "sv" ? E2E_USER_SV : E2E_USER).id],
        );
        // One item out and one running low, so the card names both.
        await client.query(
          `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "lowStockThreshold", "everStocked", "updatedAt")
           VALUES ($1, $3, $4, 'Pantry', 0, 'pcs', 1, true, now()), ($2, $3, 'Salt', 'Pantry', 1, 'pcs', 2, true, now())`,
          [itemId, uniqueId("e2e-ux226-low"), householdId, words.item],
        );
        await client.query(
          `INSERT INTO "Notification" (id, "householdId", kind, "inventoryItemId") VALUES ($1, $2, 'OUT_OF_STOCK', $3)`,
          [uniqueId("e2e-ux226-out"), householdId, itemId],
        );
        await client.query(`INSERT INTO "MealPlan" (id, "householdId", "weekStartDate") VALUES ($1, $2, $3)`, [
          planId,
          householdId,
          mondayOf(today),
        ]);
        await client.query(
          `INSERT INTO "MealPlanEntry" (id, "mealPlanId", date, "mealType", "freeformName", "freeformIngredients")
           VALUES ($1, $2, $3, 'DINNER', 'Curry', $4)`,
          [uniqueId("e2e-ux226-meal"), planId, today, "300 g Basmatiris\n200 g Haricots verts\n1 Vitlöksklyfta"],
        );
      });
    });

    // The household's rows go with it.
    test.afterEach(async () => {
      await withDb((client) => client.query(`DELETE FROM "Household" WHERE id = $1`, [householdId]));
    });

    /** How `target`'s text is laid out: what its box clips, which words are
     * broken across lines, and whether it or its box runs past `container`. */
    const layout = (target: Locator, container: string) =>
      target.evaluate((el, container) => {
        const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
        const rects = (start: number, end: number) => {
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, end);
          return [...range.getClientRects()];
        };
        const edge = el.closest(container)!.getBoundingClientRect();
        const all = [el.getBoundingClientRect(), ...rects(0, node.nodeValue!.length)];
        return {
          clipped: el.scrollHeight > el.clientHeight,
          split: [...node.nodeValue!.matchAll(/\S+/g)]
            .filter((w) => new Set(rects(w.index, w.index + w[0].length).map((r) => Math.round(r.top))).size > 1)
            .map((w) => w[0]),
          outside: all.some((r) => r.left < edge.left - 0.5 || r.right > edge.right + 0.5),
        };
      }, container);
    const WHOLE = { clipped: false, split: [], outside: false };

    /** Runs `check` on a 320 px phone at normal text, then on the project's
     * own phone at 200%. */
    async function atBothSizes(page: Page, check: (at: string) => Promise<void>) {
      const own = page.viewportSize()!;
      await page.setViewportSize({ width: 320, height: own.height });
      await check("at 320 px");
      await page.setViewportSize(own);
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
      await check("at 200% text");
    }

    test("a notification shows its whole message", async ({ page }) => {
      await gotoRevealed(page, "/dashboard/notifications");
      const message = page.getByRole("main").getByText(words.out, { exact: true });
      await expect(message).toBeVisible();
      await atBothSizes(page, async (at) => {
        await expect.poll(() => layout(message, "li"), `the message ${at}`).toEqual(WHOLE);
        await expectNoHorizontalOverflow(page);
      });
    });

    test("Home's missing ingredients and low stock end inside their card", async ({ page }) => {
      await gotoRevealed(page, "/dashboard");
      const main = page.getByRole("main");
      const missing = main.getByText(words.missing);
      const restock = main.getByText(words.restock, { exact: true });
      await expect(missing).toBeVisible();
      await expect(restock).toBeVisible();
      await atBothSizes(page, async (at) => {
        await expect.poll(() => layout(missing, '[data-slot="card"]'), `the missing line ${at}`).toEqual(WHOLE);
        await expect.poll(() => layout(restock, '[data-slot="card"]'), `the low-stock line ${at}`).toEqual(WHOLE);
        await expectNoHorizontalOverflow(page);
      });
    });

    test("the bell's panel shows the whole message on the screen", async ({ page }) => {
      await gotoRevealed(page, "/dashboard/inventory");
      const more = page.getByRole("navigation").getByRole("button", { name: locale === "sv" ? /Mer$/ : /More$/ });
      await expectHydrated(more);
      await atBothSizes(page, async (at) => {
        await more.tap();
        await page.getByRole("menuitem", { name: locale === "sv" ? /^Aviseringar/ : /^Notifications/ }).tap();
        const message = page.getByRole("menuitem", { name: words.out }).getByText(words.out, { exact: true });
        await expect(message).toBeVisible();
        await expect.poll(() => layout(message, "body"), `the bell's message ${at}`).toEqual(WHOLE);
        // The row's ✕ too: the panel itself ends on the screen.
        const dismiss = page.getByRole("menuitem", { name: locale === "sv" ? "Avfärda" : "Dismiss", exact: true });
        await expect.poll(() => cutOff(dismiss), { message: `px of the ✕ cut off ${at}`, timeout: 20_000 }).toBeLessThan(0.5);
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await expect(message).toBeHidden();
      });
    });
  });

  // UX-160: at 200% in Swedish the budget title broke mid-word, the floating
  // primary pill spanned the width and covered the month switcher, and the
  // shopping list's dock and smart-add icons ate the list and the field.
  test.describe(`budget and shopping list at 200% text (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
    });

    // The element at the centre of `target` must be `target` (or inside it):
    // nothing floats on top of it.
    async function expectUncovered(target: Locator, what: string) {
      await expect(target, `${what} is on screen`).toBeInViewport();
      const covered = await target.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !top || !(el === top || el.contains(top));
      });
      expect(covered, `${what} is covered by something floating`).toBe(false);
    }

    test("the budget keeps its title, month switcher and a short pill", async ({ page }) => {
      // The pill only exists once there is a category to add a transaction to.
      const catId = `e2e-textsize-cat-${budgetTag()}`;
      await withDb((client) => insertHouseholdCategory(client, { id: catId, name: "Text size" }));
      try {
        await checkBudget(page);
      } finally {
        await withDb((client) => client.query(`DELETE FROM "BudgetCategory" WHERE id = $1 AND "householdId" = $2`, [catId, E2E_HOUSEHOLD.id]));
      }
    });

    async function checkBudget(page: Page) {
      await page.goto("/dashboard/budget");
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await page.waitForLoadState("networkidle");
      await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
      const title = page.getByRole("heading", { level: 1 });
      expect(await title.evaluate((el) => getComputedStyle(el).hyphens)).toBe("auto");
      expect(await title.evaluate((el) => el.closest("[lang]")?.getAttribute("lang"))).toBe(locale);
      await expectUncovered(page.getByRole("link", { name: locale === "sv" ? "Föregående månad" : "Previous month" }), "previous month");
      await expectUncovered(page.getByRole("link", { name: locale === "sv" ? "Nästa månad" : "Next month" }), "next month");
      const pill = page.locator("[data-primary-action]").first();
      const [box, viewport] = [await pill.boundingBox(), page.viewportSize()!];
      expect(box!.width, "the pill is capped at 60% of the screen").toBeLessThanOrEqual(viewport.width * 0.6 + 1);
      // Above 150% it is the icon alone, its words still the accessible name.
      // Buttons animate their size (transition-all), so wait for it to settle.
      await expect.poll(async () => (await pill.boundingBox())!.width).toBeLessThanOrEqual(56);
      await expect(pill.getByRole("button")).toHaveAccessibleName(/\S/);
      await expectNoHorizontalOverflow(page);
    }

    test("the list keeps its field, a row and a collapsed dock", async ({ page }) => {
      await page.goto(`/dashboard/shopping-list/${E2E_SHOPPING_LIST.id}`);
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await page.waitForLoadState("networkidle");
      await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
      // The field keeps room for typing: wider than the icons and Add around it.
      const field = page.getByPlaceholder(locale === "sv" ? /^Lägg till/ : /^Add items/);
      const fieldBox = (await field.boundingBox())!;
      expect(fieldBox.width, "the smart-add field").toBeGreaterThanOrEqual(220);
      const iconButtons = [...(await field.locator("xpath=..").getByRole("button").all()), field.locator("xpath=../following-sibling::button")];
      for (const button of iconButtons) {
        await expect.poll(async () => (await button.boundingBox())!.width, "a smart-add icon").toBeLessThanOrEqual(48);
      }
      // The dock never takes more than a third of the scroller: it is either
      // collapsed to ring + count (no rows to tap) or at most a third of main.
      const dock = page.getByRole("region", { name: locale === "sv" ? "Näst på tur" : "Next up" });
      await expect(dock).toBeVisible();
      const mainHeight = await page.locator("main").evaluate((el) => el.clientHeight);
      const dockHeight = (await dock.boundingBox())!.height;
      const collapsed = (await dock.getAttribute("data-collapsed")) !== null;
      if (collapsed) {
        await expect(dock.getByRole("progressbar")).toBeVisible();
        // No rows to tap: the one button left is the toggle that shows them.
        await expect(dock.getByRole("button")).toHaveCount(1);
        await expect(dock.getByRole("button")).toHaveAttribute("aria-expanded", "false");
      } else {
        expect(dockHeight * 3, "an expanded dock leaves two thirds of main").toBeLessThanOrEqual(mainHeight + 1);
      }
      // A list row can be scrolled clear above the dock.
      const row = page.getByRole("checkbox", { name: /^(Oat milk|Apples)/ }).first();
      await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const dockTop = (await dock.boundingBox())!.y;
      await expect
        .poll(async () => {
          const b = await row.boundingBox();
          return !!b && b.y >= 0 && b.y + b.height <= dockTop;
        }, "a list row stays visible above the dock")
        .toBe(true);
      await expectNoHorizontalOverflow(page);
    });
  });

  // UX-224: with money in the budget, a name beside an amount used to give
  // way to it: at 200% the over-limit categories, the split legend, the
  // savings goals and the donut's key were 0 px wide, the Safe to spend
  // figure ran out of its card, and a due bill stacked two or three letters
  // per line. The route sweep above can't see it: the seed has no budget
  // data, and a card clips what sticks out instead of scrolling the page.
  // At 320 px with normal text the same rows were nearly as short.
  test.describe(`budget with money in it, at 200% text and at 320 px (${locale})`, () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    const words =
      locale === "sv"
        ? {
            over: "Hemförsäkring och Bredband",
            due: "Bredband och telefoni",
            planned: "Sotning och ventilation",
            goal: "Sommarresa till Italien",
            legend: ["Spenderat", "Sparat", "Ska betalas", "Säkert att spendera"],
            glance: ["Loggade inkomster", "Varken spenderat eller sparat"],
            how: "Så räknade vi",
            all: "Alla kategorier, med gränser",
            arithmetic: ["Kvar efter utgifter och sparande"],
          }
        : {
            over: "Home insurance and Broadband",
            due: "Broadband and telephone",
            planned: "Chimney and ventilation",
            goal: "Summer holiday in Italy",
            legend: ["Spent", "Saved", "Still due", "Safe to spend"],
            glance: ["Income logged", "Not spent or saved"],
            how: "How we got this number",
            all: "All categories, with limits",
            arithmetic: ["Remaining after expenses and savings"],
          };
    const names = { over: words.over, due: words.due, planned: words.planned, goal: words.goal };
    let ids: { user: string; household: string; income: string; over: string; food: string; goal: string };

    // Its own account and household, as safe-to-spend-tile-fit.spec.ts: the
    // worker's shared one holds whatever amounts earlier specs left.
    test.beforeEach(async ({ page, context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      await setLocaleCookie(context, baseURL!, locale);
      ids = {
        user: uniqueId("e2e-ux224-user"),
        household: uniqueId("e2e-ux224-household"),
        income: uniqueId("e2e-ux224-income"),
        over: uniqueId("e2e-ux224-over"),
        food: uniqueId("e2e-ux224-food"),
        goal: uniqueId("e2e-ux224-goal"),
      };
      const email = `${ids.user}@squirrel.test`;
      const password = "e2e-password-123";
      const today = todayUtc();
      const lastMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
      const stamp = (date: Date) => date.toISOString().replace("Z", "");
      await withDb(async (client) => {
        await client.query(
          `INSERT INTO "User" (id, email, "passwordHash", "displayName", "emailVerifiedAt", locale)
           VALUES ($1, $2, $3, 'Text size', now(), $4)`,
          [ids.user, email, await bcrypt.hash(password, 10), locale],
        );
        await client.query(`INSERT INTO "Household" (id, name, "currencyCode") VALUES ($1, 'Text size', 'SEK')`, [
          ids.household,
        ]);
        await client.query(
          `INSERT INTO "HouseholdMember" (id, "householdId", "userId", role) VALUES ($1, $2, $3, 'OWNER')`,
          [uniqueId("e2e-ux224-member"), ids.household, ids.user],
        );
        for (const [id, name, type, limit, goal] of [
          [ids.income, locale === "sv" ? "Lön" : "Salary", "INCOME", null, null],
          [ids.over, names.over, "EXPENSE", 12000, null],
          [ids.food, locale === "sv" ? "Mat" : "Food", "EXPENSE", null, null],
          [ids.goal, names.goal, "SAVINGS", null, 48000],
        ] as const) {
          await client.query(
            `INSERT INTO "BudgetCategory" (id, "householdId", name, type, "monthlyLimit", "goalAmount") VALUES ($1, $2, $3, $4, $5, $6)`,
            [id, ids.household, name, type, limit, goal],
          );
        }
        // Everyday spending with no bill behind it, so Safe to spend draws its
        // projection, and last month, so Insights draws "Income vs expenses".
        for (const [categoryId, amount, type, date] of [
          [ids.income, 86500, "INCOME", today],
          [ids.over, 23456, "EXPENSE", today],
          [ids.food, 3210, "EXPENSE", today],
          [ids.goal, 11250, "SAVINGS", today],
          [ids.income, 84250, "INCOME", lastMonth],
          [ids.over, 11875, "EXPENSE", lastMonth],
        ] as const) {
          await client.query(
            `INSERT INTO "Transaction" (id, "householdId", "categoryId", amount, type, date) VALUES ($1, $2, $3, $4, $5, $6)`,
            [uniqueId("e2e-ux224-tx"), ids.household, categoryId, amount, type, stamp(date)],
          );
        }
        await client.query(
          `INSERT INTO "RecurringTemplate" (id, "householdId", "categoryId", name, amount, type, frequency, "dayOfMonth")
           VALUES ($1, $2, $3, $4, 1249, 'EXPENSE', 'MONTHLY', 1)`,
          [uniqueId("e2e-ux224-tpl"), ids.household, ids.over, names.due],
        );
        await client.query(
          `INSERT INTO "PlannedExpense" (id, "householdId", "categoryId", name, amount, "dueDate") VALUES ($1, $2, $3, $4, 1250, $5)`,
          [uniqueId("e2e-ux224-plan"), ids.household, ids.over, names.planned, stamp(today)],
        );
      });
      const login =
        locale === "sv"
          ? { email: "E-post", password: "Lösenord", submit: "Logga in" }
          : { email: "Email", password: "Password", submit: "Log in" };
      await page.goto("/login");
      await page.getByLabel(login.email).fill(email);
      await page.getByLabel(login.password, { exact: true }).fill(password);
      await page.getByRole("button", { name: login.submit, exact: true }).click();
      await expect(page).toHaveURL(/\/dashboard$/, { timeout: 20_000 });
    });

    // The household's rows go with it.
    test.afterEach(async () => {
      await withDb(async (client) => {
        await client.query(`DELETE FROM "Household" WHERE id = $1`, [ids.household]);
        await client.query(`DELETE FROM "User" WHERE id = $1`, [ids.user]);
      });
    });

    /** The text is shown whole: nothing clipped, and none of its words broken
     * across two lines. */
    async function expectWhole(target: Locator, label: string, at: string) {
      await expect(target, `"${label}" ${at}`).toBeVisible();
      const m = await target.evaluate((el, label) => {
        let box: Element = el;
        while (getComputedStyle(box).display === "inline") box = box.parentElement!;
        const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
        const start = text.nodeValue!.indexOf(label);
        const split = [...label.matchAll(/\S+/g)]
          .filter((word) => {
            const range = document.createRange();
            range.setStart(text, start + word.index);
            range.setEnd(text, start + word.index + word[0].length);
            return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1;
          })
          .map((word) => word[0]);
        return { start, split, width: box.clientWidth, scrollWidth: box.scrollWidth };
      }, label);
      expect(m.start, `"${label}" is in the text`).toBeGreaterThanOrEqual(0);
      expect(m.width, `"${label}" has a width ${at}`).toBeGreaterThan(0);
      expect(m.scrollWidth, `"${label}" is cut off ${at}`).toBeLessThanOrEqual(m.width);
      expect(m.split, `words of "${label}" split across lines ${at}`).toEqual([]);
    }

    /** Every amount, and every other text, ends inside its card. A card
     * clips its overflow, so a miss never shows as a sideways scroll. A
     * chart's months scroll inside the card, so they're left out. */
    async function expectTextInsideCards(page: Page, at: string) {
      const { amounts, outside } = await page.evaluate(() => {
        const outside: string[] = [];
        let amounts = 0;
        const scrolls = (el: Element | null, card: Element): boolean =>
          !!el && el !== card && (getComputedStyle(el).overflowX === "auto" || scrolls(el.parentElement, card));
        for (const card of document.querySelectorAll<HTMLElement>('main [data-slot="card"]')) {
          const edge = card.getBoundingClientRect();
          const texts = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
          for (let node = texts.nextNode(); node; node = texts.nextNode()) {
            if (node.parentElement!.closest(".sr-only") || scrolls(node.parentElement, card)) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            const rects = [...range.getClientRects()].filter((r) => r.width > 0);
            if (rects.length === 0) continue;
            if (/\d[.,]\d\d/.test(node.nodeValue!)) amounts++;
            if (rects.some((r) => r.left < edge.left - 0.5 || r.right > edge.right + 0.5)) outside.push(node.nodeValue!);
          }
        }
        return { amounts, outside };
      });
      expect(amounts, `amounts found ${at}`).toBeGreaterThan(5);
      expect(outside, `text cut off at its card's edge ${at}`).toEqual([]);
    }

    /** Runs `check` on a 320 px phone at normal text, then on the project's
     * own phone at 200%. */
    async function atBothSizes(page: Page, check: (at: string) => Promise<void>) {
      const own = page.viewportSize()!;
      await page.setViewportSize({ width: 320, height: own.height });
      await check("at 320 px");
      await page.setViewportSize(own);
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
      await check("at 200% text");
    }

    test("the Overview shows every name and amount whole", async ({ page }) => {
      await gotoRevealed(page, "/dashboard/budget");
      const main = page.getByRole("main");
      const how = main.getByText(words.how, { exact: true }).filter({ visible: true });
      const safe = main.locator('[data-slot="card"]').filter({ has: page.getByText(words.how, { exact: true }) });
      await how.click();
      await expect(safe.getByText(words.arithmetic[0], { exact: true })).toBeVisible();
      // By its full name: the row's Log button names the item too (UX-245).
      const moreName = `${locale === "sv" ? "Fler åtgärder för" : "More actions for"} ${names.due}`;
      const more = main.getByRole("button", { name: moreName, exact: true });
      await expect(more).toBeVisible();
      await atBothSizes(page, async (at) => {
        // The figure stays on one line, in the card.
        const figure = safe.locator(".text-stat");
        const lines = await figure.evaluate((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        });
        expect(lines, `the figure's lines ${at}`).toBe(1);

        await expectWhole(main.getByRole("link", { name: new RegExp(names.over) }).getByText(names.over, { exact: true }), words.over, at);
        await expectWhole(main.getByText(names.due, { exact: true }).filter({ visible: true }), words.due, at);
        await expectWhole(main.getByText(names.planned, { exact: true }).filter({ visible: true }), words.planned, at);
        await expectWhole(main.getByText(names.goal, { exact: true }).filter({ visible: true }), words.goal, at);
        const legend = safe.getByRole("list").first();
        for (const label of words.legend) await expectWhole(legend.getByText(label, { exact: true }), label, at);
        for (const label of words.arithmetic) await expectWhole(safe.getByText(label, { exact: true }), label, at);

        await expectTextInsideCards(page, at);
        await expectTargetsApart(main.locator('[data-slot="card"]').filter({ has: page.getByRole("button", { name: moreName, exact: true }) }));
        await expectNoHorizontalOverflow(page);
      });
    });

    // The two labels used to share a line in the first quarter of the month,
    // and at 320 px ran into each other ("31,085.00Month end"). The budget
    // month starts six days ago here, so today is its day 7, where they were
    // closest, whatever date the suite runs on. (A start day stops at 28, so
    // on the 4th to 6th it can be a few days further in.)
    test("the projection's two labels each have their own line early in the month", async ({ page }) => {
      const today = todayUtc();
      const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 6));
      await withDb(async (client) => {
        await client.query(`UPDATE "Household" SET "budgetMonthStartDay" = $1 WHERE id = $2`, [
          Math.min(28, start.getUTCDate()),
          ids.household,
        ]);
        // Fast enough that the month ends below zero: the minus sign makes
        // "Month end" as wide as five digits get.
        await client.query(
          `INSERT INTO "Transaction" (id, "householdId", "categoryId", amount, type, date) VALUES ($1, $2, $3, 15000, 'EXPENSE', $4)`,
          [uniqueId("e2e-ux224-tx"), ids.household, ids.food, today.toISOString().replace("Z", "")],
        );
      });
      await gotoRevealed(page, "/dashboard/budget");
      const main = page.getByRole("main");
      await main.getByText(words.how, { exact: true }).filter({ visible: true }).click();
      const [todayWord, endWord] = locale === "sv" ? ["I dag", "Månadsslut"] : ["Today", "Month end"];
      // The amount after the word tells a label from the hidden table's cell.
      const todayLabel = main.getByText(new RegExp(`^${todayWord}\\s.*\\d`)).filter({ visible: true });
      const endLabel = main.getByText(new RegExp(`^${endWord}\\s.*\\d`)).filter({ visible: true });
      await atBothSizes(page, async (at) => {
        await expect(todayLabel, `today's label ${at}`).toBeVisible();
        await expect(endLabel, `the month end's label ${at}`).toBeVisible();
        const todayBox = (await todayLabel.boundingBox())!;
        const endBox = (await endLabel.boundingBox())!;
        // Half a pixel is rounding.
        expect(endBox.y, `"${endWord}" starts under "${todayWord}" ${at}`).toBeGreaterThanOrEqual(todayBox.y + todayBox.height - 0.5);
        await expectTextInsideCards(page, at);
      });
    });

    test("Insights shows every name and amount whole", async ({ page }) => {
      await gotoRevealed(page, "/dashboard/budget?tab=insights");
      const main = page.getByRole("main");
      await main.getByText(words.all, { exact: true }).filter({ visible: true }).click();
      const key = main.getByRole("button", { name: new RegExp(names.over) });
      const row = main.getByRole("link", { name: new RegExp(names.over) }).filter({ visible: true });
      await expect(row).toBeVisible();
      await atBothSizes(page, async (at) => {
        await expectWhole(key.getByText(names.over, { exact: true }), words.over, at);
        await expectWhole(row.getByText(names.over, { exact: true }), words.over, at);
        for (const label of words.glance)
          await expectWhole(main.getByText(label, { exact: true }).filter({ visible: true }).first(), label, at);
        await expectTextInsideCards(page, at);
        await expectNoHorizontalOverflow(page);
      });

      // Picking the category still works, and its name fits the donut's row.
      await expectHydrated(key);
      await key.click();
      await expect(key).toHaveAttribute("aria-pressed", "true");
      await expectWhole(key.getByText(names.over, { exact: true }), words.over, "at 200% text, picked");
      await expectTextInsideCards(page, "at 200% text, picked");
    });
  });

  // UX-180: a phone card's name used to truncate to one line ("Olive oil…"),
  // and `title` never shows on a touch screen. It now wraps (two lines
  // max), so a 20-character name stays fully readable inside the screen.
  test.describe(`inventory row name at 200% text (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    const id = `e2e-item-text-size-${E2E_WORKER}-${locale}`;
    const name = locale === "sv" ? "Inlagd kronärtskocka" : "Marinated artichoke";
    const drop = (client: Client) =>
      client.query(`DELETE FROM "InventoryItem" WHERE id = $1 AND "householdId" = $2`, [id, E2E_HOUSEHOLD.id]);
    test.afterEach(async () => {
      await withDb(drop);
    });
    test("wraps in full instead of truncating", async ({ page, context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      await withDb(async (client) => {
        await drop(client);
        await client.query(
          `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "lowStockThreshold", "updatedAt")
           VALUES ($1, $2, $3, 'Pantry', 3, 'pcs', 1, now())`,
          [id, E2E_HOUSEHOLD.id, name],
        );
      });
      await page.goto("/dashboard/inventory");
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await page.waitForLoadState("networkidle");
      const label = page.locator(`p[title="${name}"]`);
      await label.scrollIntoViewIfNeeded();
      await expect(label).toBeVisible();
      const m = await label.evaluate((el) => {
        const row = el.closest("li")!;
        return {
          rowScroll: row.scrollWidth,
          rowClient: row.clientWidth,
          // The name's last line must sit inside the clamped box; the
          // category after it may be clamped away.
          cut: (() => {
            const rects = [...el.querySelector("span")!.getClientRects()];
            return rects[rects.length - 1].bottom > el.getBoundingClientRect().bottom + 1;
          })(),
          lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)),
          right: Math.max(...[...el.querySelector("span")!.getClientRects()].map((r) => r.right)),
          viewport: window.innerWidth,
        };
      });
      expect(m.rowScroll, "row scrolls sideways").toBe(m.rowClient);
      expect(m.lines, "name wraps rather than truncating").toBeGreaterThan(1);
      expect(m.cut, "name is cut off").toBe(false);
      expect(m.right, "name runs past the screen").toBeLessThanOrEqual(m.viewport);
    });
  });

  // UX-215: Inventory keeps its ⋯ button beside the title on a phone, which
  // at 200% left the title too narrow for its one word ("Inventor/y"). The
  // actions now drop below it, so the title gets the whole width.
  test.describe(`inventory title at 200% text (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    test("stays on one line, with the actions button still in reach", async ({ page, context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      await page.goto("/dashboard/inventory");
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await page.waitForLoadState("networkidle");
      await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
      const title = page.getByRole("heading", { level: 1 });
      await expect(title).toBeVisible();
      const m = await title.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          lines: el.getBoundingClientRect().height / parseFloat(style.lineHeight),
          fontSize: parseFloat(style.fontSize),
        };
      });
      expect(m.lines, "the title wraps").toBeLessThan(1.5);
      // One line because it has the room, not because it was shrunk:
      // `text-large-title` is 1.875rem, 60 px at 200%.
      expect(m.fontSize, "the title keeps its size").toBeCloseTo(60, 0);
      const more = page
        .getByRole("main")
        .getByRole("button", { name: locale === "sv" ? "Fler lageråtgärder" : "More inventory actions", exact: true });
      await expect(more).toBeInViewport({ ratio: 1 });
      const box = (await more.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      await expectNoHorizontalOverflow(page);
    });
  });

  // UX-229: Sonner sizes a toast in px, so the message stayed 13 px at any
  // text size and the icon (in rem) grew over its first letter. The sweeps
  // above never have a toast open.
  test.describe(`toasts follow the text size (${locale})`, () => {
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
    const words =
      locale === "sv"
        ? { task: "Fyll på maskinsalt och diskmaskinstabletter", item: "Diskmaskinstabletter med citrondoft" }
        : { task: "Refill the dishwasher salt and the tablets", item: "Lemon-scented dishwasher tablets" };
    const t = locale === "sv" ? sv : en;
    let ids: { task: string; item: string };

    test.beforeEach(async ({ context, baseURL }) => {
      await dismissCookieNotice(context, baseURL!);
      ids = { task: uniqueId("e2e-ux229-task"), item: uniqueId("e2e-ux229-item") };
    });
    test.afterEach(async () => {
      await withDb(async (client) => {
        await client.query(`DELETE FROM "HouseholdTask" WHERE id = $1 AND "householdId" = $2`, [ids.task, E2E_HOUSEHOLD.id]);
        await client.query(`DELETE FROM "InventoryItem" WHERE id = $1 AND "householdId" = $2`, [ids.item, E2E_HOUSEHOLD.id]);
      });
    });

    async function setTextSize(page: Page, percent: number) {
      if (percent === 100) return;
      await page.addStyleTag({ content: `html { font-size: ${percent}% !important; }` });
      await expect(page.locator("html")).toHaveAttribute("data-large-text", "", { timeout: 20_000 });
    }

    /** Font size and box of each part of the toast, all read in one frame. */
    const parts = (toast: Locator) =>
      toast.evaluate((el) => {
        const read = (part: Element | null) => {
          if (!part) return null;
          const { left, right, top, bottom, width, height } = part.getBoundingClientRect();
          return { left, right, top, bottom, width, height, fontSize: parseFloat(getComputedStyle(part).fontSize) };
        };
        return {
          toast: read(el)!,
          icon: read(el.querySelector("[data-icon] svg")),
          title: read(el.querySelector("[data-title]")),
          description: read(el.querySelector("[data-description]")),
          button: read(el.querySelector("[data-button]")),
          overflows: el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
      });

    /** Waits out Sonner's 400 ms slide-in, which moves and scales the boxes. */
    const settled = (toast: Locator) =>
      expect
        .poll(() => toast.evaluate((el) => el.getAnimations().length === 0 && el.getBoundingClientRect().top >= 0))
        .toBe(true);

    for (const percent of [100, 200]) {
      const atLeast = (14 * percent) / 100;

      test(`an Undo toast with long names keeps its text and Undo inside at ${percent}%`, async ({ page }) => {
        const [task, item] = [unique(words.task), unique(words.item)];
        // A task that uses up a pantry item: its toast has a title, a
        // description (what it used) and Undo, with a name in each.
        await withDb(async (client) => {
          await client.query(
            `INSERT INTO "InventoryItem" (id, "householdId", name, category, quantity, unit, "lowStockThreshold", "everStocked", "updatedAt")
             VALUES ($1, $2, $3, 'Cleaning', 3, 'pcs', 0.5, true, now())`,
            [ids.item, E2E_HOUSEHOLD.id, item],
          );
          await client.query(
            `INSERT INTO "HouseholdTask" (id, "householdId", title, "consumesItemId", "consumesQuantity") VALUES ($1, $2, $3, $4, 1)`,
            [ids.task, E2E_HOUSEHOLD.id, task, ids.item],
          );
        });
        await gotoRevealed(page, "/dashboard/tasks");
        await setTextSize(page, percent);
        const tick = page.getByRole("checkbox", { name: t.tasks.toggleCompleteAriaLabel.replace("{title}", task), exact: true });
        await expectHydrated(tick);
        await tick.click();

        const toast = page.locator("[data-sonner-toast]").filter({ hasText: task });
        await expect(toast.locator("[data-description]")).toContainText(item);
        await expect(toast.getByRole("button", { name: t.tasks.swipe.undo, exact: true })).toBeVisible();
        await settled(toast);
        const m = await parts(toast);
        for (const part of ["title", "description", "button"] as const) {
          const box = m[part]!;
          expect(box.fontSize, `the ${part}'s size`).toBeGreaterThanOrEqual(atLeast);
          expect(box.left, `the ${part} starts inside the toast`).toBeGreaterThanOrEqual(m.toast.left);
          expect(box.right, `the ${part} ends inside the toast`).toBeLessThanOrEqual(m.toast.right);
          expect(box.top, `the ${part}'s top is inside the toast`).toBeGreaterThanOrEqual(m.toast.top);
          expect(box.bottom, `the ${part}'s bottom is inside the toast`).toBeLessThanOrEqual(m.toast.bottom);
        }
        expect(m.overflows, "something runs out of the toast").toBe(false);
        // 0.01: float rounding of Sonner's transform, not a short button.
        expect(m.button!.width).toBeGreaterThanOrEqual(44 - 0.01);
        expect(m.button!.height).toBeGreaterThanOrEqual(44 - 0.01);
        expect(m.toast.left).toBeGreaterThanOrEqual(0);
        expect(m.toast.top).toBeGreaterThanOrEqual(0);
        expect(m.toast.right).toBeLessThanOrEqual(m.viewport.width);
        expect(m.toast.bottom).toBeLessThanOrEqual(m.viewport.height);
      });

      test(`the icon ends before the message starts at ${percent}%`, async ({ page }) => {
        await gotoRevealed(page, "/dashboard/profile");
        await setTextSize(page, percent);
        // Saved with whatever it already holds, as in toasts.spec.ts.
        const form = page.locator("form").filter({ has: page.getByRole("heading", { name: t.profile.swishForm.title }) });
        const save = form.getByRole("button", { name: t.profile.swishForm.save, exact: true });
        await expectHydrated(save);
        await save.click();
        const toast = page.locator("[data-sonner-toast]").filter({ hasText: t.profile.swishForm.saved });
        await expect(toast).toBeVisible();
        await settled(toast);
        const m = await parts(toast);
        expect(m.title!.fontSize).toBeGreaterThanOrEqual(atLeast);
        expect(m.icon!.width, "the icon follows the text size").toBeCloseTo((16 * percent) / 100, 0);
        expect(m.icon!.left).toBeGreaterThanOrEqual(m.toast.left);
        expect(m.icon!.right, "the icon covers the message").toBeLessThanOrEqual(m.title!.left);
      });
    }
  });

  test.describe(`public pages at 200% text (${locale})`, () => {
    test.use({ storageState: { cookies: [], origins: [] } });
    test.beforeEach(async ({ context, baseURL }) => {
      await setLocaleCookie(context, baseURL!, locale);
      await dismissCookieNotice(context, baseURL!);
    });
    for (const route of PUBLIC_ROUTES) {
      test(`${route.pattern} has no sideways scroll`, async ({ page }) => {
        await expectSurvivesDoubleText(page, route);
      });
    }
  });

  // UX-230: the sweep above never submits a form and only opens a dead
  // invite, so it missed what these cards hold after that: a resend button
  // wider than its card (which clips it), and a surname cut at its edge.
  test.describe(`sign-up, login and invite cards at 200% text (${locale})`, () => {
    test.use({ storageState: { cookies: [], origins: [] } });
    const t = (locale === "sv" ? sv : en).auth;
    // Submitting is a server round trip (a bcrypt hash and, for signup, a
    // failed email send), which can outlast the 5 s default.
    const ROUND_TRIP = { timeout: 20_000 };
    let email: string;
    let token: string;
    let householdName: string;
    let inviterId: string;

    test.beforeEach(async ({ context, baseURL }) => {
      await setLocaleCookie(context, baseURL!, locale);
      await dismissCookieNotice(context, baseURL!);
      email = `${uniqueId("ux230")}@squirrel.test`;
      token = uniqueId("ux230-invite");
      householdName = unique("Text size house");
      inviterId = uniqueId("e2e-ux230-inviter");
    });
    test.afterEach(async () => {
      await withDb(async (client) => {
        await client.query(`DELETE FROM "Invitation" WHERE token = $1`, [hashToken(token)]);
        await client.query(`DELETE FROM "Household" WHERE name = $1`, [householdName]);
        await client.query(`DELETE FROM "User" WHERE email = $1 OR id = $2`, [email, inviterId]);
      });
    });

    /** At 200% text every label is inside its button, and every button and
     * every line of text is inside the card, which clips what isn't. */
    async function expectCardHoldsItsText(page: Page) {
      await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await expect(async () => {
        const { buttons, outside } = await page.evaluate(() => {
          const card = document.querySelector<HTMLElement>('main [data-slot="card"]')!;
          const outside: string[] = [];
          const check = (what: string, inner: DOMRect, outer: DOMRect) => {
            if (
              inner.left < outer.left - 0.5 ||
              inner.right > outer.right + 0.5 ||
              inner.top < outer.top - 0.5 ||
              inner.bottom > outer.bottom + 0.5
            )
              outside.push(
                `${what}: ${Math.round(inner.left)}-${Math.round(inner.right)} px in ${Math.round(outer.left)}-${Math.round(outer.right)} px`,
              );
          };
          const edge = card.getBoundingClientRect();
          const buttons = [...card.querySelectorAll<HTMLElement>('[data-slot="button"]')];
          for (const button of buttons) check(`button "${button.textContent}"`, button.getBoundingClientRect(), edge);
          const texts = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
          for (let node = texts.nextNode(); node; node = texts.nextNode()) {
            const range = document.createRange();
            range.selectNodeContents(node);
            const button = node.parentElement!.closest<HTMLElement>('[data-slot="button"]');
            for (const rect of range.getClientRects()) {
              check(`"${node.nodeValue}" in the card`, rect, edge);
              if (button) check(`"${node.nodeValue}" in its button`, rect, button.getBoundingClientRect());
            }
          }
          return { buttons: buttons.length, outside };
        });
        expect(buttons).toBeGreaterThan(0);
        expect(outside).toEqual([]);
      }).toPass(ROUND_TRIP);
    }

    test("the sign-up form, then the Account created view", async ({ page }) => {
      await page.goto("/signup");
      const submit = page.getByRole("button", { name: t.signup.submit, exact: true });
      await expectHydrated(submit);
      await expectCardHoldsItsText(page);
      await page.getByLabel(t.signup.yourName).fill("Text Size");
      await page.getByLabel(t.signup.householdName).fill(householdName);
      await page.getByLabel(t.signup.email).fill(email);
      await page.getByLabel(t.signup.password, { exact: true }).fill(E2E_PASSWORD);
      await page.getByLabel(t.signup.confirmPassword).fill(E2E_PASSWORD);
      await submit.click();
      // No email goes out from the e2e server, so this is the title it gets.
      await expect(page.getByRole("heading", { name: t.signup.accountCreatedTitle })).toBeVisible(ROUND_TRIP);
      await expect(page.getByRole("button", { name: t.signup.resend })).toBeVisible();
      await expectCardHoldsItsText(page);
    });

    test("login with an unverified account", async ({ page }) => {
      const passwordHash = await bcrypt.hash(E2E_PASSWORD, 4);
      await withDb((client) =>
        client.query(`INSERT INTO "User" (id, email, "passwordHash", "displayName") VALUES ($1, $2, $3, 'Text size')`, [
          uniqueId("e2e-ux230-user"),
          email,
          passwordHash,
        ]),
      );
      await page.goto("/login");
      const submit = page.getByRole("button", { name: t.login.submit, exact: true });
      await expectHydrated(submit);
      await page.getByLabel(t.login.email).fill(email);
      await page.getByLabel(t.login.password, { exact: true }).fill(E2E_PASSWORD);
      await submit.click();
      await expect(page.getByRole("button", { name: t.login.resendVerification })).toBeVisible(ROUND_TRIP);
      await expectCardHoldsItsText(page);

      const main = page.getByRole("main");
      const label = (await main.getByText(t.login.password, { exact: true }).boundingBox())!;
      const forgot = (await main.getByRole("link", { name: t.login.forgotPassword }).boundingBox())!;
      const apart = forgot.x - (label.x + label.width) >= 8 || forgot.y >= label.y + label.height;
      expect(apart, "the password label and the forgot-password link touch").toBe(true);
    });

    async function openInvite(page: Page, householdId: string = E2E_HOUSEHOLD.id) {
      await withDb(async (client) => {
        await client.query(
          `INSERT INTO "User" (id, email, "passwordHash", "displayName") VALUES ($1, $2, 'unused', 'Maria Långtefternamnsson')`,
          [inviterId, `${inviterId}@squirrel.test`],
        );
        await client.query(
          `INSERT INTO "Invitation" (id, "householdId", token, "expiresAt", "invitedById")
           VALUES ($1, $2, $3, now() + interval '1 day', $4)`,
          [uniqueId("e2e-ux230-invitation"), householdId, hashToken(token), inviterId],
        );
      });
      await page.goto(`/join/${token}`);
      await expect(page.getByRole("heading", { level: 1 })).toContainText("Långtefternamnsson");
    }

    test("an invite from someone with a long surname", async ({ page }) => {
      await openInvite(page);
      await expect(page.getByRole("button", { name: t.join.submit })).toBeVisible();
      await expectCardHoldsItsText(page);
    });

    test("the account created view after joining a household with a long name", async ({ page }) => {
      // Its own household, so its name can be one long word: the message
      // repeats it. afterEach deletes it, and the user who joins, by email.
      householdName = unique("Textstorlekshushållsgemenskapen");
      const householdId = uniqueId("e2e-ux230-household");
      await withDb((client) =>
        client.query(`INSERT INTO "Household" (id, name, "currencyCode") VALUES ($1, $2, 'SEK')`, [
          householdId,
          householdName,
        ]),
      );
      await openInvite(page, householdId);
      const submit = page.getByRole("button", { name: t.join.submit, exact: true });
      await expectHydrated(submit);
      await page.getByLabel(t.join.yourName).fill("Text Size");
      await page.getByLabel(t.join.email).fill(email);
      await page.getByLabel(t.join.password, { exact: true }).fill(E2E_PASSWORD);
      await page.getByLabel(t.join.confirmPassword).fill(E2E_PASSWORD);
      await submit.click();
      await expect(page.getByRole("button", { name: t.join.resend })).toBeVisible(ROUND_TRIP);
      await expect(
        page.getByRole("main").getByText(format(t.join.verificationSendFailedDescription, { household: householdName })),
      ).toBeVisible();
      await expectCardHoldsItsText(page);
    });

    test.describe("signed in", () => {
      test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });
      test("an invite from someone with a long surname", async ({ page }) => {
        await openInvite(page);
        await expect(page.getByRole("button", { name: t.join.accept })).toBeVisible();
        await expectCardHoldsItsText(page);
      });
    });
  });
}
