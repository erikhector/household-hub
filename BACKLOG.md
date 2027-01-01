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

- [ ] **DEPS-24. Clear the js-yaml and minimatch advisories** (impact: low, effort: S, own PR — lockfile only) —
      the full `npm audit` reports one high, GHSA-2xrw-5p2q-h55j (js-yaml
      4.0.0–4.3.2: uncontrolled resource consumption), in the 4.3.2 under
      `eslint` > `@eslint/eslintrc`, dev only. It also reports three
      moderate minimatch denial-of-service advisories (GHSA-p9q2-3w37-w9wr,
      GHSA-69rp-mmxg-f33g, GHSA-x3pc-7mcg-p4r2; all fixed by 11.0.25) in
      the 11.x copies under `shadcn`, `typescript-eslint` and, in the
      shipped tree, `@sentry/nextjs` > `glob`. CI isn't red: its audit step
      skips dev packages and anything below high. Every parent's range
      accepts the fix: a trial `npm update js-yaml minimatch
      --package-lock-only` moved them to 4.3.3 and 11.0.33, plus two
      helpers (`brace-expansion`, `@isaacs/nonrecursive-glob-match`), and
      nothing else. Plain `npm audit fix` also pulls in Sentry 11.30,
      which belongs to DEPS-25.
      What stays is `glob` 14.0.9 (GHSA-ph72-6qx5-m2gq moderate,
      GHSA-w4g8-mp59-hhc3 low), which npm also counts against four Sentry
      packages. Sentry's `bundler-plugins` asks for `^14.0.6`, still so in
      11.30.0, and the fixes are only in 15.x. Don't force it: npm's own
      suggestion is a downgrade to Sentry 10, and the plugin only globs
      our own build output for source maps and never sets
      `includeChildMatches`, which the moderate one needs. Record that in
      REQUIREMENTS.md, "Dependency audit findings", to re-check when
      Sentry moves to glob 15.
      Acceptance: `npm audit` (dev included) lists only the `glob`
      advisories and the Sentry packages above it, `package.json` is
      unchanged, and `npm run check` and `npm run build` pass.
