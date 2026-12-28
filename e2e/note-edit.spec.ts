import { expect, test, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import {
  dismissCookieNotice,
  dropServerActions,
  expectHydrated,
  expectNoHorizontalOverflow,
  expectRouterPatched,
  expectTargetsApart,
  expectTouchTargets,
  waitForDialogHistory,
} from "./ui";

// GAP-108: editing a note on the household board. The note is seeded pinned
// and written by someone who has since left ("Former member"), so a save that
// also took over the author, or dropped the pin, would show.

// No service worker: a Server Action can slip past page.route() while the
// app's worker is around (MAINT-138).
test.use({ serviceWorkers: "block" });

const t = en.household.notes;

let noteId = "";
let original = "";

test.beforeEach(async ({ page, context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
  noteId = uniqueId("note-edit");
  original = unique("Wifi code is on the router");
  await withDb((db) =>
    db.query(
      `INSERT INTO "HouseholdNote" (id, "householdId", "authorMemberId", body, "pinnedAt") VALUES ($1, $2, NULL, $3, now())`,
      [noteId, E2E_HOUSEHOLD.id, original],
    ),
  );
  await page.goto("/dashboard/household?tab=notes");
});

test.afterEach(() => deleteNote());

function deleteNote() {
  return withDb((db) =>
    db.query(`DELETE FROM "HouseholdNote" WHERE id = $1 AND "householdId" = $2`, [noteId, E2E_HOUSEHOLD.id]),
  );
}

const rowOf = (page: Page, body: string) => page.getByRole("main").getByRole("listitem").filter({ hasText: body });

/** Opens the seeded note's editor and returns the dialog and its text field. */
async function openEditor(page: Page) {
  const edit = rowOf(page, original).getByRole("button", { name: /^Edit note by/ });
  await expectHydrated(edit);
  await expectRouterPatched(page);
  await edit.click();
  const dialog = page.getByRole("dialog", { name: t.edit.title });
  const field = dialog.getByRole("textbox", { name: t.edit.bodyLabel });
  await expect(field).toHaveValue(original);
  return { dialog, field, save: dialog.getByRole("button", { name: t.edit.save, exact: true }) };
}

test("an edited pinned note keeps its pin and author after a reload", async ({ page, isMobile }) => {
  const edited = unique("Wifi code is on the fridge");
  if (isMobile) await expectTargetsApart(rowOf(page, original));

  const { field, save } = await openEditor(page);
  if (isMobile) {
    await expectTouchTargets(page);
    await expectNoHorizontalOverflow(page);
  }
  await field.fill("   ");
  await expect(save).toBeDisabled();
  await field.fill(`${edited}\nAsk Kim for the guest one`);
  await save.click();
  await waitForDialogHistory(page);

  const row = rowOf(page, edited);
  await expect(row).toBeVisible();
  await page.reload();
  await expect(row.getByText("Ask Kim for the guest one")).toBeVisible();
  await expect(row.getByText(t.pinned)).toBeVisible();
  await expect(row.getByText(t.formerMember)).toBeVisible();
  await expect(rowOf(page, original)).toHaveCount(0);
});

test("saving a note someone deleted meanwhile says so and keeps the typed text", async ({ page }) => {
  const edited = unique("Wifi code is on the fridge");
  const { dialog, field, save } = await openEditor(page);
  await field.fill(edited);
  await deleteNote();
  await save.click();

  await expect(dialog.getByRole("alert")).toHaveText(en.errors.householdNoteNotFound);
  // The refresh takes the note off the board behind the editor. The board is
  // inert while the sheet is open, so it's found by text, not by role.
  await expect(page.getByText(original, { exact: true })).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(field).toHaveValue(edited);
});

test("a dropped save keeps the editor open, and saving again goes through", async ({ page }) => {
  const edited = unique("Wifi code is on the fridge");
  const { dialog, field, save } = await openEditor(page);
  await field.fill(edited);

  const actions = await dropServerActions(page);
  await save.click();
  await expect(dialog.getByRole("alert")).toHaveText(t.saveFailed);
  expect(actions.dropped()).toBe(1);
  await expect(field).toHaveValue(edited);
  await actions.restore();

  await save.click();
  await waitForDialogHistory(page);
  await expect(rowOf(page, edited)).toBeVisible();
});
