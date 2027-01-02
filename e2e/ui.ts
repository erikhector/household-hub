import fs from "node:fs";
import path from "node:path";
import { expect, type BrowserContext, type Locator, type Page, type Request, type Route, type TestInfo } from "@playwright/test";
import { DIALOG_BACK_PENDING_ATTR } from "@/components/ui/dialog-history";
import { COOKIE_NOTICE_COOKIE } from "@/lib/cookie-inventory";
import { en } from "@/lib/i18n/dictionaries/en";
import type { UiRoute } from "./routes";

// Shared checks for the UI suites (smoke.spec.ts, public.spec.ts). Each
// spec runs once per Playwright project, so every check here runs on both
// the desktop and the mobile viewport (playwright.config.ts).

export const LOCALES = ["en", "sv"] as const;
export type Locale = (typeof LOCALES)[number];

// Logged out, the locale is picked by the `locale` cookie
// (src/lib/i18n/locales.ts), not by URL, so switching a whole context to
// Swedish is one cookie. Signed-in pages use the account's language
// instead, which is why smoke.spec.ts logs in as a Swedish user for sv.
export async function setLocaleCookie(context: BrowserContext, baseURL: string, locale: Locale) {
  await context.addCookies([{ name: "locale", value: locale, url: baseURL }]);
}

// Pre-acknowledge the cookie notice (src/components/legal/cookie-notice.tsx)
// the same way its "Got it" button does. It's a fixed overlay on every page
// of a fresh context, so without this every screenshot has it covering the
// bottom of the page, and a layout check measures the notice instead of the
// page. The notice itself is covered by cookie-notice.spec.ts.
export async function dismissCookieNotice(context: BrowserContext, baseURL: string) {
  await context.addCookies([{ name: COOKIE_NOTICE_COOKIE, value: "1", url: baseURL }]);
}

// Console "errors" the browser itself logs about markup we chose on purpose,
// not failures of the app. WebKit (the `iphone` project, as on a real
// iPhone) logs one for the viewport meta's `interactive-widget` key on every
// page: Android Chrome needs it (UX-12, src/app/layout.tsx) and Safari just
// ignores it. Keep this list to exact, explained browser messages.
const BROWSER_NOTICES = [/^Viewport argument key "interactive-widget" not recognized and ignored\.$/];

// Start collecting uncaught page errors and console errors. Call before the
// first navigation; assert on the returned array at the end.
export function collectErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !BROWSER_NOTICES.some((notice) => notice.test(message.text())))
      errors.push(message.text());
  });
  return errors;
}

// Visit a route and assert it rendered: no HTTP error, landed where
// expected, no error boundary, and nothing wider than the viewport.
export async function expectRendersCleanly(page: Page, route: UiRoute) {
  const response = await page.goto(route.path);
  expect(response?.status(), `HTTP status for ${route.path}`).toBeLessThan(400);
  await expect(page).toHaveURL(route.finalPath ?? new RegExp(`${escape(route.path)}$`));
  // The app-level error boundary (src/app/error.tsx) replaces the page on
  // a render crash; its title is the tell.
  await expect(page.getByText(/something went wrong|något gick fel/i)).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await expectNoHorizontalOverflow(page);
}

// A phone-width layout bug usually shows up as something wider than the
// screen: a long word, a fixed-width table, a row of buttons that doesn't
// wrap. On desktop the document is what scrolls; on a phone the dashboard
// shell pins itself to the viewport and only `main` scrolls
// (src/app/dashboard/layout.tsx), so both are checked. 1px of slack for
// sub-pixel rounding.
export async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => {
    const found: string[] = [];
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) found.push(`document ${doc.scrollWidth}px > ${doc.clientWidth}px`);
    const main = document.querySelector("main");
    if (main && main.scrollWidth > main.clientWidth + 1) found.push(`main ${main.scrollWidth}px > ${main.clientWidth}px`);
    return found;
  });
  expect(overflow, "content wider than the viewport (horizontal scroll)").toEqual([]);
}

// While a sheet is open on a phone, SheetIndent (sheet-indent.tsx) scales
// the page behind it down to 0.94, and once the sheet closes it eases back
// to 1 over 400 ms. Measured inside that window every box is a few percent
// small: straight after a sheet's Add, each 44 px target read 42-43 px and
// failed M3. Waits for the indent's transition to finish. With a sheet still
// open the page stays scaled, but it's inert then and the checks skip it.
async function waitForSheetIndent(page: Page) {
  await page.waitForFunction(() => {
    const indent = document.querySelector('[data-slot="sheet-indent"]');
    return !indent || indent.getAnimations().length === 0;
  });
}

