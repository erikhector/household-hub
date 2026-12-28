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

- [ ] **MAINT-142. One receipt-scan hook for both receipt dialogs, safe on a dropped or cancelled scan** (impact: high, effort: M) —
      `src/components/shopping/receipt-scan-dialog.tsx:232-307` and
      `register-receipt-dialog.tsx` (from `errorMessageFor`) carry the same
      photo → AI → Tesseract fallback → rows code twice, so both carry the
      same bugs (read from the code, not driven):
      (a) `scanReceiptPhotoAction` is awaited with no catch, so a request
      that never arrives (weak signal in the shop) leaves "analyzing"
      spinning for good, without "Enter by hand"; (b) the Apply calls are
      unguarded too: the button stays on "applying", Cancel is disabled, and
      closing with Escape throws the reviewed rows away (the scan dialog's
      "add as new item", `:330`, sticks the same way); (c) nothing ties a
      result to its scan, so after Cancel and a second photo the first
      photo's late lines open as the review, then the second's replace them
      and any edits. Breaks M5 and M8. UX-231 covers Inventory only.
      Fix: a `useReceiptScan` hook in `src/components/shopping/` owning the
      phase, the error, the two calls and a scan counter (a result from an
      older or cancelled scan is ignored); each dialog passes its own row
      builder and keeps its own review rows. The dropped scan goes to the
      existing error state. A dropped Apply returns to the review with every
      row kept and a message that is true if only the answer was lost, each
      dialog with its own text in `en.ts` and `sv.ts`:
      - Register receipt: "We couldn't confirm that was saved. Check your
        shopping lists before trying again." This is the one a retry counts
        twice: `registerReceiptAction` has no repeat check, so a second Apply
        makes a second completed list, adds the stock again and can log a
        second Groceries expense.
      - Scan dialog: "We couldn't confirm that was saved. Check the list
        before trying again." A second Apply can't count twice here
        (`applyReceiptScanAction` only takes rows still waiting for a price,
        so it answers `nothingToApply`), but "couldn't save" could be untrue.
      A dropped "add as new item" (scan dialog only) keeps the draft,
      re-enables its button and shows that same scan dialog text, not
      `addItemError` ("Couldn't add that item — try again."): the action
      always creates a row, so a retry after a lost answer adds a duplicate.
      Acceptance: a spec in `mobile` and `desktop`, for both dialogs, drops
      the scan request and sees the error with the by-hand button; drops
      Apply and sees that dialog's own message with the typed prices still
      there and Cancel enabled; cancels a delayed scan and sees no review
      from it after a second photo. In the scan dialog it drops "add as new
      item", sees the "couldn't confirm" text with the draft kept, and can
      press the button again. For Register receipt it also loses only the
      answer (`dropServerActions(page, "response")`), sees the message, and
      finds the new list after a reload.
      `manual-receipt-prices.spec.ts` still passes and the scan code exists
      once.
- [ ] **MAINT-143. Unit-test the assistant's task tools, and make "done" work on a skipped chore** (impact: med, effort: S) —
      `src/lib/mcp/tools/tasks.ts` is the one tool group registered in
      `server.ts` with no unit test beside it (only a create/tick/reopen
      pass in `e2e/mcp.spec.ts:152`), and it hides a wrong answer: a
      repeating chore closed by a skip is neither open nor upcoming, so
      `set_task_done` with `done: true` takes the "already done" shortcut
      (`tasks.ts:171-172`), says `{ ok: true, done: true }` and records
      nothing: no completion, no next turn, no "uses up", no acorn.
      `list_tasks` doesn't say a chore is skipped either, so the assistant
      can't tell. Fix: when `isClosedBySkipOnly` (`tasks/recurrence.ts`) and
      `done` is true, lift the skip and then complete it, through
      `toggleTaskCompletedAction` both times, stopping on the first error;
      add `skippedUntil` to the `list_tasks` rows.
      Acceptance: a new `tasks.test.ts` in the style of `household.test.ts`
      covers every tool: reads scoped by the session's household, an unknown
      id refused, `update_task` keeping the fields left out (rotation
      included), `set_task_done` not toggling a task already in that state,
      and a skipped chore marked done ending up completed (fails today).
