import { expect, test, type Locator } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { format } from "@/lib/i18n/format";
import { unique, uniqueId, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import {
  dismissCookieNotice,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectTouchTargets,
  openRowSheet,
} from "./ui";

// GAP-113: a web address written in a note is a link, on the household notes
// board, in a recipe's notes and in the same notes on Cook mode's first step.

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

/** The link for `address`, checked for its target, `href` and `rel`. */
async function expectLink(scope: Locator, label: string, address: string) {
  const link = scope.getByRole("link", { name: format(label, { address }), exact: true });
  await expect(link).toBeVisible();
  await expect(link).toHaveText(address);
  await expect(link).toHaveAttribute("href", address);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  return link;
}

test("an address in a board note is a link, and the note keeps its line breaks", async ({ page, isMobile }) => {
  const t = en.household.notes;
  const tag = uniqueTag();
  // One unbroken run, far wider than a phone.
  const long = `https://example.com/${tag}/${"menu".repeat(40)}`;
  const short = `http://example.com/${tag}`;
  const body = `School lunch:\n${long}\nSign up (${short}).`;

  try {
    await page.goto("/dashboard/household?tab=notes");
    const main = page.getByRole("main");
    const field = main.getByRole("textbox", { name: t.bodyLabel });
    await expectHydrated(field);
    await field.fill(body);
    await main.getByRole("button", { name: t.add, exact: true }).click();

    const row = main.getByRole("listitem").filter({ hasText: tag });
    await expect(row).toBeVisible();
    await page.reload();
    await expectLink(row, t.linkAriaLabel, long);
    // The bracket and full stop after it aren't part of the address.
    await expectLink(row, t.linkAriaLabel, short);
    await expect(row.getByRole("link")).toHaveCount(2);

    const text = row.getByRole("paragraph").filter({ hasText: "School lunch:" });
    expect(await text.innerText()).toBe(body);
    await expectNoHorizontalOverflow(page);
    // The card itself must not scroll or clip the address either.
    expect(await text.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    if (isMobile) await expectTouchTargets(page);
  } finally {
    await withDb((db) =>
      db.query(`DELETE FROM "HouseholdNote" WHERE "householdId" = $1 AND body LIKE $2`, [
        E2E_HOUSEHOLD.id,
        `%${tag}%`,
      ]),
    );
  }
});

test("an address in a recipe's notes is a link on the sheet and in Cook mode", async ({ page, context }) => {
  const label = en.mealPlanning.recipeNotesLinkAriaLabel;
  const recipeId = uniqueId("note-links");
  const name = unique("Linked stew");
  const address = `https://example.com/${"video".repeat(30)}`;
  await withDb((db) =>
    db.query(
      `INSERT INTO "Recipe" (id, "householdId", name, instructions, notes) VALUES ($1, $2, $3, 'Simmer', $4)`,
      [recipeId, E2E_HOUSEHOLD.id, name, `Watch ${address}.\nHalf the salt`],
    ),
  );

  try {
    // Nothing leaves the test machine when the link is opened below.
    await context.route("https://example.com/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>Video</title>" }),
    );
    await page.goto("/dashboard/meal-planning?tab=recipes");
    await page.getByRole("searchbox", { name: /Search recipes/ }).fill(name);
    const sheet = await openRowSheet(page, name);
    await expectLink(sheet, label, address);
    await expectNoHorizontalOverflow(page);

    await sheet.getByRole("button", { name: "Cook", exact: true }).click();
    const cook = page.getByRole("dialog", { name: `Cooking ${name}` });
    const link = await expectLink(cook, label, address);
    await expectNoHorizontalOverflow(page);
    const notes = cook.getByRole("paragraph").filter({ hasText: "Half the salt" });
    expect(await notes.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

    // Opens beside the app: the cook keeps their place and no step is ticked.
    const opened = context.waitForEvent("page", { timeout: 20_000 });
    await link.click();
    const tab = await opened;
    await expect(tab).toHaveURL(address, { timeout: 20_000 });
    await tab.close();
    await expect(cook.getByRole("button", { name: "Simmer" })).toHaveAttribute("aria-pressed", "false");
  } finally {
    await withDb((db) =>
      db.query(`DELETE FROM "Recipe" WHERE id = $1 AND "householdId" = $2`, [recipeId, E2E_HOUSEHOLD.id]),
    );
  }
});
