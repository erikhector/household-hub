import { expect, test } from "@playwright/test";
import { uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_MEMBER, STORAGE_STATE, STORAGE_STATE_SV } from "./seed";
import { dismissCookieNotice, expectNoHorizontalOverflow, expectTargetsApart, gotoRevealed, LOCALES } from "./ui";

// UX-227 (DESIGN.md M9): on a tablet or a phone in landscape, a long task
// title showed "…" and then the top half of its next line behind the
// "Overdue" badge: the clamp sat on the button that is 44 px tall for the
// finger, and one clamped line is shorter than that. It also runs on the
// `tablet` and `landscape` projects (playwright.config.ts), where it broke.
// The phone at 200% text is in ux-227.mobile.spec.ts.
const LONG = "Vacuum the living room, the hallway and both bedrooms, then mop the kitchen floor before the guests arrive";

const TEXT = {
  en: { tick: (title: string) => `Mark ${title} as done`, overdue: /^Overdue · \d+ days$/ },
  sv: { tick: (title: string) => `Markera ${title} som klar`, overdue: /^Försenad · \d+ dagar$/ },
} as const;

for (const locale of LOCALES) {
  test.describe(`long task titles (${locale})`, () => {
    // Signed in, the language comes from the account (see smoke.spec.ts).
    test.use({ storageState: locale === "sv" ? STORAGE_STATE_SV : STORAGE_STATE });

    test("an overdue task's long title shows whole lines only, above its badge", async ({ page, context, baseURL }, testInfo) => {
      await dismissCookieNotice(context, baseURL!);
      const tag = uniqueTag();
      // A repeating task has a third icon (Skip), so its title has least room.
      const tasks = [
        { id: uniqueId("e2e-ux227"), title: `${LONG} ${tag} once`, repeat: null },
        { id: uniqueId("e2e-ux227"), title: `${LONG} ${tag} weekly`, repeat: 7 },
      ];
      await withDb(async (client) => {
        for (const { id, title, repeat } of tasks) {
          await client.query(
            `INSERT INTO "HouseholdTask" (id, "householdId", title, "assignedToMemberId", "dueDate", "recurrenceIntervalDays", "createdAt")
             VALUES ($1, $2, $3, $4, CASE WHEN $5::int IS NULL THEN CURRENT_DATE - 6 END, $5::int, now() - interval '6 days')`,
            [id, E2E_HOUSEHOLD.id, title, E2E_MEMBER, repeat],
          );
        }
      });
      try {
        await gotoRevealed(page, "/dashboard/tasks");
        const main = page.getByRole("main");
        for (const { title } of tasks) {
          const button = main.getByRole("button", { name: title, exact: true });
          await expect(button).toBeVisible();
          const row = main
            .getByRole("checkbox", { name: TEXT[locale].tick(title) })
            .locator("xpath=ancestor::*[@data-shortcut-row][1]");
          const badge = (await row.getByText(TEXT[locale].overdue).boundingBox())!;

          // The lines the text is laid out in, against the box that clips
          // them: each is wholly inside it or wholly below it.
          const { clip, lines } = await button.evaluate((el) => {
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            const text = walker.nextNode()!;
            let clipper = text.parentElement!;
            while (clipper !== el && getComputedStyle(clipper).overflowY === "visible") clipper = clipper.parentElement!;
            const range = document.createRange();
            range.selectNodeContents(text);
            const box = clipper.getBoundingClientRect();
            return {
              clip: { top: box.top, bottom: box.bottom },
              lines: [...range.getClientRects()].map((r) => ({ top: r.top, bottom: r.bottom })),
            };
          });
          expect(lines.length, "the title is too long for one line").toBeGreaterThan(1);
          const cut = lines.filter((line) => line.top < clip.bottom - 1 && line.bottom > clip.bottom + 1);
          expect(cut, "no line of the title is cut through").toEqual([]);
          expect(clip.bottom, "the title ends above the badge").toBeLessThanOrEqual(badge.y + 0.5);

          // M3 is a touch rule; the desktop project, with a mouse, is denser.
          if (testInfo.project.name !== "desktop") {
            expect((await button.boundingBox())!.height, "the title is a 44 px target").toBeGreaterThanOrEqual(44);
            await expectTargetsApart(row);
          }
        }
        await expectNoHorizontalOverflow(page);
        await testInfo.attach("tasks", { body: await page.screenshot(), contentType: "image/png" });
      } finally {
        await withDb((client) =>
          client.query(`DELETE FROM "HouseholdTask" WHERE "householdId" = $1 AND id = ANY($2)`, [
            E2E_HOUSEHOLD.id,
            tasks.map((task) => task.id),
          ]),
        );
      }
    });
  });
}
