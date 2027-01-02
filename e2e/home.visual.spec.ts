import { expect, test } from "@playwright/test";
import { dismissCookieNotice, expectHydrated, gotoRevealed } from "./ui";

// UX-43a: Home compared pixel by pixel with a committed baseline. Runs only
// in the opt-in `visual` project (playwright.config.ts), on a Pixel 7 in the
// light theme and English. The PNG is made on the CI runner by
// .github/workflows/update-screenshots.yml; never commit one made locally.

// The greeting is picked by the browser's clock and zone after hydration.
test.use({ timezoneId: "UTC" });

test("Home looks as it did", async ({ page, context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  await page.clock.setFixedTime(new Date("2026-07-01T10:30:00Z"));
  await gotoRevealed(page, "/dashboard");

  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 1, name: /^Good morning, / })).toBeVisible({ timeout: 20_000 });
  await expectHydrated(main.getByRole("link").first());

  // The fourth card's top edge shows above the bottom bar, and which card it
  // is depends on the server's date: Squirrel Wrapped from 1 December to 15
  // January, the setup strip the rest of the year. Hidden rather than masked,
  // since a mask is drawn over the bottom bar too.
  const seasonalCard = main.locator('[data-slot="card"]').nth(3);
  await seasonalCard.evaluate((el) => {
    (el as HTMLElement).style.visibility = "hidden";
  });

  // Today's date under the greeting is rendered on the server, by its real
  // clock, which page.clock doesn't reach. A mask that matches nothing is
  // silently skipped, so check it's there.
  const today = main.locator("h1 + p");
  await expect(today).toBeVisible();

  await expect(page).toHaveScreenshot("home-mobile-light-en.png", {
    animations: "disabled",
    mask: [today],
  });
});