// DESIGN.md rule M3: every tap target is at least 44 x 44 CSS px on phones.
// Measures every visible button, link, input and checkbox/switch/tab/menu
// item. A control passes when its own box is big enough, or when the thing
// a finger actually hits is: an enclosing <label> or link/button (the whole
// row is the target), or an absolutely positioned ::before/::after that
// extends the hit area past a smaller visible control. Links inside running
// text are exempt (WCAG 2.5.8): an <a> whose parent block also holds text of
// its own. Call on every touch project (not desktop); mouse sizing is deliberately
// denser. `min` is the 44px of M3, with 0.5px of slack for sub-pixel layout.
export async function expectTouchTargets(page: Page, min = 44) {
  await waitForSheetIndent(page);
  const small = await page.evaluate((min) => {
    const selector = 'button, a[href], input:not([type="hidden"]), [role="checkbox"], [role="switch"], [role="tab"], [role="menuitem"], [role="button"], [role="option"]';
    const found: string[] = [];
    const big = (w: number, h: number) => w >= min - 0.5 && h >= min - 0.5;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      // Not rendered, or visually hidden (sr-only inputs, skip links): not a
      // target a finger can reach.
      if (style.visibility === "hidden" || style.display === "none" || rect.width <= 1 || rect.height <= 1) continue;
      if (el.closest("[hidden], [aria-hidden='true'], [inert]")) continue;
      if (el.matches("input[disabled], button[disabled]")) continue;
      if (big(rect.width, rect.height)) continue;

      // Enclosing label or interactive ancestor: the whole row is the target.
      const row = el.closest("label, a[href], button, [role='button'], [role='menuitem'], [role='tab']");
      if (row && row !== el) {
        const r = row.getBoundingClientRect();
        if (big(r.width, r.height)) continue;
      }
      // Pseudo-element hit area (e.g. `after:absolute after:-inset-2`).
      let extended = false;
      for (const pseudo of ["::before", "::after"]) {
        const ps = getComputedStyle(el, pseudo);
        if (ps.content === "none" || ps.position !== "absolute") continue;
        // A stretched pseudo (`inset-*`) can report `auto` for its size on
        // an <input>, so fall back to the box the offsets imply.
        const w = parseFloat(ps.width) || rect.width - parseFloat(ps.left) - parseFloat(ps.right);
        const h = parseFloat(ps.height) || rect.height - parseFloat(ps.top) - parseFloat(ps.bottom);
        if (big(w, h)) extended = true;
      }
      if (extended) continue;
      // Link inside running text. `data-running-text` marks one the parent's
      // own-text test below can't see (a comma-separated list with a single
      // entry has no text node of its own).
      if (el.tagName === "A") {
        if (el.hasAttribute("data-running-text")) continue;
        const parent = el.parentElement;
        const own = Array.from(parent?.childNodes ?? []).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
        if (own) continue;
      }
      const name = el.getAttribute("aria-label") || (el.textContent ?? "").trim().slice(0, 30) || el.getAttribute("name") || "";
      found.push(`<${el.tagName.toLowerCase()}${el.getAttribute("role") ? ` role=${el.getAttribute("role")}` : ""}> "${name}" ${Math.round(rect.width)}x${Math.round(rect.height)}`);
    }
    return found;
  }, min);
  expect(small, `tap targets under ${min}x${min}px (DESIGN.md M3)`).toEqual([]);
}

// DESIGN.md rule M3, the other half: neighbouring targets are at least 8 px
// apart and never overlap. expectTouchTargets only measures each control on
// its own, so a row of 44 px buttons packed into 24 px slots passed it
// (UX-19). Checks every visible button, link and input inside `scope`
// pairwise; a pair where one contains the other (a button in a label) is
// skipped. Call on touch projects.
export async function expectTargetsApart(scope: Locator, gap = 8) {
  await waitForSheetIndent(scope.page());
  const close = await scope.evaluate((root, gap) => {
    const els = Array.from(root.querySelectorAll<HTMLElement>('button, a[href], input:not([type="hidden"]), [role="checkbox"], [role="switch"], [role="option"]')).filter((el) => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return r.width > 1 && r.height > 1 && style.visibility !== "hidden" && !el.closest("[hidden], [aria-hidden='true']");
    });
    const label = (el: HTMLElement) => el.getAttribute("aria-label") || (el.textContent ?? "").trim().slice(0, 20) || el.tagName.toLowerCase();
    const found: string[] = [];
    for (let i = 0; i < els.length; i++) {
      for (let j = i + 1; j < els.length; j++) {
        const a = els[i];
        const b = els[j];
        if (a.contains(b) || b.contains(a)) continue;
        // The floating primary action (PrimaryAction, UX-40) is a layer over
        // the scrolling page, not a neighbour in it: content passes under it
        // by design, and main's extra bottom padding lets every row scroll
        // out from under it (asserted in large-title.spec.ts).
        if (!!a.closest("[data-primary-action]") !== !!b.closest("[data-primary-action]")) {
          const floating = (a.closest("[data-primary-action]") ?? b.closest("[data-primary-action]"))!;
          if (getComputedStyle(floating).position === "fixed") continue;
        }
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const dx = Math.max(rb.left - ra.right, ra.left - rb.right);
        const dy = Math.max(rb.top - ra.bottom, ra.top - rb.bottom);
        // Apart on either axis by the gap (0.5px of sub-pixel slack).
        if (Math.max(dx, dy) < gap - 0.5) found.push(`"${label(a)}" and "${label(b)}" are ${Math.round(Math.max(dx, dy))}px apart`);
      }
    }
    return found;
  }, gap);
  expect(close, `neighbouring tap targets under ${gap}px apart (DESIGN.md M3)`).toEqual([]);
}

