---
name: self-review
description: Review your own diff in household-hub (Squirrel) against the repo's conventions before opening or updating a PR. Use after implementing a change and before `git push` / creating a PR, or when asked to review a branch in this repo.
---

# Self-review

A cheap, focused pass over **only the diff**. Don't re-read whole files you
already know; read extra context only where a hunk is ambiguous.

## 1. Get the diff (one call)

```bash
git fetch -q origin next && git diff --stat origin/next...HEAD && git diff origin/next...HEAD -- . ':!package-lock.json'
```

Include uncommitted work with `git diff origin/next` instead if you
haven't committed yet. (`next` is where feature PRs land; for a hotfix
into `master`, diff against `origin/master`.)

## 2. Check each hunk against this list

Stop at the first real problem in a hunk, note it, move on.

**Blocking**
- [ ] Server Actions call `requireHousehold()` and never take a household id
      from `formData`/args. Every Prisma `where` on tenant data includes the
      household (or goes through a record already scoped to it).
- [ ] Input is Zod-validated. Form actions return `ActionState`, not throw.
- [ ] A write that depends on a row's current state (a quantity, a ticked
      flag, a merge target) decides it on the server, atomically (`increment`,
      or `updateMany` whose `where` holds the expected value), never from a
      value the client last saw: another member may have changed it. Stale
      client state cost a review round on #1509 and #1512.