- [ ] **MAINT-144. One loader for the household's Safe to spend** (impact: med, effort: S) —
      `src/lib/weekly-digest.ts:113-239` has a private
      `loadHouseholdSafeToSpend`, a copy of the exported one in
      `src/lib/household-safe-to-spend.ts` (same five queries, same mapping
      into `computeSafeToSpend`) that Home and the MCP budget tool use.
      They already disagree when the budget month doesn't start on the 1st:
      the digest's lookback starts at `addMonths(monthStart, -12)`, always
      the 1st of a month, while Home and the Budget page start at the
      period's own first day (`periodBounds`). With start day 25 on 10 Oct
      2026 that is 1 Sep against 25 Sep 2025, so a category whose latest
      `isRecurring` expense is dated 1–24 Sep 2025, with no recurring item
      and nothing logged this period, is held back in the email and not on
      Home (reproduced on mocked rows: 8,500 against 10,000). Every other
      change has to be made in both by hand too, as UX-138, BUDGET-8 and
      PERF-37 were. `RECURRING_LOOKBACK_MONTHS = 12` is also
      declared four times (`budget/page.tsx:110`, both files above,
      `mcp/tools/budget.ts:83`). Fix: keep the shared file's `periodBounds`
      start, which is the right one, and have that file export a loader that
      returns the full `computeSafeToSpend` result, with today's
      `{ amount, status }` function as a thin wrapper so Home's cached shape
      doesn't change; the digest calls it, its copy goes, and the constant
      is exported once. The budget page keeps its own inline computation: it
      already has the rows loaded. Money code: flag for careful review.
      Acceptance: `weekly-digest.ts` no longer queries transactions,
      templates, acks, planned bills or limits itself; a test runs the
      digest and `loadHouseholdSafeToSpend` on the same mocked rows (a due
      bill, a limited category, a month starting on the 25th) and gets the
      same amount and status. Its transaction mock filters by `where.date`
      as the database would, and the rows include such an expense from the
      gap (10 Sep 2025, in a category without a limit), which both amounts
      must leave out (the digest's fails today). The existing digest tests
      pass unchanged.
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
- [ ] **MAINT-12. ESLint 10** (low, S, own PR — touches `package.json`/lockfile) `[!]` —
      the rest of MAINT-12 is done (REQUIREMENTS.md, "Migration drift and
      tooling pins"). Waiting on `eslint-config-next`'s plugins:
      `eslint-plugin-react` 7.37.5, `eslint-plugin-import` 2.32.0 and
      `eslint-plugin-jsx-a11y` 6.10.2 (still the latest on 2026-11-10)
      declare `eslint` peers up to `^9`, so 10 only installs by overriding
      them. When all three accept 10, bump `eslint` + `eslint-config-next`
      and drop the `eslint` ignore in `.github/dependabot.yml`.

### UX

- [ ] **UX-231. Keep Inventory on screen when a save doesn't get through** (impact: high, effort: L) —
      a request that never arrives (weak signal in a cellar or a shop) still
      replaces the whole Inventory page with "This page hit a problem", and
      a half-typed Add item form goes with it. UX-220, UX-222 and UX-225
      fixed this for tasks, budgets and profile. Reproduced with
      `dropServerActions` on Pixel 7 and at 320 px. Breaks M5 and M8.
      Error page: Mark as empty, Mark opened, Freeze and Add to shopping
      list (`src/components/inventory/use-item-handlers.ts`), the bulk
      bar's Apply (`inventory-table.tsx:278`), Add item
      (`add-item-dialog.tsx`), "Correct, next" in Check stock
      (`stock-check-dialog.tsx:104`), "Not duplicates"
      (`catalog/item-catalog.tsx`) and, on Pixel 7, Save in the item page's
      conversion dialog (`item-page/item-units-and-usage.tsx`).
      Stuck: "Paste a list" leaves its Add button spinning and disabled for
      good (`bulk-paste-dialog.tsx:141`), and the merge preview stays on
      "Checking what will move…" with no Cancel
      (`catalog/merge-preview.tsx:57`). Silent: a typed barcode in Scan is
      cleared and nothing is said (`stock-scan-dialog.tsx:162`).
      From the code, not driven, the same unguarded calls:
      - Error page: add to existing and Edit item (`add-item-dialog.tsx`),
        the quick row (`quick-add-bar.tsx:47`), the starter kits
        (`starter-kit-picker.tsx:50`), Change unit
        (`item-page/change-unit-dialog.tsx:61`), deleting a conversion
        (`item-units-and-usage.tsx:87`), removing a learned name
        (`item-page/item-alias-list.tsx:25`), the merge itself
        (`merge-preview.tsx:105`), and in Scan (`stock-scan-dialog.tsx`)
        "Add as new item" (`:203`), linking to an item (`:221`), a scan's
        Undo (`:239`) and add to list (`:262`). Those last two mark the log
        entry before the call, so a failure must take the mark off again.
      - Stuck: the "Scan multiple" save (`bulk-scan-dialog.tsx:144`) and
        both shelf-scan saves (`ai-shelf-scan-dialog.tsx:214`, `:243`) keep
        their button disabled; the shelf photo's analysis (`:156`) stays on
        "analyzing"; and Add item's own barcode scanner stays on its lookup
        spinner (`src/components/shared/barcode-scanner.tsx:239`, shared
        with the shopping list).
      - Silent: the Undo buttons of the `use-item-handlers.ts` toasts and of
        the "Added … to list" toast
        (`src/components/shopping/auto-added-toast.ts`), the barcode lookup
        in "Scan multiple" (`bulk-scan-dialog.tsx:94`, the "scanned" toast
        never shows), and remembering the filters
        (`inventory-client.tsx:121`).
      Fix with the existing helpers: `settleOptimisticAction` for taps,
      `guardFormAction` plus `useKeptFormValues` for forms, and a Try again
      in the merge preview. The two barcode lookups carry on as if no
      product was found, and the filters only need a quiet catch.
      A lost request and a lost response both just reject, so no helper can
      tell them apart, and both existing messages (`errors.requestFailed`,
      `inventory.saveFailedToast`) say the save failed. Add item therefore
      needs its own message in `en.ts` and `sv.ts` that is true either way,
      e.g. "We couldn't confirm that was saved. Check your inventory before
      trying again.", passed to `guardFormAction`. Use it too where a retry
      would also count twice: the quick row, add to existing, and Scan's
      barcode, "Add as new item", link and Undo. Everything else keeps the
      connection message.
      Acceptance: a new spec in `mobile` and `desktop` drops the request for
      each action above that shows a message. Each time the page or dialog
      stays, typed values are kept, no button is left disabled, and after
      `restore()` the same action works. Add item and the others named with
      it show the "couldn't confirm" message; the rest show the connection
      message. With the `"response"` lost, Add item shows that same message
      and the item is there after a reload. The calls that need a camera or
      a real AI answer (Add item's scanner, "Scan multiple", the shelf-scan
      saves) may be covered by unit tests of their failure handling instead.
- [ ] **UX-232. Make the bulk-add review rows usable on a phone** (impact: high, effort: S) —
      after "Paste a list", each row's ✕ is a 16 × 16 px target, 8 px from
      the unit field, so a miss opens the keyboard instead (measured on
      Pixel 7 and at 320 px; breaks M3). At 320 px the name field is 120 px
      wide and shows "crushed toma" of "crushed tomatoes with basil", in
      the step whose only job is checking names (M1). The rows also scroll
      in a 256 px box inside the scrolling sheet. The popup sweep misses
      it because it never gets past the first step. Places:
      `src/components/inventory/bulk-paste-dialog.tsx:265-299`, and the same
      markup in `bulk-scan-dialog.tsx:214` and `:291`,
      `ai-shelf-scan-dialog.tsx:430` (plus its bare "Not a match" text
      button) and `src/components/shopping/import-list-dialog.tsx:267`.
      Fix: use the icon `Button` for ✕; below `sm` give the name its own
      line with quantity, unit and ✕ under it, and drop the inner scroll box
      so the sheet is the one scroller.
      Acceptance: in `mobile`, and at a 320 px viewport, pasting eight items
      and tapping "Parse list" passes `expectTouchTargets` and
      `expectTargetsApart`; the name field spans the row; ✕ removes only its
      own row; the shopping list's import review passes the same checks.
- [ ] **UX-233. Give "Correct, next" in Check stock its full height on phones** (impact: high, effort: S) —
      the button you tap once per item is squashed to 26 px high on Pixel 7
      (380 × 26) and at 320 px (288 × 26), while Skip under it is 44 px. It
      asks for `h-12 flex-1`, but the sheet's footer is a column on phones,
      so `flex-1` sets the height's basis to zero and the 48 px is lost
      (`src/components/inventory/stock-check-dialog.tsx:205`). Breaks M3 and
      makes the main action the smaller of the two. The popup sweep misses
      it because it never leaves the location step. Fix: drop
      `flex-1 sm:flex-none` and size it with
      `h-12 max-sm:h-12 pointer-coarse:h-12 w-full sm:w-auto`. The prefixed heights are needed because `Button`'s default
      size carries `max-sm:h-11 pointer-coarse:h-11`
      (`src/components/ui/button.tsx`), which a plain `h-12` doesn't
      override: without them the button is 44 px, not 48.
      Acceptance: in `mobile`, after picking "All locations", "Correct,
      next" is at least 48 px high and not shorter than Skip, and
      `expectTouchTargets` passes on the walk and summary steps, `en` and
      `sv`. In `desktop` the footer stays one row.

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

- [ ] **UX-43. Visual regression screenshots in CI** (M) `[!]` needs a decision on
      how baselines are made — Keep the polish
      from rotting. Add Playwright `toHaveScreenshot` baselines for the ten
      most-used screens:
      - dashboard, inventory, shopping list and detail, meal planner,
        tasks, budget overview, and the add-item, add-transaction and
        recipe sheets;
      - in light and dark, en and sv, on mobile and desktop;
      - with masked timestamps and a tolerance threshold.

      A diff fails the PR until a human approves the new baseline.

      **Blocked (autopilot-build, 2026-10-28): baselines can't be made
      deterministic from an agent session.** `toHaveScreenshot` compares
      pixels, so the PNGs must come from the same Chromium build and font
      set as the GitHub `ubuntu-latest` runner. The agent sandbox has a
      different prebuilt Chromium (`/opt/pw-browsers`, `playwright.config.ts`
      falls back to it) and a different font set, and `playwright install`
      isn't allowed there, so baselines committed from it would fail on
      the first CI run (or force a loose tolerance that hides real
      regressions). Also open: seeded data is date-relative (greetings,
      weekday headers, due dates), so more than timestamps need masking
      or a frozen clock.
      **Question for the owner:** OK to generate baselines on the runner
      itself? Proposed: a `workflow_dispatch` "Update screenshots"
      workflow (a human-only edit to `.github/workflows/`) that runs
      `playwright test --update-snapshots` on the e2e job's image and
      commits the PNGs to the PR branch; a normal e2e run then compares,
      only on PRs into `master`, in a separate `visual` project with
      `maxDiffPixelRatio` ~0.01, `page.clock` frozen, `animations:
      "disabled"` and masks. Keeping the set small (10 screens x
      light/dark x en/sv x mobile/desktop is 80 PNGs; suggest desktop+mobile
      en light plus sv/dark on mobile only, about 30) keeps runtime and
      repo size reasonable. Once decided, this is a buildable M.
      Recommendation (2026-11-23): yes to the runner-made baselines and the
      ~30-screen set; the owner adds the `workflow_dispatch` workflow
      (`.github/workflows/` is human-only). See #1703.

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

### 2026-10-31 scan

- [ ] **GAP-68. Store loyalty-card numbers on a shopping store** `[!]` —
      Bring! lets members save loyalty cards in the app and show the
      barcode at the till, one of its most-used extras, and Squirrel
      already knows each household's stores (price history, trip
      receipts). A card number is new personal data stored per member
      (and a barcode render), so it needs the owner's call on whether
      it is in scope, who can see a card (own only vs household), and
      the privacy page wording. Recommended: keep not doing it; a
      wallet app does this better and the data is sensitive.
      Acceptance (if approved): a per-user card on a store, shown as a
      Code 128/EAN barcode at full brightness on `mobile`, never
      visible to other members and never in logs.
      Recommendation (2026-12-07): keep not doing it (option 1). See #2037.

### 2026-11-25 scan

Checked Bring!, Listonic and OurHome, plus Copilot Money and Monarch for
budgets. Most of what they ship is already here or already turned down:
who added an item (GAP-65), urgent items (GAP-86), aisle order, smart
suggestions, task rotation, loyalty cards (GAP-68), and chore points
(REQUIREMENTS.md "Household tasks" rules them out). Two gaps were left:
GAP-89 (tell the household you're going shopping), since built (see
REQUIREMENTS.md, "Tell the household you're going shopping"), and one
money question filed under "Needs a decision before building":

- GAP-90 (refunds against an expense category) needs a product call, so
  it is under "Needs a decision before building".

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
by reading our own code:

- [ ] **GAP-108. Edit a note on the household board** (impact: med, effort: S) —
      the Notes card only adds, pins and deletes
      (`src/app/dashboard/household/notes-actions.ts`,
      `src/components/household/household-notes.tsx`). Notes were first
      meant as passing messages, but since pinning (GAP-61) they also hold
      lasting facts like the wifi code. Changing one word means retyping up
      to 1000 characters, deleting the old note and pinning the new one
      again, and an assistant has to do the same.
      Add `updateNoteAction` with the add form's validation, scoped to the
      session household, open to any member like delete and pin. It changes
      only the text: author, date and pin stay, also when someone else edits,
      since the board is shared scratch space and the name says who posted
      the note, not who last changed it.
      When no row matched (someone deleted the note meanwhile, or the id is
      another household's) the action returns an error, as
      `updateEventAction` does, not the silent no-op of delete and pin. An
      Edit button on the row opens the text for editing and follows
      DESIGN.md's M3 (targets) and M8. On any error or dropped request the
      editor stays open with the typed text, also when a refresh drops the
      deleted note from the list. Add an `update_note` tool that reports a
      missing note as a tool error, as `set_note_pinned` does. Update the
      lines that say notes can't be edited: REQUIREMENTS.md ("Household
      notes board", "MCP server"), the `add_note` description and the
      comment above the notes tools (`src/lib/mcp/tools/household.ts`), and
      the header comments of the two files above. No migration.
      Acceptance: unit tests cover an empty and a too long text, and a
      deleted note's and another household's id, which both change nothing
      and return the error. An e2e test on `mobile` and `desktop` edits a
      pinned note, reloads, and sees the new text still pinned with the same
      author; a second deletes the note while its editor is open, saves, and
      sees the error with the typed text still there. Over HTTP,
      `update_note` changes a pinned note the same way and answers with an
      error for a deleted one.
- [ ] **GAP-109. Let an assistant find recipes by ingredient, tag and last cooked** (impact: med, effort: S) —
      "what can we make with chicken?" and "what haven't we cooked in a
      while?" are planning questions the Recipes tab answers and
      `list_recipes` can't (`src/lib/mcp/tools/meal-recipes.ts:39`). Its
      `search` matches only the recipe's name, while the tab's also matches
      ingredients and sub-recipes (`matchesQuery` in
      `src/components/meal-planning/recipe-manager.tsx:93`). It returns
      nothing about when a recipe was cooked, has no tag filter, and stops
      at 200 recipes without saying so.
      Match `search` as the tab does. Add a tag filter through
      `recipeMatchesTag`, so vegan counts as vegetarian. Return
      `timesCooked` and `lastCookedAt` from `getRecipeCookedStats`, and
      offer the tab's sorts through `sortRecipes`, applied before the cap.
      Answer with `total` and `truncated`, as `list_transactions` does
      (GAP-105); this turns the plain array into an object, so update the
      tool's callers in `e2e/mcp-meals.spec.ts`. No migration.
      Acceptance: unit tests show an ingredient match, a sub-recipe match,
      a vegan recipe found under vegetarian, never-cooked recipes first
      under "longest since cooked", and `truncated` with the right `total`
      past the cap. An e2e test over HTTP finds a recipe by an ingredient
      that isn't in its name.
- [ ] **GAP-110. Let an assistant set turns, weekday and "Uses up" on a chore** (impact: med, effort: S) —
      "take turns on the bins every Tuesday" can't be done by an assistant:
      `create_task` and `update_task` (`src/lib/mcp/tools/tasks.ts`) offer
      a repeat interval but not who takes turns, the weekday or the pantry
      item a tick uses up. All three are in the app's task form, and
      `createTaskAction` and `updateTaskAction` already take them
      (`rotationMemberIds`, `recurrenceWeekday`, `consumesItemId` with
      `consumesQuantity`). `list_tasks` says only `takesTurns: true`, not
      who or in what order, and never mentions the linked item.
      Offer the fields on both tools and return them from `list_tasks`, the
      turn order as current members only. Passing them straight through
      isn't enough, since the actions ignore or refuse some combinations:
      - *Turns.* An empty list clears them. Left out, `update_task` sends the
        stored order through `activeRotationMembers`, as the edit sheet does,
        and none when fewer than two are left; today a former member's id
        makes even a rename fail. When turns are sent without an assignee,
        keep the current one if they're in the new order, else start with
        the first. Ending the repeat clears turns only when none were sent;
        turns sent for a task without a repeat go to the action, which
        refuses them.
      - *Weekday.* Both tools refuse one unless the resulting repeat is whole
        weeks (`keepsWeekday`); the actions ignore it silently. When only the
        interval changes, from whole weeks to whole weeks, `update_task`
        sends the current weekday
        (`localWeekday(recurrenceAnchorAt ?? createdAt)`), or the action
        would move the chore to today's.
      - *Uses up.* `null` for the item clears it and its amount. An amount
        sent alone applies to the item already linked. Both tools refuse an
        amount when there is no item, which the actions ignore silently.
      Otherwise fields left out of an edit keep their value. Say in the tool
      descriptions how to clear turns and the item, and describe both tools
      in REQUIREMENTS.md's "MCP server". No migration.
      Acceptance: unit tests show each field reaching the action and a rename
      leaving all three alone, and one each for: a rename with a former
      member in the turns, with two others left and with one; 7 to 14 days
      keeping the weekday; a weekday refused without a repeat and with 10
      days, on both tools; a new amount alone keeping the item; an amount
      without an item refused, on both tools; turns sent without a repeat
      refused; ending the repeat clearing turns; an empty list and a `null`
      item clearing theirs; and a member or item from another household
      refused. An e2e test over HTTP creates a weekly chore with two people
      taking turns, reads the order back, ticks it and sees the other person
      assigned.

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

- [ ] **GAP-88b. Hour-scale reminders for calendar events** `[!]` —
      the rest of GAP-88 (split 2026-11-25): "the dentist, an hour
      before". `/api/cron/sync-notifications` runs once a day (`0 6 * * *`
      in `vercel.json`), because Vercel Hobby caps Cron Jobs at once a
      day and fails the deployment on a tighter schedule (DEPLOYMENT.md,
      "Scheduled jobs"). A reminder an hour or two before a timed event
      can't arrive on time from a daily run, so this needs a scheduler
      that runs every 15 minutes or so. Options:
      - **Recommended:** a Vercel Pro plan (or Railway/Render's own
        cron), with the existing sync route on `*/15 * * * *`; GAP-88a's
        sender then only gains offsets of minutes and hours.
      - An outside pinger (a scheduled GitHub Actions workflow or a free
        cron service) calling the route with `CRON_SECRET`. Free, but
        GitHub's schedules run late under load and it puts the secret
        in another place.
      - Keep reminders day-scale only (GAP-88a) and don't build this.
      Hosting plan and secrets are the owner's call (AUTOPILOT.md,
      `never_decide`). GAP-88a has shipped (`src/lib/event-reminders.ts`).
      Recommendation (2026-11-30): keep reminders day-scale for now (option 3); no new paid infrastructure yet. See #1896.

