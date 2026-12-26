import { expect, test } from "@playwright/test";
import { uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_MEMBER, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { dismissCookieNotice, expectNoHorizontalOverflow, gotoRevealed, LOCALES } from "./ui";

// UX-227 (DESIGN.md M9): with the phone's text at 200% the assignee badge
// left a task's title 59-88 px, and its words broke mid-letter ("Vatt / blon
// / vard"). The badge now drops under a title with too little room.
const TITLES = ["Dammsug", "Take out the recycling", "Vattna blommorna i vardagsrummet"];

for (const locale of LOCALES) {
  test.describe(`task titles at 200% text (${locale})`, () => {
    // Signed in, the language comes from the account (see smoke.spec.ts).
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });

    test("a title has at least half its row and shows whole words", async ({ page, context, baseURL }, testInfo) => {
      await dismissCookieNotice(context, baseURL!);
      const ids = TITLES.map(() => uniqueId("e2e-ux227-text"));
      await withDb(async (client) => {
        // The last one repeats, for the longest badge a row can carry.
        for (const [i, title] of TITLES.entries()) {
          await client.query(
            `INSERT INTO "HouseholdTask" (id, "householdId", title, "assignedToMemberId", "recurrenceIntervalDays", "createdAt")
             VALUES ($1, $2, $3, $4, $5, now() - interval '6 days')`,
            [ids[i], E2E_HOUSEHOLD.id, title, i === 0 ? null : E2E_MEMBER, i === 2 ? 10 : null],
          );
        }
      });
      try {
        await gotoRevealed(page, "/dashboard/tasks");
        await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
        // Set by TextScaleFlag once it sees the larger root size.
        await expect(page.locator("html")).toHaveAttribute("data-large-text", /.*/, { timeout: 20_000 });
        for (const title of TITLES) {
          const button = page.getByRole("main").getByRole("button", { name: title, exact: true });
          const m = await button.evaluate((el) => {
            const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
            const box = text.parentElement!;
            const range = document.createRange();
            // A word laid out on two lines has two rects.
            const broken = [...text.textContent!.matchAll(/\S+/g)].filter((word) => {
              range.setStart(text, word.index);
              range.setEnd(text, word.index + word[0].length);
              return range.getClientRects().length > 1;
            });
            const row = el.closest("[data-shortcut-row]")!;
            return {
              broken: broken.map((word) => word[0]),
              width: el.getBoundingClientRect().width,
              rowWidth: row.getBoundingClientRect().width,
              past: [...row.querySelectorAll<HTMLElement>("[data-slot=badge]")]
                .filter((badge) => badge.getBoundingClientRect().right > row.getBoundingClientRect().right)
                .map((badge) => badge.textContent),
              scrollWidth: box.scrollWidth,
              clientWidth: box.clientWidth,
              scrollHeight: box.scrollHeight,
              clientHeight: box.clientHeight,
            };
          });
          expect(m.width, `"${title}" has half its row`).toBeGreaterThanOrEqual(m.rowWidth / 2);
          expect(m.broken, `"${title}" breaks between words`).toEqual([]);
          expect(m.scrollWidth, `"${title}" is shown whole`).toBeLessThanOrEqual(m.clientWidth);
          expect(m.scrollHeight, `"${title}" is shown whole`).toBeLessThanOrEqual(m.clientHeight + 1);
          expect(m.past, "badges stay inside the row").toEqual([]);
        }
        await expectNoHorizontalOverflow(page);
        await testInfo.attach("tasks", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
      } finally {
        await withDb((client) =>
          client.query(`DELETE FROM "HouseholdTask" WHERE "householdId" = $1 AND id = ANY($2)`, [E2E_HOUSEHOLD.id, ids]),
        );
      }
    });
  });
}