- [ ] A failed request may still have run: only its answer was lost. If the
      diff catches one or offers a retry, repeating the write is harmless or
      refused (#2412's retry could delete a second household), an error that
      lands after its sheet closed still shows, as a toast (#2450), and every
      way of opening the sheet starts without the old error (#2412).
- [ ] `signIn`/`signOut` redirects aren't swallowed (catch `AuthError` only).
- [ ] No secrets, tokens, emails or other PII logged or sent to Sentry.
- [ ] `proxy.ts` doesn't import `src/lib/auth.ts`. No bare `new PrismaClient()`.
- [ ] Schema change ⇒ a committed migration under `prisma/migrations/`.
- [ ] New logic has a colocated test; a bug fix has a test that would fail
      without it. No `.skip`/`.only`, no weakened assertions.
- [ ] User-visible change ⇒ an `e2e/` spec asserts it, passing on both the
      `desktop` and `mobile` projects. New page ⇒ listed in `e2e/routes.ts`
      (seeded row in `e2e/seed.ts` if it has a dynamic segment).
- [ ] You ran that new spec yourself and it passed. A spec that never ran
      reached the release PR broken (UX-112's inserted a role,
      `MEMBER`, that isn't in `HouseholdRole`; #602 was reverted).
- [ ] Changed behaviour of an existing action, route or MCP tool ⇒ also
      ran the specs that already cover it (`grep -rl <its name> e2e/`).
      #2107 changed a retried prep's answer and left `mcp-meals.spec.ts`
      expecting the old one, which turned release PR #2111 red.
- [ ] The spec waits for hydration (`expectHydrated`, `gotoRevealed`,
      `waitForDialogHistory`; see AGENTS.md "Shared checks") before it
      clicks a React-driven control or reloads. MAINT-34, 40, 43, 44,
      46-51 each fixed one that didn't. A click that opens a dialog or
      switches a URL-driven tab also needs `expectRouterPatched` after
      `expectHydrated`: MAINT-61, 67-69 and 72 were that one alone.
      A new wait you write yourself passes `timeout: 20_000` like
      `expectHydrated`, never Playwright's 5 s default (#1851).
- [ ] A spec that signs up through the UI gives each run its own email
      (`uniqueId`) and deletes the household it created, not only the user
      (#1727 collided on one email; #1738 left a household behind per run).
- [ ] Layout/CSS change or new page ⇒ ran the full `npm run test:e2e` (or
      at least the specs near the area, e.g. `form-control-sizes`, and
      `smoke`/`public` plus `cls` for a new page) once, not only
      `test:e2e:quick`: the landscape and tablet reruns have broken the
      release PR (#269, #336, and #2105 for the new `/oauth/authorize`
      page) after fast CI was green, and e2e runs only there.
- [ ] A spec that changes the worker's shared seeded rows (renames the e2e
      user, adds rows to a week or list, flips a setting) restores them in
      `afterEach`/`finally`, and one that reads such rows doesn't assume the
      seeded value. Another spec in the same worker reads them next:
      #1183 (stock-history read a name `pending-button-width` had changed,
      and turned the release PR red) and #1213 (week-picks inherited weeks).
      A spec that needs a far-off meal-plan week takes it from
      `e2e/far-weeks.ts`, and a hand-picked week is grepped for under `e2e/`
      first (#1536, #1551 were sent back for weeks another spec could reach).
- [ ] e2e text locators are scoped (`page.getByRole("main").getByText(...)`,
      or the `dialog`) because a phone/desktop layout can render the same
      text twice and a bare `getByText` then fails strict mode (blocked
      #134 and #138 at merge).

**Must fix before merge**
- [ ] UI change (pages, `src/components/`, `globals.css`, user-facing
      strings) ⇒ passes every item of DESIGN.md's "UI review checklist"
      (the seven UX principles and Squirrel's design principles). Look at
      the mobile screenshot of the changed page, not just the code.
- [ ] UI change ⇒ DESIGN.md's **Mobile UX rules M1–M10** hold, for the new
      UI *and* for the existing component or page the diff touches (targets
      ≥ 44 × 44 px with 8 px gaps, primary action in the thumb zone, right
      `type`/`inputMode`/`autoComplete` on fields, `enterKeyHint`
      on a form's last single-line field (`done` in dialogs and settings
      forms, `go` in auth and password forms, `search`/`send`/`go` where
      that is what Enter does) and `next` on those before it
      (#2412, #2450), feedback on every tap,
      no gesture-only action, loading/offline states). Two misses recur in
      review: a `p-*` in a className silently drops a base `safe-area-inset`
      padding via tailwind-merge (re-add `pt-/pb-[max(…,env(safe-area-inset-…))]`
      after it, and keep the only exit reachable without scrolling), and
      resizing a target to 44 px inside a fixed-width row or breakpoint band
      (check the 600-640 px band and sv long labels). Fix what you find in
      the touched component in this PR; an exception needs a reason in the
      PR Summary.
- [ ] Every user-facing string is in `en.ts` **and** `sv.ts`, none hardcoded
      in JSX. Plurals use `{ one, other }`. Read each new `sv.ts` string
      in context: weekdays and months are lower case mid-sentence ("sparad
      på lördag", #1833), and the `one` form keeps the object the `other`
      form has ("ger hen 0 %", #1859).
- [ ] Base UI composition uses `render`, never `asChild`. `SelectValue` with
      non-readable values has a `children` mapper.
- [ ] New cookie/localStorage key is in `src/lib/cookie-inventory.ts`.
- [ ] New env var is in `.env.example`.
- [ ] A change to `src/components/ui/dialog-history.ts` (or a dialog's
      Back handling) covers, with a unit test each: a nested dialog closing
      with its parent, the repair `popstate` never arriving (nothing stays
      held), and the repair's own landing `popstate`. #1519, #1554 and
      #1563 were each sent back for one of these.
- [ ] REQUIREMENTS.md documents the shipped behaviour; finished BACKLOG.md
      item deleted. `version`/`releases.json` untouched.
- [ ] Nothing still describes the old behaviour. Grep REQUIREMENTS.md and
      the code comments for the thing you changed (its name, a count such
      as "exactly seven", an "every …" claim) and fix each other passage,
      and don't claim more than the diff does. Stale or overclaiming text
      cost a review round on #1211, #1383, #1395 and #1429.
- [ ] A fix for a flaky spec ⇒ grep `e2e/` for the same pattern (the
      same helper, the same click before `expectHydrated`) and fix the
      siblings in this PR. One left behind comes back as the next
      `Flaky:` item (#1435, #1456).

**Simplify**
- [ ] No unrelated edits, dead code, leftover `console.log`, or
      commented-out code. No new abstraction with a single caller.

## 3. Verify

```bash
npm run ci:local 2>&1 | grep -E "Test Files|Tests |passed|failed|error" | tail -n 20
```

## 4. Report

Fix what you found, then give a short list: what you fixed, and anything you
deliberately left (with why). No summary of the whole diff.
