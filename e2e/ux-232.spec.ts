import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format, plural } from "@/lib/i18n/format";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { E2E_SHOPPING_LIST } from "./seed-data";
import {
  clickListSetting,
  dismissCookieNotice,
  dropServerActions,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  expectTouchTargets,
  waitForDialogHistory,
} from "./ui";

// UX-232 (DESIGN.md M1, M3): the review step of every bulk add is where the
// names get checked. Its ✕ was 16 px, 8 px from the unit field, the name had
// 120 px at 320 px, and the rows scrolled in a box inside the scrolling
// sheet. Only the dropped-import tests save anything, in a list of their own.

// No service worker: a fresh page's Server Action can slip past page.route()
// while the app's worker is around (MAINT-138, budget-hide-amounts.spec.ts).
test.use({ serviceWorkers: "block" });

const LONG_NAME = "crushed tomatoes with basil";
const NAMES = [LONG_NAME, "milk", "batteries", "bread", "butter", "coffee", "rice", "paper towels"];

const locales = [
  { code: "en", dict: en, state: STORAGE_STATE },
  { code: "sv", dict: sv, state: STORAGE_STATE_SV },
] as const;
type Dict = (typeof locales)[number]["dict"];

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

/** Opens one of the inventory header's dialogs: from its ⋯ menu on a phone,
 * by its own button from `sm`. */
async function openFromInventory(page: Page, isMobile: boolean, dict: Dict, label: string) {
  await page.goto("/dashboard/inventory");
  const main = page.getByRole("main");
  const opener = isMobile
    ? main.getByRole("button", { name: dict.inventory.moreInventoryActions, exact: true })
    : main.getByRole("button", { name: label, exact: true });
  await expectHydrated(opener);
  await expectRouterPatched(page);
  await opener.click();
  if (isMobile) await page.getByRole("menuitem", { name: label, exact: true }).click();
}

/** Opens "Import list" from a shopping list's ⋯ menu. */
async function openImportList(page: Page, dict: Dict, listId: string) {
  await page.goto(`/dashboard/shopping-list/${listId}`);
  const more = page.getByRole("button", { name: dict.shoppingList.moreActions, exact: true });
  await expectHydrated(more);
  await expectRouterPatched(page);
  await more.click();
  await clickListSetting(page, dict.shoppingList.importList.triggerLabel, dict.shoppingList.menuListSettings);
}

/** A two-way switch tells a screen reader which side is on (M10). */
async function expectPressed(on: Locator, off: Locator) {
  await expect(on).toHaveAttribute("aria-pressed", "true");
  await expect(off).toHaveAttribute("aria-pressed", "false");
}

const settle = (dialog: Locator) =>
  dialog.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));

/** The sheet is the only thing that scrolls: nothing inside it (but a
 * textarea) is a scroll box of its own. */
async function expectOneScroller(dialog: Locator) {
  const nested = await dialog.locator('[data-slot="dialog-body"]').evaluate((body) =>
    [...body.querySelectorAll<HTMLElement>("*")]
      .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.tagName !== "TEXTAREA")
      .map((el) => el.className),
  );
  expect(nested, "scroll boxes inside the sheet").toEqual([]);
}

/** Targets, spacing and the name's line, at the phone's own width and at
 * 320 px. */
async function expectRowsFitPhone(page: Page, dialog: Locator, nameLabel: string) {
  const { height } = page.viewportSize()!;
  for (const width of [page.viewportSize()!.width, 320]) {
    await page.setViewportSize({ width, height });
    await settle(dialog);
    await expectTouchTargets(page);
    // Not the whole sheet at once: its rows scroll under the sticky footer
    // by design, which isn't two neighbours too close together.
    await expectTargetsApart(dialog.getByRole("list"));
    await expectTargetsApart(dialog.locator('[data-slot="dialog-footer"]'));
    const close = (await dialog.locator('[data-slot="dialog-close"]').boundingBox())!;
    const firstName = (await dialog.getByRole("textbox", { name: nameLabel, exact: true }).first().boundingBox())!;
    expect(firstName.y - (close.y + close.height), `first name clears the close button at ${width} px`).toBeGreaterThanOrEqual(7.5);
    await expectNoHorizontalOverflow(page);
    const names = await dialog.getByRole("textbox", { name: nameLabel, exact: true }).evaluateAll((inputs) =>
      inputs.map((input) => ({
        value: (input as HTMLInputElement).value,
        gap: input.closest("li")!.getBoundingClientRect().width - input.getBoundingClientRect().width,
        cut: input.scrollWidth - input.clientWidth,
      })),
    );
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(Math.abs(name.gap), `"${name.value}" spans its row at ${width} px`).toBeLessThanOrEqual(1);
      expect(name.cut, `"${name.value}" is shown whole at ${width} px`).toBeLessThanOrEqual(0);
    }
  }
}