// expectTouchTargets skips anything inside a `hidden` tab panel, and most of
// the budget UI lives in one, so a page's other tabs were never measured
// (UX-19). This measures the open tab, then clicks through every tab of every
// tablist on the page and measures each panel as it opens, then re-selects the
// tab that was open to begin with, so a screenshot taken afterwards shows the
// page's default state.
export async function expectTouchTargetsInTabs(page: Page, min = 44) {
  await expectTouchTargets(page, min);
  const lists = page.getByRole("tablist");
  const listCount = await lists.count();
  for (let l = 0; l < listCount; l++) {
    const tabs = lists.nth(l).getByRole("tab");
    const tabCount = await tabs.count();
    let original = -1;
    for (let t = 0; t < tabCount; t++) {
      const tab = tabs.nth(t);
      if ((await tab.getAttribute("aria-selected")) === "true") {
        original = t;
        continue;
      }
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await expectTouchTargets(page, min);
    }
    if (original >= 0) {
      await tabs.nth(original).click();
      await expect(tabs.nth(original)).toHaveAttribute("aria-selected", "true");
    }
  }
}

// Screenshots for humans and the UX scout (autopilot-scout `ux` lens).
// Off unless E2E_SCREENSHOT_DIR is set, so normal runs stay fast and write
// nothing. Named <project>-<locale>-<route>.png so a directory listing
// groups desktop/mobile and en/sv side by side.
export async function saveScreenshot(page: Page, testInfo: TestInfo, locale: Locale, route: UiRoute) {
  const dir = process.env.E2E_SCREENSHOT_DIR;
  if (!dir) return;
  // From the pattern, not the path, so a seeded id (which differs per
  // worker, e2e/seed-data.ts) doesn't change the file name between runs.
  const slug = route.pattern.replace(/^\//, "").replace(/[^a-z0-9]+/gi, "-").replace(/-$/, "") || "root";
  const file = path.join(dir, `${testInfo.project.name}-${locale}-${slug}.png`);
  fs.mkdirSync(dir, { recursive: true });

  // On a phone only `main` scrolls, so a plain fullPage screenshot stops at
  // the fold. Grow the viewport by main's hidden height for the shot (the
  // shell is sized with h-dvh, so main grows with it), then put it back.
  const viewport = page.viewportSize();
  const hidden = await page.evaluate(() => {
    const main = document.querySelector("main");
    return main ? main.scrollHeight - main.clientHeight : 0;
  });
  if (viewport && hidden > 0) await page.setViewportSize({ width: viewport.width, height: viewport.height + hidden });
  await page.screenshot({ path: file, fullPage: true, animations: "disabled" });
  if (viewport && hidden > 0) await page.setViewportSize(viewport);
}

// The planner's meals and the recipe list's recipes are rows that open a
// sheet of labelled actions (Mark as cooked, Edit recipe, …). Taps the
// visible row whose name is exactly `name` (the last one, when an earlier
// row of another spec repeats it) and returns the sheet, which is titled
// with that name.
//
// The row opens its sheet only through React's handler, and the sheet is a
// Dialog that pushes a history entry as it opens, so wait for both before
// the tap, as openRecipesTab does: a tap before hydration does nothing, and
// a sheet opened before the router has patched history.replaceState is
// closed again by the router's first commit (MAINT-68). Most callers get
// here straight after a plain goto: on a loaded runner a planner row
// tapped that way had its sheet never show (MAINT-119).
export async function openRowSheet(page: Page, name: string) {
  const row = page.getByRole("main").getByText(name, { exact: true }).filter({ visible: true }).last();
  await expectHydrated(row);
  await expectRouterPatched(page);
  await row.click();
  const sheet = page.getByRole("dialog", { name, exact: true });
  await expect(sheet).toBeVisible();
  return sheet;
}

/** Waits until every dialog is closed and the history.back() the last one
 * took its entry off with has landed. A dialog closed from the UI (a
 * submit, Undo removing the row it edits) does that back() asynchronously
 * (src/components/ui/dialog-history.ts, which marks <html> until it
 * lands): a page.reload() issued before then races it and comes back
 * net::ERR_ABORTED, and a router.push() issued before then is undone by it
 * and has to be stepped forward onto again (MAINT-101). Call it before a
 * reload or a scripted navigation that follows a dialog closing. */
export async function waitForDialogHistory(page: Page) {
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveAttribute(DIALOG_BACK_PENDING_ATTR);
}

/** waitForDialogHistory, then waits until the page behind the closed sheet
 * is back at rest. On a phone it's drawn at 0.94 while a sheet is open
 * (sheet-indent.tsx) and eases back to full size over 400 ms after. A tap
 * whose press and release straddle a frame of that ease is released a few
 * pixels from where it was pressed, so no click reaches the control: a tick
 * straight after adding a task through the sheet went nowhere on a loaded
 * run (MAINT-116, as in MAINT-100). Call it before tapping the page after a
 * sheet closes. At rest the indent has no transform at all; mid-ease it's a
 * matrix. A row the sheet added is still gliding in (and pushing the rows
 * below it down) for a moment after, on a desktop too, where there is no
 * indent to wait for, so it also waits for the list (waitForGlidesDone). */
export async function waitForSheetClosed(page: Page) {
  await waitForDialogHistory(page);
  await expect
    .poll(() => page.locator('[data-slot="sheet-indent"]').evaluate((el) => getComputedStyle(el).transform))
    .toBe("none");
  await waitForGlidesDone(page);
}

/** Waits until an opening sheet has finished sliding in. Call it before
 * tapping a button in a sheet that has just opened.
 *
 * MAINT-146: click() is meant to wait for that itself, but it takes the
 * same box in two frames running as "stable", and on a cold page it has
 * pressed 67 ms into the 150 ms slide, the button still 16 px below its
 * resting place. It checks what is under the pointer at the press only. If
 * the sheet slides on before the release, the button is no longer there, the
 * browser sends the click to the footer around both buttons, and the sheet
 * stays open with click() reporting success. */
export async function waitForSheetSettled(sheet: Locator) {
  // As waitForGlidesDone: a loaded runner's frames can stretch the slide.
  await expect.poll(() => sheet.evaluate((el) => el.getAnimations().length), { timeout: 20_000 }).toBe(0);
}

/** Clicks an option in a combobox's popup list, once the list has finished
 * opening. Call it where the click comes straight after typing in the field.
 *
 * MAINT-145: a click() that finds the list still sliding in gives up ("element
 * is not stable") and tries again, and each new try first scrolls the option
 * to another edge of the window (bottom, middle, top), in view or not. On a
 * page taller than the window that scrolls the page behind the dialog, and the
 * list, which is placed on the page, goes with it until Base UI puts it back
 * under its field a frame later. The press lands on the option where it was
 * carried to; if that frame falls before the release, the option is gone from
 * under the pointer, nothing is picked, and the list stays open over the
 * dialog with click() reporting success. A list at rest is clicked on the
 * first try, which scrolls nothing that is in view. */
export async function pickComboboxOption(option: Locator) {
  await waitForSheetSettled(option.page().locator('[data-slot="combobox-content"]').filter({ has: option }));
  await option.click();
}

/** Waits until no row of a list that glides (use-flip-list.ts, every
 * animation it plays has an id starting "flip-") is still moving. A row
 * that arrives pushes the rows below it down, and they glide there over
 * 400 ms on a spring that overshoots, so a tick aimed at one of them right
 * after relies on Playwright's "stable" check catching a box that is
 * slowing to turn back. MAINT-129: the task-sheet test ticked the row the
 * added task had just pushed down, and in 33 of 40 loaded runs that click
 * started while the row was still gliding. Call it before tapping a row
 * of a list that has just changed. */
export async function waitForGlidesDone(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.getAnimations().some((animation) => animation.id.startsWith("flip-") && animation.playState === "running"),
      ),
      // As expectHydrated: a glide is 400 ms, but a loaded runner's frames
      // can stretch it, and a longer wait is no looser a check.
      { timeout: 20_000 },
    )
    .toBe(false);
}

