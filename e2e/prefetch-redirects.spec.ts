import { expect, test, type Page } from "@playwright/test";
import { en } from "@/lib/i18n/dictionaries/en";
import { SESSION_COOKIE } from "./session";
import { dismissCookieNotice, expectHydrated, expectRouterPatched } from "./ui";

// BUG-8: link prefetches skip src/proxy.ts, so they also miss its redirects.
// Following a link that was prefetched must still redirect: signed in, away
// from the logged-out pages; signed out, from a dashboard page to the login.
//
// The service worker is blocked so that page.route() sees every request.
test.use({ serviceWorkers: "block" });

test.beforeEach(async ({ context, baseURL }) => {
  await dismissCookieNotice(context, baseURL!);
});

/** Sends every prefetch of `path` with this session cookie, or with none, and
 * returns a wait for the first answer, which must not carry a session cookie. */
function prefetchAs(page: Page, path: string, session: string | null) {
  let answer!: (setCookie: string) => void;
  const answered = new Promise<string>((resolve) => (answer = resolve));
  const ready = page.route(
    (url) => url.pathname === path,
    async (route) => {
      const headers = await route.request().allHeaders();
      if (!headers["next-router-prefetch"]) return route.fallback();
      const cookie = session ? `${SESSION_COOKIE}=${session}` : "signed-out=1";
      const response = await route.fetch({ headers: { ...headers, cookie }, maxRedirects: 0 });
      await route.fulfill({ response });
      answer(response.headers()["set-cookie"] ?? "");
    },
  );
  return { ready, expectSkippedProxy: async () => expect(await answered).not.toContain(SESSION_COOKIE) };
}

// /signup is linked only from the logged-out pages, so its case is a login
// page left open while another tab signs in.
for (const { from, link, to, signInLater } of [
  { from: "/privacy", link: en.auth.brand, to: "/", signInLater: false },
  { from: "/forgot-password", link: en.auth.forgotPassword.backToLogin, to: "/login", signInLater: false },
  { from: "/login", link: en.auth.login.signUp, to: "/signup", signInLater: true },
]) {
  test(`signed in, a prefetched link to ${to} opens the dashboard`, async ({ page, context }) => {
    const session = (await context.cookies()).find((cookie) => cookie.name === SESSION_COOKIE)!;
    const prefetch = prefetchAs(page, to, session.value);
    await prefetch.ready;
    if (signInLater) await context.clearCookies({ name: SESSION_COOKIE });

    await page.goto(from);
    const target = page.getByRole("link", { name: link, exact: true });
    await expectHydrated(target);
    await expectRouterPatched(page);
    await prefetch.expectSkippedProxy();
    if (signInLater) await context.addCookies([session]);

    await target.click();
    await expect(page).toHaveURL(/\/dashboard$/, { timeout: 20_000 });
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
  });
}

test("signed out, a prefetched link to a dashboard page opens the login with ?next= kept", async ({
  page,
  context,
}) => {
  const prefetch = prefetchAs(page, "/dashboard/inventory", null);
  await prefetch.ready;

  await page.goto("/dashboard/profile");
  // The sidebar's link or the bottom bar's, whichever shows at this size.
  const target = page.getByRole("link", { name: en.nav.inventory, exact: true }).filter({ visible: true });
  await expectHydrated(target);
  await expectRouterPatched(page);
  await prefetch.expectSkippedProxy();
  await context.clearCookies({ name: SESSION_COOKIE });

  await target.click();
  await expect(page).toHaveURL(/\/login\?next=%2Fdashboard%2Finventory$/, { timeout: 20_000 });
  await expect(page.getByRole("button", { name: en.auth.login.submit })).toBeVisible();
});