/** From `sm` a row stays on one line. */
async function expectRowsOnOneLine(dialog: Locator, nameLabel: string, removeLabel: string) {
  const name = (await dialog.getByRole("textbox", { name: nameLabel, exact: true }).first().boundingBox())!;
  const remove = (await dialog.getByRole("button", { name: removeLabel, exact: true }).boundingBox())!;
  expect(remove.x).toBeGreaterThan(name.x + name.width);
  expect(remove.y).toBeLessThan(name.y + name.height);
}

const values = (dialog: Locator, label: string) =>
  dialog
    .getByRole("textbox", { name: label, exact: true })
    .evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));

for (const { code, dict, state } of locales) {
  test.describe(code, () => {
    test.use({ storageState: state });

    for (const flow of ["paste a list", "import list"] as const) {
      test(`${flow}: the review rows fit a phone, and ✕ removes only its own`, async ({ page, isMobile }, testInfo) => {
        const t = flow === "paste a list" ? dict.inventory.pasteList : dict.shoppingList.importList;
        const labels = flow === "paste a list" ? dict.inventory : dict.shoppingList.importList;
        if (flow === "paste a list") {
          await openFromInventory(page, isMobile, dict, t.triggerLabel);
        } else {
          await openImportList(page, dict, E2E_SHOPPING_LIST.id);
        }
        const paste = page.getByRole("dialog", { name: t.dialogTitle });
        const textTab = paste.getByRole("button", { name: t.pasteTabLabel, exact: true });
        const csvTab = paste.getByRole("button", { name: t.uploadTabLabel, exact: true });
        await expectPressed(textTab, csvTab);
        await csvTab.click();
        await expectPressed(csvTab, textTab);
        await textTab.click();
        await expectPressed(textTab, csvTab);
        await paste.getByRole("textbox").fill(NAMES.join("\n"));
        if (isMobile) {
          await settle(paste);
          await expectTargetsApart(paste);
        }
        await paste.getByRole("button", { name: t.parseButton, exact: true }).click();

        // The dialog retitles itself for the review step.
        const review = page.getByRole("dialog", { name: t.reviewTitle });
        await expect(review.getByRole("listitem")).toHaveCount(NAMES.length);
        expect(await values(review, labels.nameLabel)).toEqual(NAMES);
        await settle(review);
        await expectOneScroller(review);
        const removeLabel = (name: string) => format(t.removeRowAriaLabel, { name });
        if (isMobile) await expectRowsFitPhone(page, review, labels.nameLabel);
        else await expectRowsOnOneLine(review, labels.nameLabel, removeLabel(LONG_NAME));
        if (process.env.E2E_SCREENSHOT_DIR) {
          await page.screenshot({
            path: `${process.env.E2E_SCREENSHOT_DIR}/${testInfo.project.name}-${code}-${flow.replaceAll(" ", "-")}-review.png`,
          });
        }

        await review.getByRole("button", { name: removeLabel("batteries"), exact: true }).click();
        await expect(review.getByRole("listitem")).toHaveCount(NAMES.length - 1);
        expect(await values(review, labels.nameLabel)).toEqual(NAMES.filter((name) => name !== "batteries"));

        // At 200% text ✕ wraps under the unit instead of squeezing it away.
        if (isMobile) {
          await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
          const units = await review
            .getByRole("textbox", { name: labels.unitLabel, exact: true })
            .evaluateAll((inputs) => inputs.map((input) => input.scrollWidth - input.clientWidth));
          expect(Math.max(...units), "units shown whole at 200% text").toBeLessThanOrEqual(0);
          const past = await review
            .locator('[data-slot="dialog-body"]')
            .evaluate((body) => body.scrollWidth - body.clientWidth);
          expect(past, "the sheet doesn't scroll sideways at 200% text").toBeLessThanOrEqual(0);
        }
      });
    }

    // M5, M8: the button used to spin for good. A lost answer rejects just
    // like a lost request, so both show the same message.
    for (const lose of ["request", "response"] as const) {
      test(`import list: a lost ${lose} keeps the rows and says to check the list`, async ({ page }) => {
        const t = dict.shoppingList.importList;
        const listId = uniqueId("e2e-ux232");
        const names = [unique("Milk"), unique("Bread")];
        const saved = () =>
          withDb(async (client) => {
            const { rows } = await client.query<{ name: string }>(
              `SELECT name FROM "ShoppingListItem" WHERE "shoppingListId" = $1`,
              [listId],
            );
            return rows.map((row) => row.name).sort();
          });
        await withDb((client) =>
          client.query(`INSERT INTO "ShoppingList" (id, "householdId", name) VALUES ($1, $2, $3)`, [
            listId,
            E2E_HOUSEHOLD.id,
            unique("Import"),
          ]),
        );
        try {
          await openImportList(page, dict, listId);
          const paste = page.getByRole("dialog", { name: t.dialogTitle });
          await paste.getByRole("textbox").fill(["typo", names[1]].join("\n"));
          await paste.getByRole("button", { name: t.parseButton, exact: true }).click();
          const review = page.getByRole("dialog", { name: t.reviewTitle });
          // An edit made in the review step has to survive too.
          await review.getByRole("textbox", { name: t.nameLabel, exact: true }).first().fill(names[0]);

          const connection = await dropServerActions(page, lose);
          const importAll = review.getByRole("button", { name: format(plural(2, t.importAllButton), { count: 2 }), exact: true });
          await importAll.click();
          await expect(page.locator("[data-sonner-toast]").getByText(t.importUnconfirmedError)).toBeVisible();
          expect(connection.dropped()).toBe(1);
          await expect(importAll).toBeEnabled();
          expect(await values(review, t.nameLabel)).toEqual(names);
          await connection.restore();

          if (lose === "request") {
            expect(await saved()).toEqual([]);
            await importAll.click();
            await expect(review).toHaveCount(0);
          } else {
            await page.keyboard.press("Escape");
            await expect(review).toHaveCount(0);
          }
          // Either way the reloaded list holds each row once.
          await waitForDialogHistory(page);
          await page.reload();
          for (const name of names) {
            await expect(page.getByRole("checkbox", { name: new RegExp(`^${name}`) })).toHaveCount(1);
          }
          expect(await saved()).toEqual([...names].sort());
        } finally {
          await withDb((client) =>
            client.query(`DELETE FROM "ShoppingList" WHERE id = $1 AND "householdId" = $2`, [listId, E2E_HOUSEHOLD.id]),
          );
        }
      });
    }

    // The AI call is mocked at the Server Action POST, as in
    // recipe-photo-import.spec.ts, so no provider is contacted.
    test("shelf scan: the review rows and Not a match fit a phone", async ({ page, isMobile }, testInfo) => {
      const t = dict.inventory.aiShelfScan;
      const items = [
        { name: LONG_NAME, quantity: 2, matchedItemId: "m1", matchedItemName: `${LONG_NAME} and garlic`, previousQuantity: 1, previousUnit: "pcs" },
        { name: "milk", quantity: 1, matchedItemId: "m2", matchedItemName: "Milk", previousQuantity: 3, previousUnit: "l" },
        { name: "bread", quantity: 1 },
      ];
      await page.route(
        (url) => url.pathname.startsWith("/dashboard/inventory"),
        async (route) => {
          const request = route.request();
          if (request.method() !== "POST" || !(request.postData() ?? "").includes("data:image")) return route.continue();
          await route.fulfill({
            status: 200,
            contentType: "text/x-component",
            body: `0:{"a":"$@1","f":"","b":"e2e"}\n1:${JSON.stringify({ items })}\n`,
          });
        },
      );
      await openFromInventory(page, isMobile, dict, t.triggerLabel);
      const dialog = page.getByRole("dialog", { name: t.dialogTitle });
      const restock = dialog.getByRole("button", { name: t.modeRestockLabel, exact: true });
      const add = dialog.getByRole("button", { name: t.modeAddLabel, exact: true });
      await expectPressed(add, restock);
      await restock.click();
      await expectPressed(restock, add);
      if (isMobile) {
        await settle(dialog);
        await expectTargetsApart(dialog);
      }
      // A valid 1x1 PNG: fileToResizedDataUrl needs a decodable image.
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      // The file inputs sit beside the dialog, not in it; the second is the
      // photo library's.
      await page
        .locator('input[type="file"][accept="image/*"]:not([capture])')
        .setInputFiles({ name: "shelf.png", mimeType: "image/png", buffer: png });

      await expect(dialog.getByRole("listitem")).toHaveCount(items.length, { timeout: 20_000 });
      await settle(dialog);
      await expectOneScroller(dialog);
      if (isMobile) await expectRowsFitPhone(page, dialog, dict.inventory.nameLabel);
      if (process.env.E2E_SCREENSHOT_DIR) {
        await page.screenshot({ path: `${process.env.E2E_SCREENSHOT_DIR}/${testInfo.project.name}-${code}-shelf-review.png` });
      }

      // Only the first row stops being a match.
      const [first, second] = [dialog.getByRole("listitem").nth(0), dialog.getByRole("listitem").nth(1)];
      await first.getByRole("button", { name: t.unmatchButton, exact: true }).click();
      await expect(first.getByText(t.newItemLabel, { exact: true })).toBeVisible();
      await expect(second.getByRole("button", { name: t.unmatchButton, exact: true })).toBeVisible();
    });
  });
}