/** UX-49: a delete that offers Undo only reaches the server once its toast
 * closes. Waits for that toast to show and go, and for the request it sends
 * to finish, so a reload after it sees the row gone. */
export async function waitForUndoableDelete(page: Page, message: string | RegExp) {
  const toast = page.getByText(message);
  await expect(toast).toBeVisible();
  // Listen for the delete's Server Action before the toast can close: it goes
  // out the moment the toast times out. waitForLoadState("networkidle") can't
  // stand in for this, since it resolves at once when the page already reached
  // idle during its load, so a reload right after could beat the request and
  // see the state it should have changed as it was (MAINT-60: a prepped
  // portion not yet given back).
  const sent = page.waitForResponse(
    (response) => response.request().method() === "POST" && "next-action" in response.request().headers(),
    { timeout: 15_000 },
  );
  await expect(toast).toBeHidden({ timeout: 15_000 });
  await sent;
  await page.waitForLoadState("networkidle");
}

/** page.goto, then waits until React has revealed every streamed Suspense
 * boundary. goto resolves on `load`, but React 19.2 batches the reveals,
 * so on a loaded runner the page can still be showing a loading.tsx
 * skeleton (a pending boundary's `B:` template) while its content waits in
 * a hidden `S:` div outside main. Measuring then gets the skeleton or a
 * null box, and a bare getByText can match the hidden copy as well. Use it
 * before measuring a page's layout. */
