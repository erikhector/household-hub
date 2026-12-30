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
- [ ] **MAINT-12. ESLint 10** (low, S, own PR — touches `package.json`/lockfile) `[!]` —
      the rest of MAINT-12 is done (REQUIREMENTS.md, "Migration drift and
      tooling pins"). Waiting on `eslint-config-next`'s plugins:
      `eslint-plugin-react` 7.37.5, `eslint-plugin-import` 2.32.0 and
      `eslint-plugin-jsx-a11y` 6.10.2 (still the latest on 2026-11-10)
      declare `eslint` peers up to `^9`, so 10 only installs by overriding
      them. When all three accept 10, bump `eslint` + `eslint-config-next`
      and drop the `eslint` ignore in `.github/dependabot.yml`.

### UX

- [ ] **UX-237. Keep a typed recipe or meal when a save doesn't get through** (impact: high, effort: L) —
      in Meal planning one dropped request replaces the page with "This
      page hit a problem", and a recipe someone just typed in goes with it.
      Tasks, budgets, inventory, profile and shopping already handle this
      (UX-222, UX-225, UX-231, UX-234); here only some dialogs do. Breaks
      M5 and M8.
      Reproduced with `dropServerActions` on Pixel 7, `/dashboard/meal-planning`;
      each of these ended on the error page:
      - Create recipe (`src/components/meal-planning/recipe-form-dialog.tsx:375`,
        the ingredient check that runs before the save).
      - The recipe star (`recipe-manager.tsx:696`).
      - Add meal with a custom meal (`meal-entry-dialog.tsx`, its
        `useActionState` action).
      - Mark as cooked: opening it (`mark-cooked-dialog.tsx:279`) and
        confirming it (`:136`).
      - Move meal (`move-meal-dialog.tsx:91`).
      - Opening "Add missing ingredients" (`missing-ingredients-dialog.tsx:199`).
      From the code, not driven, the same unguarded calls:
      - Forms and dialogs: the recipe save itself (create and edit,
        `recipe-form-dialog.tsx:396`), the import from a web address
        (`:503`) and "Review ingredient matches" (`:568`), Edit meal (the
        same action as Add meal), Add to plan (`add-to-plan-dialog.tsx:128`),
        adding the missing ingredients (`missing-ingredients-dialog.tsx:153`),
        importing from a file (`recipe-file-import-dialog.tsx:70`, `:100`)
        and saving a week as a template (`plan-template-dialogs.tsx:54`),
        which loses the typed name.
      - Taps: Cook soon and Duplicate (`recipe-manager.tsx:710`, `:654`).
      - Toast buttons: Undo and "Plan leftovers" after cooking
        (`mark-cooked-dialog.tsx:153`, `:201`, `:225`), and Undo of a
        duplicate (`recipe-manager.tsx:666`), a copied week
        (`week-planner-helpers.ts:81`), "Fill empty days"
        (`fill-empty-days-dialog.tsx:135`), an applied template
        (`plan-template-dialogs.tsx:166`) and a deleted one (`:198`). All
        but the last have a `.then` with no rejection handler, so they fail
        with no message rather than with the error page.
      With the reproduced ones, that is every unguarded Server Action call
      in `src/components/meal-planning/` on 2026-12-30, and the scope of
      this item. The rest there (week picks, bulk edit, meal prep, photo
      import, Discover, search, deletes) already catch a dropped request.
      Fix with the existing helpers: `settleOptimisticAction` for taps,
      `useDialogFormAction` or `guardFormAction` for forms,
      `undoToastAction` for Undo. Dialogs stay open with their values; one
      that couldn't load its preview shows the error with "Try again". The
      recipe form must also leave its "Checking ingredients…" state, which
      a throw skips today (`recipe-form-dialog.tsx:374`). A lost response looks the same as a lost
      request, so check what a second attempt does before offering one:
      where it would add a second recipe or meal, or take ingredients off
      twice, use a message that is true either way ("We couldn't confirm
      that was saved. Check … before trying again."), as UX-234 did.
      Also: `src/app/dashboard/error.tsx:66` picks its language from the
      cookie alone, so a Swedish account on a device without that cookie
      gets the error page in English. `getDocumentLocale()`
      (`src/lib/i18n/client-locale.ts`) covers that case.
      Acceptance: an e2e spec on `desktop` and `mobile`, `en` and `sv`,
      drops the request for each action above, reproduced or not, toast
      buttons included: the error page never shows, an error is on screen, a dialog that was open still has what was
      typed, and once the connection is back the same action goes through
      without retyping. With the response lost instead, creating a recipe
      and adding a meal say it couldn't be confirmed.
- [ ] **UX-238. Fix two layout breaks in recipes on phones** (impact: med, effort: S) —
      both found on `/dashboard/meal-planning?tab=recipes`. Break M1 and M9.
      - New recipe, Swedish: "Importera från ett foto" and "Klistra in ett
        recept" are wider than their buttons, and at 320 px their text runs
        over each other. The photo button's text also spills into its
        padding at 360 and 375 px; both fit from 390 px. The row is
        `flex-wrap`, but `flex-1` lets the buttons shrink below their text
        instead of wrapping (`recipe-form-dialog.tsx:769`). The photo
        button only shows with an AI key set.
      - Cook mode: steps show in a strip under the bar with "Next step" and
        "Close", at every phone width tried (320 to 412 px). The bar is
        `sticky bottom-0` (`cook-mode-dialog.tsx:474`) and stops 32 px above
        the screen's edge, short of the dialog's bottom padding.
        `DialogFooter` (`src/components/ui/dialog.tsx:565`) already solves
        this for other sheets by offsetting that padding.
      Acceptance: on `mobile`, with the viewport set to 320, 360 and
      412 px, in `en` and `sv`: neither import button in the New recipe form
      has a `scrollWidth` larger than its `clientWidth`, and with Cook mode
      scrolled to the top, the middle and the end, no step or ingredient is
      visible below the bottom bar.
- [ ] **UX-239. Write meal and recipe amounts with a decimal comma in Swedish** (impact: med, effort: M) —
      Swedish shows "2,5 dl" in a recipe and in Cook mode, but Mark as
      cooked opens the same amount as "2.5" (seen on Pixel 7 in `sv`).
      UX-236 fixed this for shopping (REQUIREMENTS.md, "Shopping writes
      them the same way"). Breaks Consistency.
      Seen: the amount field in Mark as cooked, which Record prep shares
      (`src/components/meal-planning/cooked-ingredients-checklist.tsx:16`).
      From the code, the same raw number:
      - that list's "in stock" amount, "Recipe needs …" note and
        "Remember: 1 dl = 0.5 …" line (`:51`, `:107`, `:122`), and its "Not
        counted" rows (`not-counted-ingredients.tsx:94`);
      - Add missing ingredients: the field and the "already on the list"
        text (`missing-ingredients-dialog.tsx:212`, `:240`);
      - the recipe form: ingredient and sub-recipe amounts when editing
        (`recipe-form-dialog.tsx:85`, `:173`), after an import (`:476`) and
        after pasting (`recipe-ingredient-rows.ts:78`);
      - the recipe form's protein, carbs and fat per serving
        (`recipe-form-dialog.tsx:296`, `:299`, `:302`, and again on reopen
        at `:611`, `:614`, `:616`), and the same three in the recipe's
        nutrition line (`recipe-manager.tsx:562`, `:565`, `:568`);
      - the recipe form's ingredient review: the suggested conversion and
        "in this recipe only" amount (`roundHint` in
        `src/lib/recipes/unit-choice.ts:43`, used at `:89` and `:90`).
      That is every place in Meal planning that writes a decimal as the raw
      number. Calories, servings and portions are whole numbers, and the
      planner's weekly nutrition recap rounds its totals to whole grams, so
      those need no change.
      Use `formatDecimal(value, locale, 10)`, as UX-236 does for
      quantities, so a field saved as it opened leaves the stored number
      alone. The "already on the list" text rounds to two decimals today,
      so it takes `formatTwoDecimals`. The fields already read both a comma
      and a dot; the hidden `rememberFactor` input keeps the plain number.
      Acceptance: on `desktop` and `mobile` in `sv`, a recipe with 2.5 dl
      of a linked ingredient and 12.5 g of protein shows "2,5" in Mark as
      cooked, Record prep, Add missing ingredients and Edit recipe, and
      "12,5" in Edit recipe and the recipe's nutrition line; saving Edit
      recipe unchanged keeps 2.5 and 12.5 in the database. A linked item
      whose unit the recipe's can't convert to shows a comma in the
      "Remember: 1 dl = …" line of Mark as cooked, and ticking it saves the
      right factor; a suggested conversion in the ingredient review shows
      one too. `en` still shows a dot in all of these.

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
outside the opt-in Acorn stash). Two gaps were left:

- [ ] **GAP-114. Date leftovers by the day the meal was cooked** (impact: high, effort: M) —
      the morning after an unlogged dinner the app asks "Did you forget to
      log {name}?" (`syncMealNotLoggedNotifications`,
      `src/lib/notifications.ts:639`), but logging it then dates the
      leftovers from the tap (`markMealEntryCookedAction`,
      `src/app/dashboard/meal-planning/cooking-actions.ts:559` and `:586`).
      Monday's chili logged on Wednesday says it was cooked on Wednesday and
      is good until Saturday, not Thursday. The entry's `date` alone can't
      settle it: Monday's chili may really have been cooked on Wednesday,
      through the same dialog and action, and today that case is right.
      Nothing edits a batch's dates afterwards, so the cook has to say which.
      Mealie 3.33 lets you correct a recipe's last-made date, and Tandoor
      lets you edit its cook log.
      Dialog (`mark-cooked-dialog.tsx`): for a planned meal dated before
      today (the user's own day), typing a leftovers count above 0 shows
      "Cooked on" ("Lagad") under that field, with two radios: the planned
      day ("Mon 28 Dec") and "Today" ("Idag"). It starts on the planned day,
      or on today when the dialog was opened by Cook mode's "Done — mark as
      cooked" (`meal-entry-row.tsx:368`; the row's own "Mark as cooked"
      shares that dialog, so the row has to tell it which one opened it).
      Without leftovers the day would change nothing, so it isn't asked. Nor
      is it for a meal dated today or later, one eaten from a batch, or "I
      cooked this" on a recipe, which is always today.
      Action: `markMealEntryCookedAction` reads the choice as `cookDay`,
      `planned` or `today`, never a date from the client, and rejects any
      other value before writing. `planned` on an entry dated before today
      sets the batch's `cookedAt` to the entry's `date` and its eat-by to
      `defaultBatchExpiry` of that. `today`, no value, or an entry dated
      today or later keeps today's behaviour. `consumedAt` stays the moment
      of the tap: `cook_recipe`'s retry guard (`recentCook`) reads it.
      Assistants: `cook_recipe` is given the day it was cooked, so
      `markRecipeCookedTodayAction` always passes `planned`, and an earlier
      `date` dates the leftovers. `cook_meal` gets an optional `cookDay`
      that defaults to `planned`, as the dialog does; its description says to
      pass `today` for a meal planned earlier but cooked today.
      `record_prep`'s guard (`recentPrep`,
      `src/lib/mcp/tools/meal-cooking.ts:444`) tells leftovers from a prep by
      `consumedAt` equal to `cookedAt`; a batch dated to an earlier day falls
      outside its five-minute window, so test that it isn't taken for a prep.
      Not in scope: "Last cooked" (`recipe-cooked-stats.ts:17`) keeps reading
      `consumedAt`. The chosen day is stored only on the leftovers batch, so
      correcting it there needs a new column on the entry. No schema change
      here.
      Acceptance: unit tests for a meal planned two days ago with `planned`
      (batch cooked that day, eat-by three days after it), with `today` and
      with no value (cooked now, eat-by three days from now), an invalid
      value (nothing written), today's and a future meal with `planned`
      (cooked now), `cook_recipe` with an earlier `date`, and `cook_meal`
      with and without `cookDay`. An e2e spec, on desktop and mobile, cooks
      dinners planned two days ago with 2 portions left over: from "Mark as
      cooked" the planned day is preselected and Meal prep shows an eat-by of
      tomorrow; from Cook mode's Done, today is preselected and the eat-by is
      three days from today; and today's dinner shows no "Cooked on".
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