// The camera is a canvas showing whichever barcode the test sets, read by
// the real decoder; its WebAssembly comes from node_modules, not the CDN.
test("scan multiple: the queue and its review rows fit a phone", async ({ page, isMobile }) => {
  const t = en.inventory.bulkScan;
  const codes = { "4006381333931": LONG_NAME, "5901234123457": "milk" };
  await page.route(/zxing_reader\.wasm$/, (route) =>
    route.fulfill({
      contentType: "application/wasm",
      headers: { "access-control-allow-origin": "*" },
      body: readFileSync(path.resolve("node_modules/zxing-wasm/dist/reader/zxing_reader.wasm")),
    }),
  );
  // The product lookup, answered here so Open Food Facts isn't asked.
  await page.route(
    (url) => url.pathname.startsWith("/dashboard/inventory"),
    async (route) => {
      const request = route.request();
      const body = request.postData() ?? "";
      const code = Object.entries(codes).find(([digits]) => body.includes(digits));
      if (request.method() !== "POST" || !code) return route.continue();
      await route.fulfill({
        status: 200,
        contentType: "text/x-component",
        body: `0:{"a":"$@1","f":"","b":"e2e"}\n1:${JSON.stringify({ name: code[1], category: null })}\n`,
      });
    },
  );
  await page.addInitScript(() => {
    const camera = window as unknown as { shownBarcode: string };
    camera.shownBarcode = "";
    const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
    const PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];
    const invert = (bits: string) => [...bits].map((bit) => (bit === "1" ? "0" : "1")).join("");
    // EAN-13's bars: the first digit is spelt by which left digits are L or G.
    const bars = (code: string) => {
      const digits = [...code].map(Number);
      const left = digits.slice(1, 7).map((digit, i) =>
        PARITY[digits[0]][i] === "L" ? L[digit] : [...invert(L[digit])].reverse().join(""),
      );
      const right = digits.slice(7).map((digit) => invert(L[digit]));
      return `101${left.join("")}01010${right.join("")}101`;
    };
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext("2d")!;
      const draw = () => {
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        if (!camera.shownBarcode) return;
        ctx.fillStyle = "#000";
        [...bars(camera.shownBarcode)].forEach((bar, i) => {
          if (bar === "1") ctx.fillRect(130 + i * 4, 80, 4, 200);
        });
      };
      draw();
      setInterval(draw, 100);
      return canvas.captureStream(10);
    };
  });
  const show = (code: string) =>
    page.evaluate((shown) => {
      (window as unknown as { shownBarcode: string }).shownBarcode = shown;
    }, code);

  await openFromInventory(page, isMobile, en, t.triggerLabel);
  const dialog = page.getByRole("dialog", { name: t.dialogTitle });
  for (const [code, name] of Object.entries(codes)) {
    await show(code);
    await expect(dialog.getByRole("listitem").filter({ hasText: name })).toBeVisible({ timeout: 20_000 });
  }
  await show("");
  await settle(dialog);
  await expectOneScroller(dialog);
  if (isMobile) {
    await expectTouchTargets(page);
    await expectTargetsApart(dialog.getByRole("list"));
  }

  await dialog.getByRole("button", { name: t.doneScanning, exact: true }).click();
  const review = page.getByRole("dialog", { name: t.reviewTitle });
  await expect(review.getByRole("listitem")).toHaveCount(2);
  await settle(review);
  await expectOneScroller(review);
  const removeLabel = format(t.removeRowAriaLabel, { name: LONG_NAME });
  if (isMobile) await expectRowsFitPhone(page, review, en.inventory.nameLabel);
  else await expectRowsOnOneLine(review, en.inventory.nameLabel, removeLabel);

  await review.getByRole("button", { name: removeLabel, exact: true }).click();
  await expect(review.getByRole("listitem")).toHaveCount(1);
  expect(await values(review, en.inventory.nameLabel)).toEqual(["milk"]);
  await expect(
    review.getByRole("button", { name: format(plural(1, t.addAllButton), { count: 1 }), exact: true }),
  ).toBeEnabled();
});