export async function gotoRevealed(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => !document.querySelector("template[id^='B:'], div[hidden][id^='S:']"));
}

/** Waits until React has hydrated `target`. A click that lands before that
 * does nothing for a control driven by React state (a Base UI menu trigger
 * opens only through its handlers), and under a loaded run goto() can
 * return before hydration. Call it before the first click on such a control.
 *
 * React marks each element it takes over with a `__reactProps$…` key, but it
 * does that while it renders the hydration, before it commits it. A page
 * behind a loading.tsx hydrates as its own Suspense boundary, in slices, so
 * on a loaded runner the key can be there while the boundary's hydration is
 * still uncommitted, and React drops an event on such an element: a
 * shortcut's `x` that clicked a shopping row's checkbox in that window only
 * flipped the native box, and nothing moved to "In the cart" (MAINT-120).
 * So this also waits until the element's fiber is mounted, by the same test
 * React's event system uses (getNearestMountedFiber in react-dom): walking up
 * the fibers not yet committed twice, none may still be flagged Placement or
 * Hydrating (4098), and the walk must end at the HostRoot (tag 3). */
export async function expectHydrated(target: Locator) {
  await expect
    .poll(
      () =>
        target.evaluate((el) => {
          const keys = Object.keys(el);
          if (!keys.some((key) => key.startsWith("__reactProps"))) return false;
          const fiberKey = keys.find((key) => key.startsWith("__reactFiber"));
          type Fiber = { alternate: Fiber | null; flags: number; return: Fiber | null; tag: number };
          const fiber = fiberKey ? (el as unknown as Record<string, Fiber>)[fiberKey] : null;
          if (!fiber) return false;
          let node = fiber;
          let next: Fiber | null = fiber;
          while (next && !next.alternate) {
            node = next;
            if (node.flags & 4098) return false;
            next = node.return;
          }
          while (node.return) node = node.return;
          return node.tag === 3;
        }),
      {
        // The default 5 s covers the control streaming in behind a loading.tsx
        // skeleton and then the page's whole bundle hydrating, which on a loaded
        // runner has outlasted it twice in a row (MAINT-86: "Add first dinner"
        // on the phone project). Waiting longer is not a looser check: it still
        // passes only once React owns the element.
        timeout: 20_000,
      },
    )
    .toBe(true);
}

/** Waits until Next's app router has patched history.replaceState, which it
 * does in a passive effect after hydration. expectHydrated is not enough
 * before a click that changes history or the URL: a Dialog pushes a history
 * entry when it opens, and if that lands before the router's patch the
 * router's first commit rewrites the entry and the dialog is closed again
 * (MAINT-68: the Add-meal dialog opened and vanished, so the next locator
 * inside it waited out the 30 s timeout). Call it after expectHydrated and
 * before clicking a control that opens a dialog or switches a URL-driven tab. */
export async function expectRouterPatched(page: Page) {
  // "Not native code" is not enough (MAINT-72): src/components/ui/dialog-history.ts
  // wraps replaceState as soon as it is evaluated, before hydration, so the
  // check passed ~100 ms (more under load) before the router's patch landed
  // and the race it guards came back. The router's patch is the one that
  // tests the pushed state for `__NA`, which no other wrapper mentions.
  await expect
    .poll(() => page.evaluate(() => window.history.replaceState.toString().includes("__NA")), {
      timeout: 20_000, // as expectHydrated (MAINT-86): it runs right after it
    })
    .toBe(true);
}

