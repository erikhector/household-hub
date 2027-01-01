import { expect, test } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { E2E_WORKER } from "./seed-data";
import { dismissCookieNotice, expectHydrated, expectRouterPatched, waitForDialogHistory } from "./ui";

// UX-144: a weekly-or-longer chore keeps a fixed anchor day, and editing its
// interval moves that anchor to the day of the edit (`recurrenceAnchorAt`).
// The row is back-dated in Postgres to a daily chore created 10 days ago, so
// the old "anchor = createdAt" rule would put the first weekly occurrence
// after a tick today 4 days out (created + 14), while the re-set anchor makes
// it a full week out (today + 7).
const ZONE = "Europe/Stockholm";
test.use({ timezoneId: ZONE });

const ID_PREFIX = `e2e-anchor-w${E2E_WORKER}-`;

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

// Only this household's rows, and only the ones this spec made.
test.afterEach(async () => {
  await withDb((client) =>
    client.query(`DELETE FROM "HouseholdTask" WHERE "householdId" = $1 AND id LIKE $2`, [
      E2E_HOUSEHOLD.id,
      `${ID_PREFIX}%`,
    ]),
  );
});

// The day `offsetDays` after the local day `from` falls on, as the app labels
// it. Counts calendar days in the zone, not 24 h spans: the app schedules on
// local days, and Europe/Stockholm falls back on 25 Oct 2026, so "+ 7 x 24 h"
// lands a day early in the first local hour after midnight (and a day late in
// the last hour before it across a spring-forward).
const dayLabel = (from: Date, offsetDays: number) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "numeric",
    year: "numeric",
    timeZone: ZONE,
  }).formatToParts(from);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  // Noon UTC keeps the shifted date on the same calendar day in UTC.
  const shifted = new Date(Date.UTC(part("year"), part("month") - 1, part("day") + offsetDays, 12));
  return new Intl.DateTimeFormat("en", { day: "numeric", month: "short", timeZone: "UTC" }).format(shifted);
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// The local weekday (0 Sunday … 6 Saturday) `from` falls on in ZONE.
const weekdayOf = (from: Date) =>
  WEEKDAYS.indexOf(new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: ZONE }).format(from));

// The label of the first local day on `weekday`, counting from the day `from` falls on.
const nextDayLabel = (weekday: number, from: Date) => dayLabel(from, (weekday - weekdayOf(from) + 7) % 7);

test("editing a task to repeat weekly anchors the schedule on the day of the edit", async ({ page, context }) => {
  const title = unique("Water the ferns");
  const id = uniqueId("e2e-anchor");
  await withDb((client) =>
    client.query(
      `INSERT INTO "HouseholdTask" (id, "householdId", title, "recurrenceIntervalDays", "createdAt")
       VALUES ($1, $2, $3, 1, now() - interval '10 days')`,
      [id, E2E_HOUSEHOLD.id, title],
    ),
  );

  await page.goto("/dashboard/tasks");
  // The server finds the local day from the time_zone cookie.
  await expect
    .poll(async () =>
      (await context.cookies()).some((cookie) => cookie.name === "time_zone" && decodeURIComponent(cookie.value) === ZONE),
    )
    .toBe(true);
  const beforeLoad = new Date();
  await page.reload();

  // The title opens the edit dialog, which pushes a history entry, so wait
  // for React and the router's history patch before tapping it (MAINT-68).
  const titleButton = page.getByRole("main").getByRole("button", { name: title, exact: true });
  await expectHydrated(titleButton);
  await expectRouterPatched(page);
  await titleButton.click();
  const dialog = page.getByRole("dialog", { name: `Edit "${title}"` });
  const repeat = dialog.getByRole("combobox", { name: "Repeat" });
  await repeat.click();
  await page.getByRole("option", { name: "Every 7 days" }).click();
  await expect(repeat).toContainText("Every 7 days");
  // The sheet starts on the weekday it was when the server rendered the page,
  // and saves that one even when local midnight falls before Save (MAINT-149).
  // So the weekday is checked against the load, and the anchor below against
  // the weekday the sheet shows. Each clock is read on both sides of the
  // server's own reading: the two differ only when midnight falls between.
  const sheetDay = (await dialog.getByRole("combobox", { name: "Day" }).innerText()).trim();
  expect([beforeLoad, new Date()].map((at) => WEEKDAYS[weekdayOf(at)])).toContain(sheetDay);
  const sheetWeekday = WEEKDAYS.indexOf(sheetDay);
  const beforeSave = new Date();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toBeHidden();
  const afterSave = new Date();

  // The tick is optimistic (UX-14): the checkbox flips before the toggle's
  // POST has saved. Wait for the POST to answer, or the reload below can
  // cancel it and the server's row comes back not done.
  const saved = page.waitForResponse(
    (response) => response.request().method() === "POST" && "next-action" in response.request().headers(),
  );
  await page.getByRole("checkbox", { name: `Mark ${title} as done` }).click();
  await expect(page.getByRole("checkbox", { name: `Mark ${title} as not done` })).toBeChecked();
  await saved;

  // The expected dates count from the instants the server stored, not from
  // the clock at the assertion. Counted from "now" there, a run that passed
  // local midnight after the save expected a day later than the label the
  // server rendered, and failed. The columns are Prisma's zoneless UTC
  // timestamps, which `pg` would read in the runner's zone, hence AT TIME ZONE.
  const { anchorAt, createdAt } = await withDb(async (client) => {
    const { rows } = await client.query(
      `SELECT "recurrenceAnchorAt" AT TIME ZONE 'UTC' AS "anchorAt", "createdAt" AT TIME ZONE 'UTC' AS "createdAt"
       FROM "HouseholdTask" WHERE id = $1 AND "householdId" = $2`,
      [id, E2E_HOUSEHOLD.id],
    );
    return rows[0] as { anchorAt: Date | null; createdAt: Date };
  });
  expect(anchorAt).not.toBeNull();
  // The day of the edit, or the next such weekday when midnight fell in between.
  expect([beforeSave, afterSave].map((at) => nextDayLabel(sheetWeekday, at))).toContain(dayLabel(anchorAt!, 0));

  // Reload so the label comes from the server's schedule: a week from the
  // edit, not two weeks from the day the task was created.
  await waitForDialogHistory(page);
  await page.reload();
  await expect(page.getByRole("checkbox", { name: `Mark ${title} as not done` })).toBeChecked();
  await expect(page.getByRole("main").getByText(`Next due ${dayLabel(anchorAt!, 7)}`).first()).toBeVisible();
  await expect(page.getByRole("main").getByText(`Next due ${dayLabel(createdAt, 14)}`)).toHaveCount(0);
});