- [ ] **GAP-90. Record a refund against an expense category** `[!]` —
      Found in the 2026-11-25 competitors scan.
      Copilot Money and Monarch both treat a return as negative spending
      in the original category: return a 400 kr jacket and Clothes goes
      down by 400. Squirrel has nowhere to put it.
      `transaction-actions.ts:22` (and the personal budget's
      `actions.ts`) require `amount > 0`, and an expense category only
      takes expenses. Logged as income, the refund inflates income and
      Safe to spend, and the category stays over its limit, so the
      budget lies after every return. This needs a call on the
      representation, because every sum touches it (category
      limits, rollover, Safe to spend, Insights, CSV export, splits and
      settle-up). Recommended: a "This is a refund" switch on Add/Edit
      expense that stores a negative `amount` on an `EXPENSE` row, so
      every existing sum nets it out without new filters. This is the
      same reason planned bills avoided a status column. Shares on a
      split refund are the original split negated, so settle-up
      reverses who owes what. No migration is needed. Money code is
      human-only (AUTOPILOT.md). Acceptance (if approved): unit tests
      show a refund lowers category spend, rollover and Safe to spend,
      and that a 50/50 split refund reduces the other member's debt by
      half. An e2e test on `mobile` adds a refund and sees the
      category's spent amount drop and the row shown as a refund (a "+"
      amount, labelled "Refund").
      Recommendation (2026-11-30): yes, the refund switch storing a negative amount (option 1). See #1895.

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