/** Opens the meal planner's Recipes tab and waits until it is the open one.
 * The tab bar is server-rendered before it is interactive: under a loaded run
 * goto() returns before React has hydrated it, and a click that lands then
 * does nothing, so the recipes panel stays `hidden` and the next control
 * ("New recipe", the search box) is never found, a 30 s timeout.
 *
 * Hydrated is not enough. The tab is driven by useSearchParams, and the tab
 * click changes the URL with history.replaceState, which Next's app router
 * only patches (so that useSearchParams follows) in a passive effect after
 * hydration. A click in that gap changes the URL and nothing else, and the
 * tab stays unselected. So wait for the tab to be hydrated and replaceState
 * to be patched (no longer native code), click, then assert the tab took,
 * before reaching for anything inside the panel.
 *
 * Nor is a patched router (MAINT-126, MAINT-85). The planner below the tab
 * bar is its own Suspense boundary and can stream and hydrate after the bar.
 * When the week has today's card and it's below the fold (a phone, late in
 * the week, once another spec has planned a meal in this worker's
 * household), hydrating the planner scrolls `main` to it (UX-21), and a
 * click aimed at the tab just before that lands on whatever moved under it:
 * the tab stayed unselected. That jump happens in the commit that hydrates
 * the planner (a layout effect in week-planner.tsx), so wait for every
 * streamed boundary to be revealed and, when there is a today's card, for
 * it to be hydrated. Playwright then scrolls the tab back into view itself. */
export async function openRecipesTab(page: Page) {
  const tab = page.getByRole("tab", { name: "Recipes" });
  await expectHydrated(tab);
  await expectRouterPatched(page);
  await page.waitForFunction(() => !document.querySelector("template[id^='B:'], div[hidden][id^='S:']"));
  const today = page.getByRole("main").locator('[aria-current="date"]');
  if ((await today.count()) > 0) await expectHydrated(today.first());
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

function escape(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Holds every Server Action POST to `path` until release() is called, and
// counts the ones that have come back. Next sends a page's actions one at a
// time, so holding the first one holds the queue behind it too. Block the
// service worker in specs that use it (test.use({ serviceWorkers: "block" })),
// or an action can slip past page.route() (MAINT-138).
export async function holdServerActions(page: Page, path: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let answered = 0;
  const isAction = (request: { method(): string; headers(): Record<string, string> }) =>
    request.method() === "POST" && "next-action" in request.headers();
  // "response", not "requestfinished": the action's streamed RSC body can
  // stay open after the action itself has run and answered.
  page.on("response", (response) => {
    const request = response.request();
    if (isAction(request) && new URL(request.url()).pathname === path) answered++;
  });
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (isAction(route.request())) await gate;
      await route.continue();
    },
  );
  return { release, answered: () => answered };
}

/** Aborts every Server Action POST until `restore()`; page loads still work.
 * `dropped()` counts them, so a check can tell a refused save from one that
 * was never sent. With `"response"` the server gets the request and does the
 * work, and only its answer is lost. `after` lets that many through first,
 * for a tap that sends several. Block the
 * service worker in specs that use it, as for holdServerActions. */
export async function dropServerActions(page: Page, lose: "request" | "response" = "request", after = 0) {
  let count = 0;
  let passed = 0;
  const pattern = "**/*";
  const handler = async (route: Route) => {
    const request = route.request();
    if (request.method() !== "POST" || !("next-action" in request.headers())) return route.fallback();
    if (passed < after) {
      passed++;
      return route.fallback();
    }
    if (lose === "response") await route.fetch({ maxRedirects: 0 });
    count++;
    return route.abort("connectionfailed");
  };
  await page.route(pattern, handler);
  return { dropped: () => count, restore: () => page.unroute(pattern, handler) };
}

/** Watches a "Save & add another" form from before the save: `field` is one the
 * save empties, `submit` the button Enter presses. The returned check is true
 * if `field` was ever empty while `submit` was still disabled. The form then
 * looks ready for the next entry while Enter does nothing (MAINT-153). The gap
 * is short on a fast machine, so it's read on every DOM change, not polled. */
export async function watchEmptiedBeforeReady(field: Locator, submit: Locator) {
  const button = await submit.elementHandle();
  const seen = await field.evaluateHandle((input, button) => {
    const seen = { early: false };
    new MutationObserver(() => {
      const empty = (input as HTMLInputElement).value === "";
      if (empty && (button as HTMLButtonElement).disabled) seen.early = true;
    }).observe(document.body, { subtree: true, childList: true, attributes: true });
    return seen;
  }, button);
  return () => seen.evaluate(({ early }) => early);
}

