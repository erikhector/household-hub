# Backlog

The single list of open work for Squirrel. Everything here is **not built
yet**; everything already shipped is documented in
[REQUIREMENTS.md](./REQUIREMENTS.md), and the planning docs that produced it
are kept for their design rationale in [`docs/archive/`](./docs/archive/)
(code comments still cite them by item).

**Picking an item:** one `MAINT-` item titled `Flaky: …` goes first,
then `UX-` items, whatever their phase (see AUTOPILOT.md, "What the
builder may pick"). Otherwise take the lowest phase you can. Within Phase 1, anything
can run in parallel except the file conflicts listed at the top of that phase. Phase 2
items each add a Prisma migration, so land them **one at a time**, each
rebased on the previous one's merge, to avoid migration-ordering conflicts.
Phase 3 items are large enough to deserve their own PR. The last section
needs a product decision before anyone builds anything: the
`autopilot-product` routine takes the ones AUTOPILOT.md delegates to it
and leaves the rest for the owner (see PRODUCT.md).

**Finishing an item:** document what shipped in the relevant REQUIREMENTS.md
section (as every feature so far has), then **delete the item from this
file** rather than ticking it — this file only ever holds open work. If a
design rationale is worth keeping beyond REQUIREMENTS.md, cite the ID in the
commit message.

Status legend: `[ ]` not started · `[~]` in progress · `[!]` blocked / needs
a decision.

IDs are prefixed by area so they stay stable as items move between phases:

| Prefix | Area | Origin |
|---|---|---|
| `AUTO-` | Shopping list & inventory automation — "make it feel like magic" | `docs/archive/AUTOMATION_BACKLOG.md` (design review, Sep 2026) |
| `BUDGET-` | Sharing code between the household and personal budgets | `docs/archive/PERSONAL_BUDGET_UNIFICATION.md` (design spike) |
| `PRICE-`, `INFRA-` | Open product decisions | `docs/archive/UX_FRICTION_BACKLOG.md`, `docs/archive/JOY_GAP_BACKLOG.md`, REQUIREMENTS.md |
| `GAP-` | Feature gaps vs. competing household/grocery/budget apps (AnyList, Bring!, Grocy, Listonic, Splitwise, Cozi, …) | recurring daily competitive scan, logged as dated entries below |
| `SEC-`, `PERF-`, `MAINT-` | Security, performance and maintainability | Three-way code audit, 2026-09-26 (this file is the only record) |
| `UX-`, `BUG-`, `DEPS-` | UX problems, production errors, dependency upgrades | Autopilot scouts (see AUTOPILOT.md); `SEC-`/`PERF-`/`MAINT-`/`GAP-` scouts reuse those prefixes |

Before any item: run lint → typegen → tsc → test → build (see AGENTS.md)
before calling it done, and add every new user-facing string to both
`en.ts` and `sv.ts`.

---

## Guardrails

**For every item:** everything in AGENTS.md's Conventions still applies —
`requireHousehold()` tenancy, no household id from the client, i18n in both
dictionaries, new browser storage goes through `cookie-inventory.ts`.

**For `AUTO-` items** — these came out of the automation review and
constrain *how* each one is built. The goal is to minimize how often a
household member has to type anything at all:

- **Suggest, don't silently mutate.** Anything that changes an inventory
  quantity or money (a `Transaction`, a `PriceHistory` row) is either an
  explicit user action or a one-tap-to-accept suggestion — never an
  invisible side effect. This is the same reasoning "Mark meal as cooked"
  uses in REQUIREMENTS.md for not auto-decrementing from the calendar.
  Filling in *defaults* on a row the user is about to save (a category, a
  unit, a price, an estimated expiry) is fine; changing stored numbers
  behind their back is not.
- **Every automation is correctable, and corrections stick.** If the app
  guesses a category/unit/shelf-life and the user changes it, that choice
  wins from then on for that item — the app never re-guesses over a human
  correction.
- **Undo over confirm.** Prefer doing the likely thing immediately with an
  "Undo" on the toast (the `MarkCookedDialog` pattern) over a confirmation
  dialog up front. Confirmation dialogs are for destructive, hard-to-undo
  actions only.
- **Works with no AI key configured.** Anything using the Gemini/Anthropic
  chain (`src/lib/actions/inventory-scan.ts`'s `resolveAttempts`) must have
  a deterministic, keyless path that still removes most of the typing. AI
  is the long tail, not the foundation. Any new AI call sends the minimum
  data needed (item names only — never quantities, prices or household
  info), is rate-limited per household with `checkRateLimit`, and is
  disclosed the same way AI shelf scan's is.
- **Predictions stay out of the bell.** Suggestions ("you usually buy
  coffee about now") live *inside* the shopping list as dismissible chips,
  not as notifications — the Joy Gap backlog's rule that a bell badge must
  mean something is actually wrong still applies.
- **Nothing new in the browser without the inventory.** Any new cookie/
  localStorage key goes through `src/lib/cookie-inventory.ts` (AGENTS.md).
  Prefer server-side storage for anything learned, so it's shared across a
  household's devices anyway.

Also carried over from the Joy Gap memo: no streaks or loss-aversion on
money, no member-vs-member leaderboards, and positive notifications stay rare
enough to trust.

---

## Phase 1 — independent, no schema changes

Parallel-safe except where noted.

### Dependencies

### Performance

### Maintainability

- [ ] **MAINT-140. Flaky: the Discover sheet isn't there after it is
      reopened** (medium, S) `[!]` — cause unknown; blocked until a failure
      leaves a trace. `e2e/recipe-discover.spec.ts:299`, "ask for ideas
      lists AI ideas and previews one without pantry markers", on `mobile`.
      Failed once in the full `ci:local` for #2481 at 93df6502 on
      2026-12-26 (a diff that doesn't touch recipes) and passed in the next
      full run on the same commit; no trace was kept. Failing assertion:
      `openDiscover`, line 101, called from line 338:
      `getByRole('dialog', { name: 'Discover recipes' })` isn't visible.
      The first guess, that the close's late `history.back()` shuts the new
      sheet, didn't hold up on 2026-12-26: the back lands about 15 ms after
      Escape and the test's tap comes over 400 ms after it, and with the
      `back()` call held until after the reopen the sheet stayed open
      (`dialog-history.ts` defers the new entry, MAINT-23). So adding
      `waitForDialogHistory` isn't a known fix. Nor did it fail when
      reopened 0-600 ms after Escape or, by a scripted click, on the frames
      around the old sheet's unmount (both at 1x and 6x CPU), at up to 20x CPU, with 8 busy
      processes beside 6 workers, or in 30 repeats of the whole file.
      Question: wait for a trace, or drop the item if it doesn't recur?
      Default: wait. When it next fails, copy its `test-results/` folder
      before any re-run (Playwright empties it) and read from the trace
      whether the tap reached the button and whether the sheet ever opened.
      Acceptance: the cause is shown by a trace or a forced reproduction,
      the fix passes that reproduction, and no assertion is loosened. A
      green `--repeat-each=30` alone proves nothing: it already passes.
- [ ] **MAINT-145. Flaky: the category list stays open over Save in "Add
      planned income"** (medium, S) — `e2e/planned-income.spec.ts:77`, "adds
      household planned income, counts it this month and marks it received
      when logged", on `desktop`. Failed in one of three full `ci:local` runs
      for #2630 at 1e63fce9 on 2026-12-31 (a diff that touches only the task
      sheet) and passed in the other two. Failing step: line 105,
      `dialog.getByRole("button", { name: "Save" }).click()`, times out after
      30 s. The page snapshot shows why: the Category combobox is still
      `expanded` and focused, with its one option listed, though line 100
      clicked that option. The open list hides the rest of the dialog from
      `getByRole`, so Save is never found. Not known: whether the click on
      the option was lost, or the list closed and opened again. Find that
      out first, since a person could meet it too. Fix the app or the test's
      waiting: no skip, retry or looser assertion.
      Acceptance: `npx playwright test e2e/planned-income.spec.ts
      --project=desktop --repeat-each=30` passes 30/30, and the cause is
      named in the PR.
- [ ] **MAINT-146. Flaky: the "Discard this review?" sheet stays open after
      Discard** (medium, S) — `e2e/receipt-scan-dropped.spec.ts:180`,
      "Register receipt: a dropped scan offers typing, a dropped Apply keeps
      the lines" (`en`), on `mobile`. Failed in one of three full `ci:local`
      runs for #2630 at 1e63fce9 on 2026-12-31 (a diff that touches only the
      task sheet) and passed in the other two. Failing assertion:
      `waitForDialogHistory`, `e2e/ui.ts:287`, called from line 225:
      `expect(page.getByRole("dialog")).toHaveCount(0)` still finds one after
      5 s. The screenshot shows the discard sheet fully open over the
      receipt sheet, though line 224 clicked Discard. Not known: whether the
      tap was lost while the sheet slid in, or Discard ran and the sheet
      stayed. Find that out first, since a person could meet it too. Fix the
      app or the test's waiting: no skip, retry or looser assertion.
      Acceptance: `npx playwright test e2e/receipt-scan-dropped.spec.ts
      --project=mobile --repeat-each=30` passes 30/30, and the cause is
      named in the PR.
- [ ] **MAINT-147. Flaky: an invite email sent right after the link appears
      does nothing** (medium, S) — `e2e/localised-errors.spec.ts:72`, "a
      failed invite email says so in the user's language", on `desktop`.
      Three desktop runs on eaecdf74 (release #2634, 2026-12-31): `en` and
      `sv` both failed in the full local run, `sv` failed and passed on its
      retry in GitHub shard 1/3, and a local re-run of the spec passed. Not
      seen before UX-241 (#2624). Failing assertion: line 82, the
      `emailNotConfigured` alert in the dialog isn't found after 5 s. The
      page snapshot shows the link, the typed address and Send, but no error.
      Likely cause, read from the code and not yet reproduced: in
      `src/components/household/invite-button.tsx`, `loadLink` calls
      `setReady(true)` after an `await` inside its transition, so the email
      form can show while `isPending` is still true. Send is disabled until
      that clears, and the browser ignores Enter in a form whose submit
      button is disabled, so `handleSend` never runs. A person who presses
      Enter that early sees nothing happen and has to press again. Fix the
      app so an early submit isn't dropped, not the test: no longer wait,
      skip, retry or looser assertion.
      Acceptance: a forced reproduction fails before the fix and passes
      after it. It has to widen the gap between `setReady(true)` and
      `isPending` going false; delaying the `createInviteAction` response
      does not, since the form only shows after it. `npx playwright test
      e2e/localised-errors.spec.ts --project=desktop --repeat-each=30`
      passes 30/30, and the cause is named in the PR.
- [ ] **MAINT-148. Flaky: a due item's row is 68 px tall on Budget
      Overview** (low, S) — `e2e/budget-overview.spec.ts:26`, "Overview shows
      each number once and keeps due items to one line", on `mobile`. Failed
      once and passed on its retry in the nightly run 52939384661 at
      e387d835 on 2026-12-31; passed on `mobile` at eaecdf74, locally and on
      GitHub. Failing assertion: line 57,
      `expect(rowBox!.height).toBeLessThanOrEqual(64)`, received 68. Not
      known: whether the row was measured before the page settled, or its
      text sometimes wraps. Find that out first, since a person could meet
      it too. Fix the app or the test's waiting: no skip, retry or looser
      assertion.
      Acceptance: `npx playwright test e2e/budget-overview.spec.ts
      --project=mobile --repeat-each=30` passes 30/30, and the cause is
      named in the PR.
- [ ] **MAINT-12. ESLint 10** (low, S, own PR — touches `package.json`/lockfile) `[!]` —
      the rest of MAINT-12 is done (REQUIREMENTS.md, "Migration drift and
      tooling pins"). Waiting on `eslint-config-next`'s plugins:
      `eslint-plugin-react` 7.37.5, `eslint-plugin-import` 2.32.0 and
      `eslint-plugin-jsx-a11y` 6.10.2 (still the latest on 2026-11-10)
      declare `eslint` peers up to `^9`, so 10 only installs by overriding
      them. When all three accept 10, bump `eslint` + `eslint-config-next`
      and drop the `eslint` ignore in `.github/dependabot.yml`.

### UX

- [ ] **UX-240. Don't link a shopping item to an unrelated pantry item on Save** (impact: high, effort: S) —
      editing anything on an unlinked shopping row also links it to
      whatever pantry item sorts first. The next tick then adds stock to
      the wrong item, and the link teaches "apples" as an alias, so later
      adds link wrongly too. Breaks principle 5 (User control: automation
      suggests, the user decides) and M5: nothing says a link was made.
      Reproduced on Pixel 7 with the seeded list
      (`/dashboard/shopping-list/[id]`): Apples › ⋯ › Edit opens with
      "crème fraiche · Dairy & eggs" chosen under "Inventory link".
      Changing the amount from 6 to 7 and saving linked Apples to crème
      fraiche. Screenshots `dialogs-mobile-dashboard-shopping-list-id--6-Match-item.png`
      and its `dialogs-desktop-…--8-` twin show the same preselection.
      Cause: `src/components/shopping/shopping-item-form-dialog.tsx:219` and
      `:241` fall back to `orderedItems[0]`, which is simply the first item
      by name when `findInventoryMatches` (`:205`) finds nothing. `handleSave`
      (`:271`) links whatever is selected. From the code, not run:
      - "Unlink" sets the same fallback (`handleUnlink`), so Unlink then
        Save links the row again.
      - With an empty pantry `linkMode` starts as "new", so saving any edit
        creates a pantry item nobody asked for.
      Fix: link or create only what the person picked in this opening of
      the sheet. Start the picker empty with a placeholder; real matches
      may still be listed first as suggestions. Save must work with nothing
      picked (it is disabled today when the picker is empty), leaving the
      row unlinked.
      Acceptance: an e2e spec on `desktop` and `mobile`: edit the amount of
      an unlinked item that matches nothing, save, reload: the new amount
      shows and the row still says "Match item". Unlink then Save stays
      unlinked. With an empty pantry, an amount edit adds no pantry item.
      Picking an item and saving still links it.
- [ ] **UX-242. Keep a repeating task's edit sheet usable on small phones** (impact: med, effort: S) —
      its sticky footer stacks four full-width buttons (Save, Cancel,
      Delete, Skip this time), so the form gets what is left. Breaks M6
      (one task per screen), and M2: Delete sits 8 px above Skip, which
      people use often.
      Measured on `/dashboard/tasks`, opening an open repeating task: the
      footer is 233 px tall. That is 48% of the 483 px sheet at 320×568,
      and 55% of the 425 px sheet at 412×500 (about what a keyboard leaves
      on a Pixel 7). A one-off task has three buttons, and Delete is last.
      Cause: `src/components/tasks/task-form-dialog.tsx:617-667`. Skip was
      added (GAP-60) ahead of Delete in a footer that is `flex-col-reverse`
      on phones, so it landed under Delete, though the comment there still
      says Delete is last.
      Fix: on phones, keep only Save and Cancel in the sticky footer, side
      by side or stacked. Put "Skip this time" and then Delete at the end
      of the scrolling form, apart from each other. From `sm` the footer
      stays as it is. Keep Skip's and Delete's hand-off to the row's own
      buttons and their Undo toasts.
      Acceptance: an e2e spec on `mobile`, also at 320×568, in `en` and
      `sv`: with a repeating task's sheet open, the footer holds two
      buttons and is under 130 px tall. "Skip this time" and Delete can be
      scrolled to, are at least 44 px tall, are not next to Save, and
      still show their Undo toasts. `task-skip.spec.ts` keeps passing.

---

## Phase 2 — schema changes, one at a time

Each item adds a migration (`npx prisma migrate dev --name <name>`, local
only — production only ever runs `migrate deploy`), so land them one at a
time.

## Phase 3 — larger items, own PR each

### State-of-the-art UI (2026-10-04 design audit)

The owner wants the UI itself to be what sets Squirrel apart (benchmarks:
Bring!, AnyList, Todoist, Things, Copilot Money). Motion, swipe actions,
drag-to-dismiss sheets and offline ticks and adds have shipped.

- [ ] **UX-43a. A workflow that makes the screenshot baselines on the CI runner** (impact: med, effort: S) —
      the first half of UX-43 (visual regression screenshots, so the polish
      doesn't rot). `toHaveScreenshot` compares pixels, so the PNGs must
      come from the same Chromium and fonts as the release PR's e2e job; an
      agent session has different ones.
      Add `.github/workflows/update-screenshots.yml`: `workflow_dispatch`
      only, the e2e job's runner, Postgres and build steps, then
      `playwright test --project=<visual projects> --update-snapshots`, and
      a commit of the PNGs to the branch it was started on. It refuses
      `next`, `master` and `release/*`, and only this workflow's job gets
      `contents: write`. Ship it with the `visual` project and one baseline
      spec (Home, `mobile`, light, `en`), left out of the normal e2e runs
      until UX-43b, so the workflow has something to run. A workflow must be
      on `next` before it can be started by hand.
      The builder opens the PR and labels it `needs-human`;
      `.github/workflows/` is in `never_merge_paths`, so the owner merges.
      Acceptance: the PR shows the workflow's steps match the e2e job's
      browser and font setup, `npm run test:e2e:quick` doesn't run the
      visual spec, and once merged a run on a test branch commits one PNG.
      Decided 2026-12-28 by owner: option 1, baselines made on the runner,
      about 30 screens ("1, fix this", read as the loop writing the workflow
      and the owner merging it). See #1703.
- [ ] **UX-43b. Compare about 30 screens on release PRs** (impact: med, effort: M) `[!]` —
      waits for UX-43a to be merged; then it's buildable as written. The ten
      most-used screens: dashboard, inventory, shopping list and detail,
      meal planner, tasks, budget overview, and the add-item,
      add-transaction and recipe sheets. Desktop and mobile in light `en`,
      plus `sv` and dark on mobile only. Compared only on PRs into `master`,
      in the `visual` project: `maxDiffPixelRatio` about 0.01, `page.clock`
      frozen (greetings, weekday headers and due dates move with the date),
      `animations: "disabled"`, timestamps masked. A bot's commit doesn't
      start CI, so make the baselines before the branch's last real commit.
      Running it in `ci.yml` is another workflow edit the owner merges.
      Acceptance: an unchanged build passes twice in a row on the runner, a
      deliberate colour change on one screen fails it, and AGENTS.md
      ("UI tests") says how to update a baseline.
      Decided 2026-12-28 by owner: option 1. See #1703.

---

### Server caching (2026-10-22 review)

Today nothing is cached across requests: every dashboard page renders
fresh per request, `React.cache()` only dedupes within one request, and
the 31 action files invalidate with `revalidatePath` (46 calls for
`"/dashboard"` alone), which mostly just clears the browser's router cache.

**PERF-22 spike findings (2026-11-03, Next 16.4.3).** The spike ran on a
throwaway branch and merged nothing. The follow-ups below are the work it
leaves.

- **Turning `cacheComponents: true` on fails the whole build, in two
  layers.** First, five route handlers export
  `dynamic = "force-dynamic"`, which Next rejects outright under the flag
  ("not compatible with `nextConfig.cacheComponents`"):
  `api/health`, `api/calendar/[token]`, `api/digest/unsubscribe/[token]`,
  `api/cron/sync-notifications` and `api/cron/weekly-digest`. Second, with
  those removed, every page fails prerender: all 27 `page.tsx` routes plus
  `/_not-found`, with "uncached or runtime data outside `<Suspense>`". One
  cause covers them all: `src/app/layout.tsx` reads `cookies()` (locale,
  theme) and runs Prisma through `getLocale()`/`getUserPrefs`, above any
  Suspense boundary. `src/app/dashboard/layout.tsx` adds `requireHousehold()`
  and the cookie reads. Nothing below the root layout can be judged until
  that is fixed, so this spike can't say how many routes fail for their own
  queries on top. The build also warns that `partialPrefetching` must be set.
- **The Home pilot works, with one constraint.** The page's parallel batch
  (`dashboard/page.tsx:67-142`, household queries plus
  `loadHouseholdSafeToSpend`) went behind `"use cache"` with
  `cacheTag("household:<id>:home")`, taking `householdId`, `userId` and a
  day key as arguments. It needed `experimental.useCache` rather than the
  app-wide flag, so it could be built and served. The page also reads three
  cookie-backed helpers (`dashboard/page.tsx:182-184`, outside that batch):
  `isHouseholdStepSkipped`, `isGettingStartedDismissed` and
  `isGettingStartedCelebrated` (per-device cookies). `cookies()` throws inside
  a cached function, so they must stay outside the cache, read by the page
  and passed in where the cached part needs them. The rest (tasks, inventory,
  lists, budget, planner, batches, incoming stock) cached cleanly.
- **Pilot timings.** Production build, `next start`, local Postgres with one
  household of 400 inventory items, 60 tasks, 40 list rows and 310
  transactions, driven by a throwaway route calling the same batch with and
  without the directive (3 rounds of 40-60 requests after warm-up). Server
  time for the batch: uncached median 26-34 ms, p90 56-94 ms, min 15-20 ms;
  cached (hit) median about 2 ms, p90 2-3 ms. Treat these as indicative only:
  the machine was shared with other builds (hence the wide uncached spread),
  Postgres was on localhost with ~0 ms round trip, and the data is small.
  Production pays a network round trip per query (roughly 15 queries, some
  sequential inside safe-to-spend), so the uncached figure there will be
  higher and the cached one the same. No production timing was taken.
- **Does Vercel need `"use cache: remote"`? Yes, for hits to be reliable.**
  Per the Next 16 docs (`use-cache.md` "Runtime caching considerations",
  `use-cache-remote.md`, `self-hosting.md`), plain `"use cache"` stores in
  per-instance memory, and on serverless "cache entries typically don't
  persist across requests (each request can be a different instance)".
  `"use cache: remote"` stores via a configured `cacheHandlers` backend shared
  by all instances, at the cost of a handler lookup per hit and the storage.
  Entries never survive a deploy (the key includes the build or deployment
  id). Multi-instance tag invalidation also needs the handler's
  `refreshTags()`. The repo already has Upstash Redis, so a Redis-backed
  handler is the natural fit, but a Redis REST round trip is itself a few
  milliseconds to tens of milliseconds, which eats into the gain for a
  15-query batch only when the DB is close.
- **Go/no-go: conditional go, staged.** Not worth it as a bulk migration.
  Worth doing as PERF-31 first (it is the gate and also unlocks static
  shells), then PERF-32 (helper, remote handler, Home) with a production
  measurement before any more areas. Stop after PERF-32 if the Home batch's
  production saving behind the remote handler is under ~50 ms. The risk is
  correctness rather than speed: a missed `updateTag` shows a stale page to
  the household, which is why PERF-36 adds a guard.

Rules every follow-up keeps (from the original item):

- Cached functions take `householdId` (or `userId` for the personal budget)
  as an argument so it's in the cache key, and are only called after
  `requireHousehold()`. One helper builds every tag
  (`householdTag(id, "inventory")`), so no tag is ever unscoped.
- Every write clears the tags it touches: `updateTag` in Server Actions,
  `revalidateTag` in the cron routes and the share-link actions, which write
  outside a session.
- Never cache `requireHousehold()` / `requireUserId()`: their DB read is the
  SCALE-H revocation check. Keep the open shopping list uncached too (other
  members tick it live). Anything reading `cookies()` stays outside a cached
  function.

- [ ] **PERF-32b. Measure the Home cache in production** (S, owner) —
      PERF-32a shipped the tag helper, the Redis handler and Home's batch
      behind `HOME_CACHE`, off by default (REQUIREMENTS.md, "Home's
      household data can be cached"). The owner sets `HOME_CACHE=1` in
      Vercel (Upstash is already configured for the rate limiter),
      redeploys, and compares the Home batch's server time before and
      after, as DEPLOYMENT.md "Home cache (PERF-32)" describes. Stop if the
      saving is under ~50 ms: unset the flag and close PERF-33 to PERF-36.
      Otherwise keep it on and proceed to PERF-33..36. Owner-only: a build
      session has no production access or Upstash credentials (#1704).
      The owner confirmed this plan on 2026-12-23 (#1704); the measurement
      itself is still to do.
- [ ] **PERF-33. Cache inventory and closed shopping lists** (M) — cached
      reads for the inventory list and item pages (tags
      `householdTag(id, "inventory")`) and for completed shopping lists. The
      open list stays uncached. Every inventory, stock and list write in
      `inventory/actions.ts` and `shopping-list/actions.ts` calls `updateTag`.
      Depends on PERF-32b.
- [ ] **PERF-34. Cache tasks and meal planning** (M) — the same for
      `dashboard/tasks` and `dashboard/meal-planning` (recipes, planner,
      prepared batches), with day-keyed arguments so "today" never goes
      stale across midnight. Depends on PERF-32b.
- [ ] **PERF-35. Cache the household and personal budgets** (M) — budget
      pages and `loadHouseholdSafeToSpend`/`loadPersonalBudgetPosition`,
      tagged by household and (personal) by `userId`, invalidated by every
      transaction, template, planned-expense and split write, including the
      recurring-template acks. Depends on PERF-32b.
- [ ] **PERF-36. Invalidate from the writers outside a session, and guard it**
      (M) — `revalidateTag` in `api/cron/sync-notifications` and
      `api/cron/weekly-digest` (no `updateTag` there: it is Server Actions
      only; the share-link tick is a Server Action and already clears Home,
      PERF-32a), plus a unit test that
      fails when a Server Action calls a Prisma write on a cached model
      without a matching tag call. Ship together with the first area that
      lands after PERF-32b.

## Competitive gap scan

A running log, appended to at most once a day, of feature gaps found by
comparing Squirrel against competing single-purpose apps (AnyList, Bring!,
Listonic, Out of Milk for shopping lists; Grocy for pantry/inventory;
Mealime/Plan to Eat for meal planning; Splitwise for expense splitting;
Cozi for family-organizer/calendar features). Each dated entry is capped at
10 items and only adds items not already covered elsewhere in this file.
Treat these the same as any other backlog item once picked up: move it into
the right phase section above (or straight into a PR) rather than leaving
it here, and delete it from this section when it ships. An entry that turns
out to be a product-scope question rather than a scoped task should move to
"Needs a decision" instead, `[!]`-tagged, the same as any other item.

### 2026-09-23 scan

- [ ] **GAP-10. Voice-assistant shopping list integration (Alexa/Google Assistant)** `[!]` —
      needs a product decision, not just an estimate. AnyList and Bring!
      both support hands-free "add milk to my shopping list" via Alexa/Google
      Assistant skills — materially different from the in-app Web
      Speech API mic button, since it requires building and maintaining a
      third-party voice-platform skill/action, account-linking OAuth, and
      ongoing certification with Amazon/Google. Belongs alongside the
      `INFRA-` items as something clearly valuable but gated on
      infrastructure/credentials only the product owner can provision, not
      on engineering effort alone.

### 2026-09-24 scan

- [ ] **GAP-20. A "we're away" pause on automation** `[!]` — needs a
      product decision. Several of this app's automations assume normal
      household rhythm — expiring-soon alerts, meal-not-logged nudges, and
      AUTO-8's auto-add-to-list and AUTO-10's repurchase suggestions
      all fire on a schedule that doesn't know the household is
      on vacation. Cozi-style family organizers don't solve this either, so
      there's no single pattern to copy. Options range from a single
      `Household.pausedUntil` date that every sync function
      (`getActiveNotifications`, the low-stock crossing helpers) checks and
      no-ops against, to doing nothing until AUTO-8/AUTO-10 have seen real use
      and it's clear which automations are annoying enough while away to be
      worth the added state. Recommend deferring the decision until at
      least one of those Phase 2 items has real usage.

---

### 2026-09-25 scan

- [ ] **GAP-26. "Someone's shopping now" presence on a shared list** `[!]` —
      needs an infrastructure decision before scoping. Bring! and AnyList
      show a live indicator when another household member has the same list
      open, which matters for exactly the moment this app doesn't yet handle
      well: two people at the same store both working off
      `ShoppingListShareLink`/the household's own list. Today updates only
      reach other viewers via `revalidatePath` on the next Server Action
      (`src/app/share/shopping-list/actions.ts`) — there's no polling or
      push between household members' own open tabs, so a stale list is
      silently possible for as long as nobody taps anything. A real presence
      indicator needs either short-interval polling (cheap, but a genuine
      new request pattern for a page that's otherwise fully
      Server-Action-driven) or a push channel (WebSocket/SSE — no such
      infrastructure exists in this app today, `web-push` only sends
      one-shot OS notifications). Worth deciding the mechanism before
      committing, rather than treating it as a routine feature slice.

### 2026-11-25 scan

Checked Bring!, Listonic and OurHome, plus Copilot Money and Monarch for
budgets. Most of what they ship is already here or already turned down:
who added an item (GAP-65), urgent items (GAP-86), aisle order, smart
suggestions, task rotation, loyalty cards (GAP-68), and chore points
(REQUIREMENTS.md "Household tasks" rules them out). Two gaps were left:
GAP-89 (tell the household you're going shopping), since built (see
REQUIREMENTS.md, "Tell the household you're going shopping"), and
refunds against an expense category (GAP-90), since built (see
REQUIREMENTS.md, "Refunds").

### 2026-11-27 scan

Checked Grocy, Paprika, Plan to Eat, AnyList's 2026 meal-plan release,
Tody and Cozi. Nearly all of it is already here: freezing and opened
dates (GAP-44), use-it-up recipes, recipe scaling (GAP-11), saved menus
(GAP-52), substitution hints (GAP-25), the Cook soon queue (GAP-51),
sort by times cooked (GAP-80), meal notes (GAP-81), chores due relative
to when they were last done, and birthdays as yearly events (GAP-35).
The two gaps left were in the household calendar, both things Cozi
charges for (Cozi Gold: events past 30 days; calendar import on every
tier): GAP-91 (events past the 60-day agenda) and GAP-92 (import from an
.ics file), both since built (see REQUIREMENTS.md, "Household
calendar").

### 2026-11-28 scan

Checked Splitwise (its October 2026 Itemize release), Out of Milk,
OurGroceries and FamilyWall. Nearly all of it is already here or already
filed: itemized receipt splitting (GAP-41, since dropped), percentage-free absolute
shares with partial payments, simplified debts and Swish settle-up
(GAP-7), a running shopping-list total (`sumEstimatedPendingTotal`),
pantry lists, barcode scanning, voice assistants (GAP-10), the notes
board (GAP-16), the calendar (GAP-35) and the shared budget. The one gap
left, a saved default split for shared expenses (GAP-93), has since been
built (see REQUIREMENTS.md, "Household expense splitting").

### 2026-11-29 scan

Checked Mealie, KitchenOwl, Grocy, AnyList's 2026 meal-plan update and
NoWaste. Most of it is already here: learned store order (AUTO-9),
recipe-to-list, meal notes (GAP-81), leftovers, planner search (GAP-59),
the Cook soon queue (GAP-51), expense splitting, best-before and freezer
tracking, the waste recap, and recurring chores (which cover Grocy's
battery reminders). Mealie's meal-planner rules showed two gaps in
"Fill empty days", since built (GAP-94 and GAP-95, see REQUIREMENTS.md,
"Fill empty days"), and Grocy's equipment register one question,
GAP-96, since turned down (PRODUCT.md, Decision log, 2026-11-30).

### 2026-11-30 scan

Checked YNAB's 2026 updates, Monarch Money's 2026 releases, Todoist's
2026 changelog and the pantry apps KitchenPal and Pantry Check. Most of it
is already here or already turned down: savings goals with a target date
(GAP-22), category limits and rollover, receipt scanning, transactions
filtered by category, pantry/fridge/freezer locations with expiry alerts,
CSV export, and shared task lists. Todoist's per-person completion
insights stay out ("Household tasks" rules out counts and leaderboards
outside the opt-in Acorn stash). That left two gaps in the budget,
since built (GAP-97 and GAP-98, see REQUIREMENTS.md, "Hide amounts" and
"Income vs expenses").

### 2026-12-24 scan

Checked AnyList's meal-plan release, Mealie's November and December 2026
releases (3.30 and 3.32), Samsung Food, and Bring! and Mealime (nothing
new found), from search summaries, since the sites themselves weren't
reachable. Most of it is already here: the Cook soon queue (GAP-51), saved
menus (GAP-52), planner search (GAP-59), step timers (GAP-50), photo
import (GAP-54), sharing a recipe link to the app, and combining
ingredients across recipes. Samsung Food's disliked-foods list isn't
filed: ingredient-name detection is out of scope (REQUIREMENTS.md,
"Household required diet"). Two gaps were left, both since
built: GAP-99 (templates and picks keep a meal's note and ingredients, see
REQUIREMENTS.md, "Meal note") and GAP-100 (see "Paste a recipe" there).

### 2026-12-25 scan

Checked YNAB, Listonic, Grocy and Bring!, plus the MCP connectors of the
pantry apps CoPantry, Pantryfy and Pantry Persona, from search summaries,
since the sites themselves weren't reachable. Most of it is already here:
prices with a running total, voice input, aisle order, per-store prices
(GAP-6), who added an item (GAP-65), offline ticks (UX-36), and pantry,
recipe, meal-plan and shopping tools for assistants. Bring!'s item photos
wait on INFRA-1. Two gaps were left, both since built: GAP-101 on the receipt
→ budget step (REQUIREMENTS.md, "Split an expense by category") and GAP-102
in the assistant tools ("MCP server").

### 2026-12-26 scan

Checked Plan to Eat, AnyList, Bring! and Grocy, plus the MCP connectors of
Pantryfy, YNAB and Monarch (community-built for Monarch), from search
summaries, since the sites themselves weren't reachable. Most of it is
already here: Plan to Eat's staples list (low-stock auto-add and list
templates), AnyList's recipe queue (GAP-51), planner search (GAP-59) and
saved menus (GAP-52), Bring!'s activity log (GAP-65) and Grocy's prices per
store (GAP-6). Searches on KitchenOwl and Todoist turned up nothing usable.
Three gaps were left, all in the assistant tools and all since built: GAP-103,
GAP-104 and GAP-105 (see REQUIREMENTS.md, "MCP server").

### 2026-12-27 scan

Checked Plan to Eat's 2026 releases, Bring!, AnyList and Grocy, plus the
receipt and price trackers GroceryTrack, GroceryTracker Pro and Grocery
Tracker: Receipt Scan, from search summaries, since the sites themselves
weren't reachable. Most of it is already here: Plan to Eat's assistant
access ("MCP server"), AnyList's queue, templates and planner search
(GAP-51, GAP-52, GAP-59), Bring!'s activity log (GAP-65), receipts into the
pantry, and price rises flagged per unit (GAP-9). Not filed: Plan to Eat's
daily nutrition logger (a new area) and home screen widgets (need a native
app, INFRA-3). The price trackers compare what you pay per unit at each
store, and showed two gaps in ours, both built: GAP-106 (see
REQUIREMENTS.md, "Cost analyzer") and GAP-107 ("MCP server").

### 2026-12-28 scan

Checked Cozi, FamilyWall, Tody, Todoist's 2026 changelog, NoWaste,
Paprika 4 and the community MCP servers for Mealie, from search summaries,
since the sites themselves weren't opened. Most of it is already here:
pantry, fridge and freezer lists with scanning, a meal plan, chores by who
and when last done, recipes from a photo (GAP-54) and Paprika files
(GAP-67). Not filed: Tody's fair-share targets ("Household tasks" rules out
scoring outside the opt-in Acorn stash), and a Mealime import: it closed in
October, reportedly without an export file. Three gaps were left, all found
by reading our own code and all built: GAP-108 (see REQUIREMENTS.md,
"Household notes board"), GAP-109 and GAP-110 ("MCP server").

### 2026-12-29 scan

Checked KitchenOwl's 2026 releases (from its GitHub releases page), plus
Monarch Money, OurGroceries and Bring! from search summaries, without
opening their sites. Most of it is already here: assistant tools
("MCP server"), keeping the screen on while shopping, a household currency,
recipes from a photo (GAP-54) and Bring!'s activity log (GAP-65). Not filed:
location-based lists (PRODUCT.md, "Direction") and Monarch's emailed
receipts (AUTO-13). Three gaps were left, one from our own refunds release
and two from KitchenOwl's, all since built: GAP-111 (see REQUIREMENTS.md,
"MCP server"), GAP-112 ("Pantry matching uses both languages") and GAP-113
("Household notes board").

### 2026-12-30 scan

Checked Mealie's (3.29 to 3.33), Tandoor's (2.7.3 to 2.7.12) and Grocy's
(4.3 to 4.8.1) GitHub releases pages (Mealie's only down to 3.29), plus Bring!
and the chore apps Tody, Sweepy and Nipto from search summaries, which showed
nothing new and dated. Most of it is already here: Mealie's whole-week meals
(Week picks) and meal-plan calendar feed ("Calendar feed"), and Grocy's list
copying and accent-insensitive search (GAP-112)
and "Assigned to" filter (the Mine filter, UX-106). Not filed: Mealie's
"under 30 minutes" search, which needs a time on every recipe (the `quick` tag
covers the common case), and chore points ("Household tasks" rules out scoring
outside the opt-in Acorn stash). Of the two gaps, one is left:

- [ ] **GAP-115. Show an American recipe in metric** (impact: med, effort: M) —
      a recipe imported from a US site keeps its cups, ounces and pounds,
      and "350°F" stays in the steps (nothing in `src/` handles Fahrenheit).
      In Swedish "2 cups" becomes "2 koppar"
      (`src/lib/i18n/dictionaries/sv.ts:17`), which isn't a kitchen measure
      there, so the cook does sums at the stove. Mealie 3.29 converts a
      recipe between metric and US units on the fly. Add a "Show in metric"
      toggle ("Visa i metriska mått") to the recipe sheet
      (`src/components/meal-planning/recipe-manager.tsx:881`) and Cook mode
      (`cook-mode-dialog.tsx:348`), shown only when the recipe has something
      to convert. Volumes (cup, fl oz, pint, quart, gallon) become dl or l,
      and weights (oz, lb) g or kg, through the table in `src/lib/units.ts`,
      rounded to amounts a kitchen can measure; spoons and counted units
      stay, and volume never becomes weight. In the steps only temperatures
      change ("350°F", "350 degrees F" to "175°C", nearest 5). Display only:
      the saved recipe, the pantry, the shopping list and what a cook
      deducts are untouched, and the choice isn't stored. The conversion is
      a pure helper with its own tests. Step text without a clear F or
      Fahrenheit is left alone.
      Acceptance: helper tests for each unit, rounding, scaled portions and
      temperatures in both spellings; an e2e spec opens a recipe with
      "2 cups" and "350°F", turns the toggle on and sees dl and °C in the
      sheet and in Cook mode, turns it off and sees the originals, and finds
      no toggle on a metric recipe, on desktop and mobile, in `en` and `sv`.

### 2026-12-31 scan

Checked ezBookkeeping's (1.4.0 to 2.2.0), Norish's (0.21 to 0.28),
Donetick's (0.1.92 betas) and RecipeSage's (4.1.0 to 4.1.8) GitHub releases
pages, plus Listonic, AnyList, Samsung Food and Actual Budget from search
summaries, which showed nothing new and dated that we lack. Most of it is
already here: recipes shared as text (GAP-43), pantry matching, and MCP
tools. Not filed: Donetick's time away for a member (the question GAP-20
already asks), and nutrition targets (a new area). Three gaps are left, all
in logging what the household spends:

- [ ] **GAP-116. Let a bill repeat every quarter** (impact: med, effort: M) —
      a recurring item is weekly, monthly or yearly
      (`src/app/dashboard/budget/recurring-actions.ts:24`,
      `src/components/budget/recurring-template-dialog.tsx:64`), so a
      quarterly water, waste or insurance bill has to be four yearly items or
      a planned bill typed again each time. ezBookkeeping 1.6 repeats every N
      days, and our own tasks repeat every 3 months (GAP-84). Add "Every 3
      months" ("Var tredje månad") on both budgets, for templates and for a
      transaction's "this repeats". A quarter is three *budget months*: the
      "YYYY-Qn" key is the quarter of `periodKeyOf(date, startDay)`, and the
      bounds run from the start of its first budget month to the end of its
      third (start day 25: Q4 is 25 Sep to 24 Dec; start day 1: the calendar
      quarter). Don't copy YEARLY, which ignores the start day: the budget
      pages read a status from the first day of the viewed period
      (`src/app/dashboard/budget/page.tsx:365`,
      `src/lib/personal-budget-position.ts:659`), so with day 25 October
      would look for Q3 while a bill logged or marked handled on 3 Oct is
      Q4, and stay Due. YEARLY has that mismatch each January; leave it as
      it is here. The personal budget loads transactions to the end of the
      calendar year (`personal-budget-position.ts:164`), which has to reach
      the quarter's end too (day 25: Q1 starts in December). In the monthly
      summary the bill counts as a third of its amount. Adds a migration (one
      value on the `RecurrenceFrequency` enum), so build it under Phase 2's
      rules. It changes money totals: careful review. Household events share
      that enum (`prisma/schema.prisma:1989`) and don't offer the new value.
      The assistant tools do (`src/lib/mcp/tools/budget-shared.ts:12`).
      Acceptance: calc tests in `src/lib/recurring-template-calc.test.ts` for
      the key and the bounds at start days 1 and 25, across a year end too,
      the monthly equivalent and the ack window; a calc test at start day 25
      where a bill logged on 3 Oct, and one marked handled that day, is no
      longer due in the October period (25 Sep to 24 Oct); Safe to spend
      tests for a quarterly bill due and paid; an e2e spec adds a quarterly
      900 bill, sees it due and 300 a month in the fixed costs, logs it, and
      finds it no longer due after a reload, on desktop and mobile.

- [ ] **GAP-117. Share a receipt photo to Squirrel** (impact: med, effort: M) —
      the share sheet takes a link or text only
      (`src/app/manifest.ts:26`, `src/lib/share-target.ts`), so a receipt
      photo or a screenshot of a digital receipt means opening Squirrel,
      finding "Register receipt" and picking the picture again.
      ezBookkeeping 1.4 takes shared images. Accept one image in the
      manifest's `share_target`, which then has to be a multipart POST. Point
      it at a new route outside `/dashboard`, `/api/share-target`:
      `src/proxy.ts` sends a logged-out `/dashboard` POST to the login page
      and loses what was shared, but doesn't run on `/api`, so it needs no
      change. `GET /dashboard/share` and its tests stay as they are, because
      installed apps keep the old manifest until the browser refreshes it.
      The service worker (`src/lib/service-worker.js`) answers the POST:
      - **A link or text**: a 303 redirect to `/dashboard/share?url=…&text=…`,
        so it lands where it does now, through login if needed.
      - **A photo** (it wins if text comes with it): kept in the worker's own
        cache, then a 303 redirect to the shopping lists page, where the
        receipt dialog
        (`src/components/shopping/register-receipt-dialog.tsx:460`) shows it
        with a "Read receipt" button. Nothing is sent to the scan until that
        tap. The photo is deleted once it is read, dismissed or on logout,
        and the cache is listed in `src/lib/cookie-inventory.ts` (careful
        review).

      A POST the worker didn't answer reaches the route handler, logged in or
      not. It stores nothing and needs no session: it sends a link or text on
      with the same redirect, and for a photo, which is lost, redirects to the
      shopping lists page with a message to pick it there (a photo over
      Vercel's request size limit gets its error page instead). Both targets are
      `/dashboard` GETs, so a logged-out visitor logs in and then lands there.
      Use 303, not `NextResponse.redirect`'s default 307, which would repeat
      the POST. PDFs and recipe photos are out of scope, and so are iPhones
      (Safari has no share target).
      Acceptance: the existing `GET /dashboard/share` tests pass unchanged;
      the manifest test expects the new POST target; route tests for the POST
      cover a link, text and a photo, each a 303 to the right GET URL without
      a session; an e2e spec posts a link and text to the new path and lands
      where the GET share does, posts an image, sees it in the receipt dialog
      with no scan request sent, taps "Read receipt" and gets the review
      rows, and finds the photo gone from the cache after closing; with the
      worker running, a photo and a link shared while logged out each reach
      their dialog after login. Runs on `mobile`. The share sheet itself
      needs an Android phone to check.

- [ ] **GAP-118. Log several expenses in a row** (impact: med, effort: S) —
      "Add transaction" closes after each save
      (`src/components/budget/transaction-dialog.tsx:762` has one button), so
      catching up on a week of spending means opening it again for every row.
      ezBookkeeping 1.4 added "Add Another", and our own Add item dialog has
      "Save & add another"
      (`src/components/inventory/add-item-dialog.tsx:528`). Add the same
      button when creating a transaction on either budget, not on edit, on
      paying a recurring item or planned bill, or while "Split with
      household" is on. After a save the dialog stays open, keeps the date
      and category, clears the amount, description, refund and repeat
      switches and any split, puts focus on the amount, and says what was
      saved. A failed save keeps everything typed. No schema change.
      Acceptance: an e2e spec logs two expenses on an earlier date without
      reopening the dialog, sees both rows on that date after a reload, and
      finds no such button when editing, on both budgets, on desktop and
      mobile, with the buttons reachable at 320 px (DESIGN.md's Mobile UX
      rules).

## Needs a decision before building

- [ ] **AUTO-13. Receipts that arrive by themselves** `[!]` needs a product
      decision — ICA, Hemköp and Willys already deliver digital receipts
      (via Kivra), which would remove the photo step entirely. Options:
      - **Recommended first step:** a per-household inbound email address
        (e.g. via Resend inbound) that accepts a forwarded/auto-forwarded
        receipt email or PDF and drops it into the existing
        `RegisterReceiptDialog` review pipeline as a pending receipt.
        Needs a decision on inbound email infrastructure and on storing
        receipt content temporarily.
      - **Direct integration** with Kivra or a store's API — not
        researched; no known public API. Investigate before promising
        anything.
      Either way, the output lands in the same review → apply flow
      (with AUTO-11's auto-accepted matches), never applied unseen.
      Decided 2026-10-20 by owner: option 1 (inbound address, pending
      review only). See #399. Stays `[!]` until the owner enables Resend
      inbound and accepts temporary storage of receipt content; once they
      say that's done, it becomes a buildable Phase 3 item.

### Infrastructure (moved from REQUIREMENTS.md's "Deferred" list)

Each is clearly valuable but needs a paid third-party service, developer
credentials only the product owner can provision, or an architecture call.

- [ ] **INFRA-1. Item photos on inventory** `[!]` — needs a blob-storage
      decision (S3 / Vercel Blob / Cloudinary / …). The app deliberately
      has zero file-storage infrastructure today (see the Profile avatar
      section in REQUIREMENTS.md for why) and shouldn't gain one ad hoc
      inside an unrelated task.
- [ ] **INFRA-2. Bank/account sync** `[!]` — needs a provider account
      (Plaid, or an EU open-banking aggregator for Swedish banks).
- [ ] **INFRA-3. Native mobile app** `[!]` — needs app store enrollment.
      The PWA is installable and has push today.
- [ ] **INFRA-4. Social login (Google/Apple)** `[!]` — needs OAuth consent
      screens / developer credentials.
- [ ] **INFRA-6. Backfill tags and GitHub Releases for versions cut
      while CI was paused** `[!]` — Actions runs again (`ci_gate:
      github` since 2026-10-13, after the 2026-10-04 to 2026-10-12
      stretch), so this is unblocked
      but needs someone with push access to tags. `release.yml` tags `vX.Y.Z`
      and creates a GitHub Release. Versions cut in-PR under the
      `ci_gate: local` stopgap got neither, so they exist only in
      `package.json` and `releases.json`. For each one below, tag the
      squash-merge commit on `master` that carries it, then run
      `gh release create vX.Y.Z` with the note from `releases.json`.
      Versions cut in-PR under the `ci_gate: local` stopgap from
      2026-10-12 join this list too. Delete the item once all of them
      are tagged. v0.47.5, v0.47.7 and v0.48.3 are deliberately left
      out: those PRs were released again by the workflow (v0.47.6,
      v0.47.8, v0.48.4, already tagged), so tagging them would publish a
      second Release for the same PR.

      | Version | PR | Merged | Cut in |
      |---|---|---|---|
      | v0.39.9 | #81 fix: recipe import DNS rebinding (SEC-2) | 2026-09-26 | #93 (catch-up) |
      | v0.40.0 | #92 feat: ingredient match review (MATCH-1) | 2026-09-27 | #93 (catch-up) |
      | v0.41.0 | #91 feat: ingredient parsing (MATCH-4) | 2026-09-27 | #93 (catch-up) |
      | v0.42.0 | #94 feat: untracked ingredients and aliases (MATCH-2) | 2026-09-27 | #93 (catch-up) |
      | v0.42.1 | #93 fix: long dialogs scroll on iOS | 2026-09-27 | #93 |
      | v0.43.0 | #95 feat: per-item unit conversions (MATCH-3) | 2026-09-27 | #95 |
      | v0.44.0 | #96 feat: item page (MATCH-6) | 2026-09-27 | #96 |
      | v0.45.0 | #98 feat: find and merge duplicate pantry items (MATCH-7) | 2026-09-27 | #98 |
      | v0.45.1 | #101 fix: drop push subscriptions on logout/password change (SEC-5) | 2026-09-28 | #101 |
      | v0.45.2 | #102 fix: item page back arrow returns to where you came from | 2026-09-28 | #102 |
      | v0.46.0 | #103 feat: remembered item names also link shopping lists and receipts (MATCH-5) | 2026-09-28 | #103 |
      | v0.46.1 | #107 fix: meet WCAG contrast in both themes and colour outcome toasts | 2026-09-28 | #107 |
      | v0.46.3 | #110 fix: count recurring income not yet logged as expected income | 2026-09-28 | #110 |
      | v0.46.2 | #108 fix: keep hand-split shared bills on the personal budget in future months | 2026-09-28 | #108 |
      | v0.46.4 | #109 fix: cap the action inputs that had no upper bound (SEC-7) | 2026-09-28 | #109 |
      | v0.46.5 | #112 fix: log only an excerpt of unparseable AI scan replies (SEC-11) | 2026-09-28 | #112 |
      | v0.46.6 | #113 fix: rate-limit the shopping-list share-token endpoints (SEC-13) | 2026-09-28 | #113 |
      | v0.46.7 | #114 fix: include notes, tasks, splits and settings in "Export my data" (SEC-10) | 2026-09-28 | #114 |
      | v0.46.8 | #118 perf: keep zod out of the meal-planning client bundle (PERF-7) | 2026-09-29 | #118 |
      | v0.46.9 | #119 fix: tell a new household what produces a notification (UX-3) | 2026-09-29 | #119 |
      | v0.46.10 | #120 fix: show the whole unit in the empty inventory's quick-add row (UX-1) | 2026-09-29 | #120 |
      | v0.46.11 | #121 fix: ellipsize Select trigger labels instead of clipping mid-word (UX-2) | 2026-09-29 | #121 |
      | v0.46.12 | #122 perf: move pushes and price-spike checks into after() (PERF-9) | 2026-09-29 | #122 |
      | v0.46.13 | #124 perf: pass only the used dictionary slices to the dashboard shell (PERF-5) | 2026-09-29 | #124 |
| v0.46.14 | #125 perf: batch the take-stock quantity update into a fixed number of queries (PERF-15) | 2026-09-29 | #125 |
      | v0.47.0 | #129 feat: choose the budget category shopping trips log to | 2026-09-30 | #129 |
      | v0.47.1 | #130 fix: show push as off when the server dropped this browser's subscription (SEC-14) | 2026-09-30 | #130 |
      | v0.47.2 | #131 perf: load inventory once per receipt instead of per unmatched line (PERF-16) | 2026-09-30 | #131 |
      | v0.47.3 | #132 perf: bound the recurring-template duplicate-period check to the current period (PERF-17) | 2026-09-30 | #132 |
      | v0.47.4 | #133 fix: make invite, reset and verification tokens single-use and hashed (SEC-8) | 2026-09-30 | #133 |
      | v0.58.0 | #183 feat: inventory mobile — one clear action, calmer rows (UX-20) | 2026-10-12 | #183 |
      | v0.58.1 | #186 fix: budget tabs scroll, no disabled primary, printed chart values (UX-23) | 2026-10-12 | #186 |
      | v0.58.2 | #187 fix: screen-reader and small-screen semantics (UX-31) | 2026-10-12 | #187 |
      | v0.59.0 | #193 feat: copy a recipe as plain text (GAP-43) | 2026-10-12 | #193 |
      | v0.59.1 | #191 fix: show server-action errors and dialog labels in the user's language (UX-16) | 2026-10-13 | #191 |
      | v0.59.2 | #192 fix: survive 200% text size without sideways scroll (UX-9) | 2026-10-13 | #192 |
      | v0.59.3 | #196 fix: survive a dropped pooled DB connection on page render (BUG-1) | 2026-10-13 | #196 |
      | v0.59.4 | #198 fix: touch-target overlaps, gaps and a wider M3 guard (UX-19) | 2026-10-13 | #198 |
      | v0.60.0 | #200 feat: freeze an expiring inventory item to extend its date (GAP-44) | 2026-10-13 | #200 |
      | v0.61.0 | #201 feat: offer to plan leftovers onto the next free dinner day (GAP-39) | 2026-10-13 | #201 |
- [ ] **INFRA-5. True offline support** `[!]` — PWA installability and
      push are built, but `src/lib/service-worker.js` only handles
      `push`/`notificationclick`: no `fetch` handler, no Cache API, so a
      navigation or Server Action with no network just fails. Needs a
      decision on what's safe to serve stale (e.g. inventory counts, a
      shopping list in a store with bad signal — the strongest use case)
      vs. what must always be fresh (auth, money).

