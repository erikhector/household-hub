import { expect, test, type Locator, type Page } from "@playwright/test";
import { mondayOf, unique, uniqueTag, withDb } from "./db";
import { E2E_HOUSEHOLD, STORAGE_STATE_SV } from "./seed";
import {
  dismissCookieNotice,
  expectNoHorizontalOverflow,
  expectTargetsApart,
  expectTouchTargets,
  openRowSheet,
  waitForDialogHistory,
} from "./ui";

// GAP-114: a dinner logged after its day asks which day it was cooked once
// it has leftovers, so they get the right eat-by date in Meal prep.

const DAY_MS = 24 * 60 * 60 * 1000;

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

const plus = (day: Date, days: number) => new Date(day.getTime() + days * DAY_MS);
const today = () => new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS);
// As the Prep tab and the dialog write a day: "Mon, Dec 28", in UTC.
const dayName = (day: Date) =>
  new Intl.DateTimeFormat("en", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(day);

// These dinners sit in the real current weeks, which other specs in this
// worker read, so each test takes its own rows away again.
let seeded: string | undefined;
test.afterEach(async () => {
  if (!seeded) return;
  const tag = seeded;
  seeded = undefined;
  await withDb(async (client) => {
    await client.query(`DELETE FROM "MealPlanEntry" WHERE id = $1`, [`e2e-entry-${tag}`]);
    // Its leftovers batch cascades with the recipe.
    await client.query(`DELETE FROM "Recipe" WHERE id = $1 AND "householdId" = $2`, [
      `e2e-recipe-${tag}`,
      E2E_HOUSEHOLD.id,
    ]);
    await client.query(
      `DELETE FROM "MealPlan" plan WHERE plan.id = $1 AND plan."householdId" = $2
         AND NOT EXISTS (SELECT 1 FROM "MealPlanEntry" entry WHERE entry."mealPlanId" = plan.id)`,
      [`e2e-plan-${tag}`, E2E_HOUSEHOLD.id],
    );
  });
});

/** Plans a dinner of a new two-step recipe on `day`, opens that week and
 * then the meal's sheet. */
async function openPlannedDinner(page: Page, name: string, day: Date) {
  const tag = uniqueTag();
  seeded = tag;
  const monday = mondayOf(day);
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO "Recipe" (id, "householdId", name, instructions) VALUES ($1, $2, $3, E'Chop the onion\nFry the onion')`,
      [`e2e-recipe-${tag}`, E2E_HOUSEHOLD.id, name],
    );
    await client.query(
      `INSERT INTO "MealPlan" (id, "householdId", "weekStartDate") VALUES ($1, $2, $3)
       ON CONFLICT ("householdId", "weekStartDate") DO NOTHING`,
      [`e2e-plan-${tag}`, E2E_HOUSEHOLD.id, monday],
    );
    await client.query(
      `INSERT INTO "MealPlanEntry" (id, "mealPlanId", date, "mealType", "recipeId")
       SELECT $1, plan.id, $2, 'DINNER', $3 FROM "MealPlan" plan
       WHERE plan."householdId" = $4 AND plan."weekStartDate" = $5`,
      [`e2e-entry-${tag}`, day, `e2e-recipe-${tag}`, E2E_HOUSEHOLD.id, monday],
    );
  });
  await page.goto(`/dashboard/meal-planning?week=${monday.toISOString().slice(0, 10)}`);
  return openRowSheet(page, name);
}

const batchCard = (page: Page, name: string) =>
  page.getByRole("listitem").filter({ has: page.getByRole("heading", { name, exact: true }) });

test("leftovers of a dinner logged two days late are dated by its planned day", async ({ page }, testInfo) => {
  const name = unique("Late chili");
  const planned = plus(today(), -2);
  await (await openPlannedDinner(page, name, planned)).getByRole("button", { name: "Mark as cooked" }).click();

  const dialog = page.getByRole("dialog", { name: "Mark as cooked" });
  const leftovers = dialog.getByRole("spinbutton", { name: "Portions left over" });
  const cookedOn = dialog.getByRole("group", { name: "Cooked on" });
  // Without leftovers the day would change nothing, so it isn't asked.
  await expect(leftovers).toBeVisible();
  await expect(cookedOn).toHaveCount(0);
  await leftovers.fill("0");
  await expect(cookedOn).toHaveCount(0);
  await leftovers.fill("2");
  await expect(cookedOn.getByRole("radio")).toHaveCount(2);
  await expect(cookedOn.getByRole("radio", { name: dayName(planned) })).toBeChecked();
  await expect(cookedOn.getByRole("radio", { name: "Today" })).not.toBeChecked();
  await expectNoHorizontalOverflow(page);
  if (testInfo.project.name !== "desktop") {
    await expectTouchTargets(page);
    await expectTargetsApart(cookedOn);
  }

  await dialog.getByRole("button", { name: "Mark as cooked" }).click();
  await waitForDialogHistory(page);
  await page.goto("/dashboard/meal-planning?tab=prep");
  // Tomorrow: three days after the day it was cooked, not after the tap.
  await expect(batchCard(page, name)).toContainText(`Eat by ${dayName(plus(planned, 3))}`);
  await expect(batchCard(page, name)).toContainText(dayName(planned));
});

test("Cook mode's Done starts on today, and the leftovers are dated now", async ({ page }) => {
  const name = unique("Moved chili");
  const planned = plus(today(), -2);
  const dialog = page.getByRole("dialog", { name: "Mark as cooked" });
  const cookedOn = dialog.getByRole("group", { name: "Cooked on" });
  async function finishInCookMode(sheet: Locator) {
    await sheet.getByRole("button", { name: "Cook", exact: true }).click();
    const cook = page.getByRole("dialog", { name: `Cooking ${name}` });
    await cook.getByRole("button", { name: "Next step" }).click();
    await cook.getByRole("button", { name: "Next step" }).click();
    await cook.getByRole("button", { name: "Done — mark as cooked" }).click();
    await dialog.getByRole("spinbutton", { name: "Portions left over" }).fill("2");
    await expect(cookedOn.getByRole("radio", { name: "Today" })).toBeChecked();
  }
  await finishInCookMode(await openPlannedDinner(page, name, planned));

  // Closed and opened from the row's own button, it's the planned day again:
  // the two share this dialog.
  await page.keyboard.press("Escape");
  await waitForDialogHistory(page);
  await (await openRowSheet(page, name)).getByRole("button", { name: "Mark as cooked" }).click();
  await dialog.getByRole("spinbutton", { name: "Portions left over" }).fill("2");
  await expect(cookedOn.getByRole("radio", { name: dayName(planned) })).toBeChecked();
  await page.keyboard.press("Escape");
  await waitForDialogHistory(page);
  await finishInCookMode(await openRowSheet(page, name));

  const before = today();
  await dialog.getByRole("button", { name: "Mark as cooked" }).click();
  await waitForDialogHistory(page);
  const after = today();
  await page.goto("/dashboard/meal-planning?tab=prep");
  // One day, unless midnight UTC passed while it was being saved.
  const eatBy = [before, after].map((day) => `Eat by ${dayName(plus(day, 3))}`);
  await expect(batchCard(page, name)).toContainText(new RegExp(eatBy.join("|")));
});

test("today's dinner isn't asked which day it was cooked", async ({ page }) => {
  // The browser's clock is held on the dinner's day, so midnight passing
  // mid-test can't turn it into yesterday's.
  const day = today();
  await page.clock.setFixedTime(new Date(day.getTime() + DAY_MS / 2));
  const name = unique("Tonight's chili");
  await (await openPlannedDinner(page, name, day)).getByRole("button", { name: "Mark as cooked" }).click();

  const dialog = page.getByRole("dialog", { name: "Mark as cooked" });
  await dialog.getByRole("spinbutton", { name: "Portions left over" }).fill("2");
  await expect(dialog.getByRole("spinbutton", { name: "Portions left over" })).toHaveValue("2");
  await expect(dialog.getByRole("group", { name: "Cooked on" })).toHaveCount(0);
});

test.describe("in Swedish", () => {
  // Signed in, the language is the account's, so this is the Swedish user.
  test.use({ storageState: STORAGE_STATE_SV });

  test("asks which day it was cooked", async ({ page }) => {
    const name = unique("Sen chili");
    await (await openPlannedDinner(page, name, plus(today(), -2))).getByRole("button", { name: "Markera som lagad" }).click();

    const dialog = page.getByRole("dialog", { name: "Markera som lagad" });
    await dialog.getByRole("spinbutton", { name: "Portioner över" }).fill("2");
    const cookedOn = dialog.getByRole("group", { name: "Lagad" });
    await expect(cookedOn.getByRole("radio", { name: /^(Mån|Tis|Ons|Tors|Fre|Lör|Sön) \d+ / })).toBeChecked();
    await expect(cookedOn.getByRole("radio", { name: "Idag" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