// Offline (or every chunk replaced by a deploy): each script the page fetches
// from now on fails, until goOnline(). For the lazy-loading specs' "a failed
// chunk load says so, and the next tap retries". Block the service worker in
// those specs, or it fetches past page.route() (#766). `refused` is every URL
// that was turned away.
//
// goOnline() waits until every refused fetch has failed in the page before it
// lets scripts through (MAINT-122). A lazy dialog is several chunks, and
// Turbopack retries each failed one once, 200-600 ms later. The import (and
// so the error toast) fails as soon as one chunk gives up, while another's
// retry can still be on its way to being refused. A tap then joins that retry
// instead of fetching afresh, and fails again. A retry that fires after
// goOnline() goes through. Then it takes the route off rather than leaving it
// answering route.continue(): that makes the browser wait on this test
// process, one round trip per script, which under a loaded gate is what can
// push the retry past its 5 s (MAINT-71).
export async function failChunkLoads(page: Page) {
  const pattern = "**/_next/static/**/*.js";
  const refused = new Set<string>();
  const failing = new Set<Request>();
  let offline = true;
  page.on("requestfailed", (request) => failing.delete(request));
  const handler = (route: Route) => {
    if (!offline) return route.continue();
    refused.add(route.request().url());
    failing.add(route.request());
    return route.abort();
  };
  await page.route(pattern, handler);
  const goOnline = async () => {
    // Checking and flipping in the same callback leaves no gap for one more
    // fetch to be refused after the check.
    await expect
      .poll(() => {
        if (failing.size === 0) offline = false;
        return offline;
      })
      .toBe(false);
    await page.unroute(pattern, handler);
  };
  return { refused, goOnline };
}

/** Clicks a swipeable row's Edit or Delete the way the current viewport
 * shows it. From `sm` up that's the row's own icon button, named `button`;
 * on a phone those icons are hidden (the row's left swipe shows them) and
 * the row's ⋯, named `menu` (RowActionsMenu), reaches the same button. Not
 * for an unticked shopping row on the landscape and tablet projects, which
 * has only the ⋯ too (UX-219). */