- [ ] **DEPS-25. Land the New Year minor and patch bumps, with Sentry's host name off** (impact: low, effort: S, own PR — touches `package.json`/lockfile; after DEPS-24) —
      `npm outdated`: @sentry/nextjs 11.29.0 → 11.30.0, lucide-react
      1.96.0 → 1.98.0, @vercel/functions 4.0.8 → 4.0.10, resend 6.51.2 →
      6.51.3, knip 6.58.0 → 6.59.0 (pinned exactly, so `npm update` won't
      move it). None clears an advisory DEPS-24 leaves. Sentry's 11.30.0
      release notes add a `dataCollection.hostName` option, on by default,
      which sends the server's host name with each event. 11.29 already
      sends it, so this isn't new collection, but it is a category
      `SENTRY_DATA_COLLECTION` (`src/lib/sentry-data-collection.ts`)
      doesn't opt out of. Set `hostName: false` there and pin it in
      `sentry-data-collection.test.ts`, which fits "Sentry sends error
      details only", and note the re-check in that REQUIREMENTS.md entry.
      If dependabot has opened a grouped PR by then, supersede it rather
      than landing both.
      Acceptance: `npm outdated` lists only what is held back on purpose
      (ESLint, TypeScript, `@types/node`, `prisma` 8, next-auth's v4
      `latest` tag); the test fails if `hostName` is not `false`;
      `npm run ci:local` is green.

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
- [ ] **MAINT-150. Flaky: a daily chore ticked around midnight is due a day
      later than the test expects** (low, S) — `e2e/recurring-task-day.spec.ts:36`,
      "a daily chore ticked now is due tomorrow, and reopens once the local
      day has rolled over", on every project. Not seen failing yet: found by
      reading the code while fixing MAINT-149 (#2647), and confirmed from
      the code by that PR's review. `today` and `tomorrow` are read just
      before the tick, so if local midnight (Europe/Stockholm) falls before
      the server saves it, "Next due" is the day after `tomorrow` and the
      `Next due ${tomorrow}` assertion fails. If midnight falls between the
      save and the reload, the chore has rightly reopened, so the "Mark … as
      not done" checkbox is missing. The app is right in both cases, so fix
      the test. No skip, retry or looser assertion.
      Acceptance: the old spec fails and the new one passes in a forced
      reproduction of both cases (clock shifted to just before local
      midnight, as in #2647), and `npx playwright test
      e2e/recurring-task-day.spec.ts --project=mobile --repeat-each=30`
      passes 30/30. The repeat alone proves nothing: it passes away from
      midnight.
- [ ] **MAINT-151. Flaky: a linked ingredient's row measures 41.8 px in
      the recipe sheet** (low, S) — `e2e/ux-203.spec.ts:24`, "a linked
      ingredient is a 44 px row that opens its item and comes back to
      Recipes", on `tablet`. Failed once in the release train's local full
      run at e2a89926 on 2027-01-01 (3 workers, no retries), and passed on a
      re-run of the spec and on GitHub at the same commit. Failing
      assertion: line 39, `expect(box!.height, "the link's height
      (M3)").toBeGreaterThanOrEqual(44 - 0.5)`, received 41.8. Likely cause,
      not proven: 41.8 is 44 × 0.95, and from `sm` up the dialog opens with
      `sm:data-open:zoom-in-95` (`src/components/ui/dialog.tsx:478`), while
      `openRowSheet` (`e2e/ui.ts:268`) only waits for the sheet to be
      visible, so the row can be measured mid-animation. If so, wait for the
      sheet's opening animation to finish before measuring, and check the
      other specs that measure right after `openRowSheet`. No skip, retry or
      looser assertion.
      Acceptance: `npx playwright test e2e/ux-203.spec.ts --project=tablet
      --repeat-each=30` passes 30/30, and the cause is named in the PR.
- [ ] **MAINT-12. ESLint 10** (low, S, own PR — touches `package.json`/lockfile) `[!]` —
      the rest of MAINT-12 is done (REQUIREMENTS.md, "Migration drift and
      tooling pins"). Waiting on `eslint-config-next`'s plugins:
      `eslint-plugin-react` 7.37.5, `eslint-plugin-import` 2.32.0 and
      `eslint-plugin-jsx-a11y` 6.10.2 (still the latest on 2026-11-10)
      declare `eslint` peers up to `^9`, so 10 only installs by overriding
      them. When all three accept 10, bump `eslint` + `eslint-config-next`
      and drop the `eslint` ignore in `.github/dependabot.yml`.

### UX

- [ ] **UX-243. "Log as-is" and "Mark as accounted for" act on the month you're looking at** (impact: high, effort: M) —
      2027-01-01 audit, reproduced on the household budget at 412 px; the
      personal budget has the same code. On Overview with December 2026 open
      on 1 January, "Log as-is" on Hyra says "Hyra logged as-is for this
      period", but the payment lands in January: December's
      row is still due, and January's rent, not yet paid, is gone from its
      list. "Mark as accounted for" does the same. Catching up on last
      month's bills in the first days of a new one is exactly when this
      happens, and both months' Safe to spend are then wrong. Weekly items,
      and yearly ones under a payday start day, have it in the current month
      too: a row is judged by the period its month *starts* in, so on 20
      January a weekly item's row is on `2026-W53` while today is `2027-W03`,
      and the row stays due after the success toast.
      The actions use `new Date()`: log, mark and undo in
      `src/app/dashboard/budget/recurring-actions.ts` (`:268`, `:209`,
      `:327`) and the personal twins in
      `src/app/dashboard/personal-budget/actions.ts` (`:781`, `:819`,
      `:849`). The menu (`due-recurring-widget.tsx:296`, `:307`) never passes
      its `monthKey`, and Setup's "Mark as accounted for" and "Undo"
      (`recurring-templates-panel.tsx:147`, `:160`) have none to pass.
      The rule: send the viewed month, check it on the server with
      `isMonthKey`, and use the key the row was judged on,
      `getPeriodKey(periodBounds(monthKey, startDay).start, frequency,
      startDay)`, for the mark, its Undo and the duplicate guard. "Log
      as-is" dates the payment as the Log dialog does (`newTransactionDate`
      in `transaction-dialog.tsx`) when that date has the same key, and on
      the viewed month's first day otherwise. Put that in one pure, tested
      function and give the dialog the same fallback for recurring items: its
      date is already right for monthly and quarterly items, but not for the
      weekly and yearly cases above.
      Out of scope: the assistant tools in `src/lib/mcp/tools/`, which call
      these actions without a month and keep acting on today's period, and a
      shared bill's "Log payment" on the personal budget, whose row is judged
      on today in the current month. Known limit, not for this item to fix: a
      weekly shared bill logged as-is on the household page mid-month is
      dated the month's first day, so it can stay due on the personal page.
      The two pages already disagree on such a bill today, the other way
      round.
      REQUIREMENTS.md, "Budget month start day (UX-134)", documents today's
      behaviour: update it. Touches money, so it needs careful review. Breaks
      User control and M5 (the feedback says something that didn't happen).
      Acceptance: unit tests with today at 20 January 2027 and January open
      check that the payment, the mark and the Undo land on the row's key: a
      weekly item with start day 1 (`2026-W53`, dated 1 January), and with
      start day 25 a yearly one (`2026`, dated 25 December) and a quarterly
      one (`2027-Q1`, dated today). An invalid month is refused. An e2e test
      on `desktop` and `mobile`, for both budgets, opens last month with a
      monthly item due in it and this month. After "Log as-is" (and, in a
      second test, "Mark as accounted for") the item is gone from last
      month's Needs attention after a reload and still listed in this
      month's; the logged payment shows in last month's Activity. Setup's
      Undo for last month brings last month's row back.
- [ ] **UX-244. Keep "Clear debt" inside the card on a small phone** (impact: high, effort: S) —
      2027-01-01 audit, `/dashboard/budget` Overview, "Who owes whom" with a
      Swish debt of 4 299,50 kr. At 320 px the amount, "Pay with Swish" and
      "Clear debt" sit on one line that can't wrap
      (`src/components/budget/household-balances.tsx:252`, `shrink-0`), so
      "Clear debt" ends at 322 px, and "Reglera skuld" at 341 px, in a row
      that ends at 298 px: the card cuts it off, and focusing it scrolls the
      whole card sideways, cutting the start of every line. At 412 px with
      200% text both buttons run out of the card, by up to 271 px. "Clear
      debt" is the only way to record the repayment. Let the amount and the
      buttons wrap, with 8 px between the buttons.
      In the same row "Pay with Swish" is a solid primary (`:261`) beside
      the page's "Add transaction", two primaries on one view: make it
      `secondary`. Breaks M1, M9 and Hierarchy (one primary action).
      Acceptance: an e2e test in the `mobile` project seeds a debt the user
      owes to a member with a Swish number. At 320 px wide in `en` and `sv`,
      and at 412 px with the root font at 200%, both buttons lie inside
      their row, the card's `scrollWidth` equals its `clientWidth`, and
      `expectTargetsApart` passes on the row. `expectOnePrimaryAction`
      passes on the Overview.
- [ ] **UX-245. Budget row buttons say which row they act on** (impact: med, effort: S) —
      2027-01-01 audit, `/dashboard/budget` and `/dashboard/personal-budget`,
      Overview and Setup (the markup is the same at every width). With two
      bills due, a screen reader's button list reads "Log, Log, Log payment,
      Log payment, Remove repayment, Remove repayment", with nothing to tell
      the rent from the broadband, while the "⋯" beside each already says
      "More actions for Hyra".
      The buttons, in `src/components/budget/`:
      - Needs attention: "Log" (`due-recurring-widget.tsx:275`) and, on the
        personal budget only, a shared bill's "Log payment" (`:394`).
      - Needs attention and Setup: a planned item's "Log payment" or "Log
        income" (`planned-expenses-panel.tsx:424`).
      - Setup: "Undo" and "Resume" (`recurring-templates-panel.tsx:166`,
        `:241`).
      - "Who owes whom", household only: "Clear debt" and "Remove repayment"
        (`household-balances.tsx:109`, `:325`).

      Give each an accessible name that starts with its visible words (or
      today's label, for the icon-only "Remove repayment") and then names the
      row: "Log Hyra", "Log payment for Dentist", "Undo Hyra", "Clear debt:
      Anna to Erik", and a repayment's people, amount and date. Both pages
      share these components, so the strings go in both the `budget` and
      `personalBudget` dictionaries ("Who owes whom" in `budget` only), in
      `en.ts` and `sv.ts`. With amounts hidden, the name must hide the amount
      too. Visible text stays as it is. Breaks Accessibility and M10.
      Acceptance: an e2e test on `desktop` and `mobile` finds each button by
      its own full name with `getByRole`, and no two visible buttons in Needs
      attention, "Who owes whom" or Setup's Bills & income share a name. It
      seeds differently named rows, two of each: on the household budget due
      recurring items, accounted-for items, paused items, planned bills and
      repayments; on the personal budget due recurring items, planned bills
      and shared recurring household bills.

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
outside the opt-in Acorn stash). Two gaps were
left, both since built: GAP-114 and GAP-115 (see REQUIREMENTS.md, "Mark meal as
cooked" and "Show in metric").

### 2026-12-31 scan

Checked ezBookkeeping's (1.4.0 to 2.2.0), Norish's (0.21 to 0.28),
Donetick's (0.1.92 betas) and RecipeSage's (4.1.0 to 4.1.8) GitHub releases
pages, plus Listonic, AnyList, Samsung Food and Actual Budget from search
summaries, which showed nothing new and dated that we lack. Most of it is
already here: recipes shared as text (GAP-43), pantry matching, and MCP
tools. Not filed: Donetick's time away for a member (the question GAP-20
already asks), and nutrition targets (a new area). Three gaps were left, all
in logging what the household spends and all since built: GAP-116 (a bill
every 3 months), GAP-117 (share a receipt photo) and GAP-118 (several
expenses in a row).

### 2027-01-01 scan

Checked Spliit's 1.22 to 1.30 release notes (its GitHub releases page), plus
Bring!, Listonic, Plan to Eat, Grocy, YNAB, Quicken Simplifi, Copilot Money,
Actual Budget, Tricount and Skylight from search summaries (Plan to Eat's and
Actual Budget's sites weren't reachable, the rest weren't opened). Most of it
is already here: what's left to split
while typing shares, planner search (GAP-59), prices per store (GAP-6), a
shared budget with its own logins, and repeating chores. Not filed: settling
up in another currency (GAP-38, turned down), bank sync (INFRA-2), and
Skylight's events from a photographed flyer (a new use of AI, and what it
would read is personal). Two gaps are left:

- [ ] **GAP-119. Search transactions in every month** (impact: med, effort: M) —
      the Transactions tab's search only filters the month on screen
      (`src/components/budget/transaction-list.tsx:351`), so "when did we
      last pay the plumber?" means paging back month by month. On the first
      of a month it is worse: with nothing logged yet the list returns
      before the search field is drawn (`:360`). YNAB and Simplifi search
      every account at once, and our own assistant tool already takes any
      dates (`src/lib/mcp/tools/budget.ts:271`). No schema change.
      Keep the instant month filter. While a term is typed, show a "Search
      all months" ("Sök i alla månader") button under the results and in the
      "No transactions match" state, and draw the search field in an empty
      month too. The button calls a read-only Server Action, one per budget:
      scoped by `requireHousehold()` (on the personal budget, by the
      session's user), the term Zod-validated, rate limited like
      `searchHouseholdAction`. Match with `transactionMatchesSearch`, in the
      two steps `list_transactions` uses (light rows first, then the matches
      in full). Move the shared part, `findTransactions`, out of
      `src/lib/mcp/tools/budget-shared.ts:168` rather than copying it. Show
      the newest 50, and "Showing 50 of 73" past that. Each shows its date,
      the year included when it isn't this year's: the month's own list
      leaves the year out (`transaction-list.tsx:169`), but here "Tue 3 Mar"
      could be any year's. `upcomingDayHeading` has the same rule
      (`src/app/dashboard/calendar/upcoming.ts:101`). A row opens its own
      month with the term kept (`budgetHref` with `month`, `tab` and `q`), the
      month being the budget month of its date (`periodKeyOf`), not the
      calendar one. The category filter applies too. Hidden amounts stay
      hidden (GAP-97). On the personal budget the results are the user's own
      rows, without the shared household shares, and say so. Not offered in
      the read-only household view. Changing the term clears the old results,
      and a dropped request shows an error with the term kept (M8). Reads
      money and never changes it.
      Acceptance: action tests for both budgets cover tenancy, a bad term,
      the rate limit, and the cap with its count. An e2e spec on `desktop`
      and `mobile`, for both budgets, seeds an expense three months back and
      none of that name this month, searches, taps "Search all months", sees
      it with its date, taps it and lands on that month with the row listed;
      a second test does it from a month with no transactions at all, for an
      expense 13 months back, and checks that its year shows.

- [ ] **GAP-120. Let a calendar event last several days** (impact: med, effort: M) —
      an event has one date (`prisma/schema.prisma:1988`), so a holiday, a
      school break or a visiting grandparent is either one day with the rest
      in the notes, or the same event typed for each day. Importing an .ics
      file (GAP-92) drops the other days without saying so: a later-day
      `DTEND` is ignored (`src/lib/ics-import.ts:192`). Apple's and Zoho's
      calendars, like most, take an end date.
      Add a nullable `HouseholdEvent.endDate` (`@db.Date`), the last day,
      inclusive, so it adds a migration: build it under Phase 2's rules.
      First version: all-day one-offs only, at most 31 days. The sheet gets
      a "Last day" ("Sista dag") field, shown while there is no time and no
      repeat. The server refuses an end before the start, one more than 31
      days long, or one combined with a time or a repeat.
      - **Agenda**: the event is on each day it covers, with "Day 2 of 8"
        ("Dag 2 av 8"). One that started before today still shows: the
        `date >= from` filters have to look at the last day instead
        (`src/app/dashboard/calendar/upcoming.ts:52`,
        `src/app/api/calendar/[token]/route.ts:118` and the same rule in
        `src/lib/calendar-feed.ts:200`).
      - **"Show later"**: `hasLater` (`upcoming.ts:74`) only looks for a
        repeat or an event that starts after the window. It must also be true
        when an event's last day is after the window's end, or a trip from
        day 58 of the 60 stops at "Day 3 of 8" with no way to the rest.
      - **Home's "Coming up"** lists it once, not three times.
      - **Reminders and Wrapped** count it once, on its first day. Both use
        `expandEventOccurrences` (`src/lib/household-events.ts:106`), so
        expand the extra days in `buildAgenda` and leave that function as
        it is.
      - **Calendar feed**: one VEVENT with a `DTEND` on the day *after* the
        last one (the iCalendar end is exclusive).
      - **Import**: an all-day one-off with a later `DTEND` or a `DURATION`
        of days keeps its days. Over 31 days, timed or repeating imports as
        it does now.
      - **Assistant tools and the data export** carry the last day.

      Acceptance: unit tests for the agenda (an event running across the
      window's start and end, and "Show later" offered when the only thing
      left is the rest of an event that runs past the end), the reminder sent
      once, the feed's exclusive end, and the import both ways; action tests
      for each refused combination; an e2e spec on `desktop` and `mobile` adds
      a four-day event, sees it on all four days and once on Home, shortens it
      to two days, reloads and finds it on two.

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

