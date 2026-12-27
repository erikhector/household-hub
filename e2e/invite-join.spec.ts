import { expect, test } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { format } from "@/lib/i18n/format";
import { hashToken } from "@/lib/token-hash";
import { uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD } from "./seed";
import { E2E_PASSWORD } from "./seed-data";
import { dismissCookieNotice, expectHydrated, expectRouterPatched } from "./ui";

// SEC-16: the whole invite round trip, end to end. The owner makes a link in
// the Invite dialog, the database keeps only sha256 of its token, and the
// link still opens /join/<token> and lets someone join, because every lookup
// hashes the token from the URL first.
//
// Joining adds this user to E2E_HOUSEHOLD (no household of its own), so
// deleting the user is the whole cleanup besides the invite.
const email = `${uniqueId("sec16")}@squirrel.test`;

let rawToken: string | null = null;

test.afterEach(async () => {
  await withDb(async (c) => {
    await c.query(`DELETE FROM "User" WHERE "email" = $1`, [email]);
    if (rawToken) {
      await c.query(`DELETE FROM "Invitation" WHERE "token" = $1 AND "householdId" = $2`, [
        hashToken(rawToken),
        E2E_HOUSEHOLD.id,
      ]);
    }
  });
});

test("an invite link made in the dialog is stored hashed and still lets someone join", async ({
  page,
  context,
  browser,
  baseURL,
}) => {
  await dismissCookieNotice(context, baseURL!);
  const invite = en.household.invite;
  await page.goto("/dashboard/household");
  const inviteButton = page.getByRole("button", { name: invite.button });
  await expectHydrated(inviteButton);
  await expectRouterPatched(page);
  await inviteButton.click();
  const field = page.getByRole("dialog").getByLabel(invite.linkAriaLabel);
  await expect(field).toHaveValue(/\/join\/[^/]+$/);
  const link = new URL(await field.inputValue());
  rawToken = link.pathname.split("/").pop()!;

  // Only the hash is in the table; the raw token appears nowhere.
  const rows = await withDb((c) =>
    c.query<{ token: string }>(`SELECT "token" FROM "Invitation" WHERE "householdId" = $1 AND "token" = ANY($2)`, [
      E2E_HOUSEHOLD.id,
      [rawToken, hashToken(rawToken!)],
    ]),
  );
  expect(rows.rows.map((r) => r.token)).toEqual([hashToken(rawToken)]);
  expect(rows.rows[0].token).toMatch(/^[0-9a-f]{64}$/);

  // Open the link as the invitee would: someone else, in a browser with no
  // session. Not `context.clearCookies()` on the owner's page (MAINT-136):
  // the household page's nav links were still prefetching, and Auth.js
  // re-sent the session cookie on every response (a prefetch's no longer
  // carries it since BUG-8, other requests' still do), so a prefetch that
  // answered just after the clear logged the owner back in. /join then
  // showed "Join household" for the signed-in owner, and the signup form's
  // button never appeared. A cookie jar of its own can't be refilled that way.
  const width = page.viewportSize()?.width ?? 1280;
  const inviteeContext = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    baseURL,
    viewport: page.viewportSize() ?? undefined,
    hasTouch: width < 640,
  });
  try {
    const invitee = await inviteeContext.newPage();
    await dismissCookieNotice(inviteeContext, baseURL!);
    const join = en.auth.join;
    await invitee.goto(link.pathname);
    await expect(invitee.getByRole("main").getByText(join.invalidTitle)).toHaveCount(0);
    const submit = invitee.getByRole("button", { name: join.submit });
    await expectHydrated(submit);
    await invitee.getByLabel(join.yourName).fill("Invited Sixteen");
    await invitee.getByLabel(join.email).fill(email);
    await invitee.getByLabel(join.password, { exact: true }).fill(E2E_PASSWORD);
    await invitee.getByLabel(join.confirmPassword).fill(E2E_PASSWORD);
    await submit.click();

    // The e2e server sends no email, so the joined view is the send-failed one.
    await expect(
      invitee
        .getByRole("main")
        .getByText(format(join.verificationSendFailedDescription, { household: E2E_HOUSEHOLD.name })),
    ).toBeVisible();

    const membership = await withDb((c) =>
      c.query(
        `SELECT 1 FROM "HouseholdMember" m JOIN "User" u ON u.id = m."userId" WHERE u.email = $1 AND m."householdId" = $2`,
        [email, E2E_HOUSEHOLD.id],
      ),
    );
    expect(membership.rowCount).toBe(1);

    // The link is single-use: opening it again shows it as invalid.
    await invitee.goto(link.pathname);
    await expect(invitee.getByRole("main").getByText(join.invalidTitle)).toBeVisible();
  } finally {
    await inviteeContext.close();
  }
});