export async function clickRowAction(
  page: Page,
  { button, menu, item }: { button: string; menu: string; item: "Edit" | "Delete" },
) {
  if ((page.viewportSize()?.width ?? 1280) >= 640) {
    await page.getByRole("button", { name: button, exact: true }).click();
    return;
  }
  await page.getByRole("button", { name: menu, exact: true }).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

/** Budget redesign (Oct 2026): the Setup tab's Bills & income card has one
 * Add button, a menu that asks which kind of amount to add. Opens that menu
 * and picks `item`, which opens the dialog for it (the recurring item, planned
 * bill or planned income dialog, titled as before). The page must already be
 * on the Setup tab (`?tab=manage`). */
export async function addBillOrIncome(
  page: Page,
  item: "Repeats regularly" | "One-off bill" | "One-off income",
) {
  const add = page
    .getByRole("main")
    .getByRole("region", { name: "Bills & income" })
    .getByRole("button", { name: "Add", exact: true });
  await expectHydrated(add);
  await expectRouterPatched(page);
  await add.click();
  await page.getByRole("menuitem", { name: item }).click();
}

/** Insights' expenses card leads with the donut and folds every category's
 * row (its limit meter, "vs usual" and link) behind "All categories, with
 * limits" (Oct 2026). Opens it, for a spec about those rows. */
export async function openAllCategories(page: Page) {
  await page.getByRole("main").getByText("All categories, with limits").filter({ visible: true }).click();
}

/** UX-153, DESIGN.md Hierarchy: exactly one solid `bg-primary` button or
 * link in the page content. Reads the variant through its background
 * token, the way one-primary-action.spec.ts does. */
export async function expectOnePrimaryAction(page: Page) {
  const primary = page.getByRole("main").locator(':is(button, a)[class~="bg-primary"]:visible');
  await expect(primary).toHaveCount(1);
}

/** UX-159: the shopping list's ⋯ menu keeps what ends a trip on top and the
 * rest behind its "List settings" submenu. With the menu already open, opens
 * the submenu and picks `item` from it. */
export async function clickListSetting(page: Page, item: string, listSettings = "List settings") {
  const submenuTrigger = page.getByRole("menuitem", { name: listSettings, exact: true });
  await expectMenuSettled(submenuTrigger);
  await submenuTrigger.click();
  const menuItem = page.getByRole("menuitem", { name: item, exact: true });
  await expectMenuSettled(menuItem);
  await menuItem.click();
}

/** Waits until the menu holding `item` has finished its 100 ms open
 * animation. click() would wait for that itself, but by retrying: each
 * "element is not stable" is a failed attempt, and from its third attempt on
 * Playwright scrolls the target into view by force (to the bottom, the middle,
 * the top of the screen in turn) instead of only when it is off screen. A
 * menu locks scrolling for the user, not for a script, so on a page taller
 * than the screen that scrolls the window under the open menu, the menu
 * follows its button, and the pointer is left where the item used to be. The
 * "List settings" submenu opens on hover for a mouse (Base UI ignores the
 * mouse press itself), so it then never opens, or opens and closes again
 * with the item being clicked in it (MAINT-105: "not stable" twice, then
 * covered by the menu's backdrop, then detached, a 30 s timeout on the short
 * `landscape` screen). Whether a click needs that third attempt depends on
 * how the animation's frames fall, so wait it out before clicking. */
async function expectMenuSettled(item: Locator) {
  await expect.poll(() => item.evaluate((el) => (el.closest("[role=menu]") ?? el).getAnimations().length)).toBe(0);
}

// UX-158: the button that opens the menu holding "Create household". The
// seeded user has one household, so the phone header has no switcher and
// the item sits in the bottom bar's More menu; on desktop the sidebar's
// switcher still carries it.
export function createHouseholdMenuTrigger(page: Page, isMobile: boolean, moreLabel = "More") {
  return isMobile
    ? page.getByRole("navigation").getByRole("button", { name: moreLabel })
    : page.getByRole("complementary").getByRole("button", { name: /E2E Household/ });
}

// UX-172: the item page keeps its unit conversions behind a "Units"
// disclosure (a native <details>, so it works before hydration). Opens it
// unless it already is.
export async function openItemUnits(page: Page) {
  const details = page.getByRole("main").locator("details").filter({ has: page.getByRole("heading", { name: "Units", level: 2 }) });
  if ((await details.getAttribute("open")) === null) {
    await details.locator("summary").click();
  }
  await expect(details).toHaveAttribute("open", "");
}

// Opens the notification bell's panel (the sidebar's bell on desktop, More →
// Notifications on a phone) and returns the control that opened it, which
// carries the unread count.
export async function openBell(page: Page, isMobile: boolean) {
  const { title } = en.notifications;
  await page.goto("/dashboard/inventory");
  if (!isMobile) {
    const bell = page.getByRole("complementary").getByRole("button", { name: new RegExp(title) });
    await expectHydrated(bell);
    await bell.click();
    return bell;
  }
  const more = page.getByRole("navigation").getByRole("button", { name: new RegExp(`${en.nav.more}$`) });
  await expectHydrated(more);
  await more.click();
  const trigger = page.getByRole("menuitem", { name: new RegExp(`^${title}`) });
  await trigger.click();
  return trigger;
}

/** How many px of `target` are cut off, by the edge of the menu panel it is
 * in (which clips) or of the screen: 0 or less is all in view. Poll it, and
 * allow less than 0.5.
 *
 * Not `toBeInViewport({ ratio: 1 })` (MAINT-141): a menu is placed with
 * `transform: translate()` on device pixels, which are fractions of a CSS px
 * on a phone (1/2.625 on the Pixel 7). At some heights the browser's sums on
 * that translate round a float32 step short, and something wholly in view
 * reads 0.99999994. */
export async function cutOff(target: Locator) {
  return target.evaluate((el) => {
    const panel = el.closest('[role="menu"]')!;
    // Still sliding in: not yet where it ends up.
    if (panel.getAnimations().length > 0) return Infinity;
    const box = el.getBoundingClientRect();
    const clip = panel.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    return Math.max(
      Math.max(clip.left, 0) - box.left,
      Math.max(clip.top, 0) - box.top,
      box.right - Math.min(clip.right, clientWidth),
      box.bottom - Math.min(clip.bottom, clientHeight),
    );
  });
}

// The shortcut listener attaches on hydration, which a press right after
// page.goto can beat. Press again only while the palette isn't up, so a slow
// hydration doesn't toggle it open and shut.
//
// Open, not just visible (MAINT-99). The palette's chunk is lazy (PERF-27),
// so it can show up between the isVisible() check and the press, and that
// press then closes it. A closing sheet stays visible while it slides out
// (about 100 ms on desktop, long enough on a phone for the arrow keys and
// a fill to pass), so toBeVisible handed back a palette that was on its
// way out, and the next thing asked of it was never there. Base UI puts
// `data-open` on the popup only while it's open and swaps it for
// `data-closed` the moment it starts to close, so a press that closed it
// fails this check and the loop opens it again.
/** Opens the ⌘K / Ctrl+K command palette and returns it. */
export async function openPalette(page: Page) {
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(async () => {
    if (!(await palette.isVisible())) await page.keyboard.press("ControlOrMeta+k");
    await expect(palette).toHaveAttribute("data-open", "", { timeout: 1000 });
  }).toPass();
  return palette;
}
