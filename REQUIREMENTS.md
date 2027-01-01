# REQUIREMENTS.md

Single source of truth for what Squirrel is and how it's built — for AI
coding agents (including any future autonomous build loop) and humans alike.
Update this file whenever product decisions change, and keep it in sync with
what's actually implemented.

## Product summary

Squirrel tracks a household's grocery/pantry inventory, flags items
that are running low, auto-generates shopping lists from what's missing,
plans weekly meals, analyzes grocery cost trends, and tracks general
household income/expenses (one-time and recurring). It's built as a
multi-tenant product — any number of independent households can sign up and
use it, each fully isolated from the others.

## Stack

TypeScript end-to-end, chosen for being well-known, well-documented, and
easy for AI coding agents to work in correctly:

- **Next.js** (App Router) — UI + API via Server Actions / Route Handlers
- **PostgreSQL** via **Prisma** — schema in `prisma/schema.prisma`. Local dev
  runs Postgres via `docker-compose.yml`; point `DATABASE_URL` at any Postgres
  (e.g. Supabase, Neon, RDS) for other environments.
- **Auth.js (next-auth v5)** — email/password (Credentials provider), JWT
  sessions. Config is split: `src/lib/auth.config.ts` holds the Edge-safe
  parts (session/callbacks, no providers) used by `src/proxy.ts`;
  `src/lib/auth.ts` adds the Prisma-backed Credentials provider and is only
  imported from Node-runtime code (Server Actions, Route Handlers). Don't
  import `src/lib/auth.ts` from `proxy.ts` — Prisma's driver adapter doesn't
  run in the Edge runtime.
- **Tailwind CSS + shadcn/ui** — component library. This project's shadcn
  setup uses **Base UI**, not Radix: compose components with the `render`
  prop (e.g. `<DialogTrigger render={<Button>Add item</Button>} />`), never
  Radix's `asChild` — `asChild` silently leaks through as a DOM attribute and
  produces nested `<button>` hydration errors instead of failing loudly.
  A `Button` whose `render` element carries an `href` (a `Link` or `<a>`)
  exposes `role="link"`, not Base UI's default `role="button"`, so a
  screen reader announces a link for something that navigates (UX-68); e2e
  finds these with `getByRole("link", …)`. A `role` passed at the call
  site still wins.
- **Zod** validates every form and action input; forms use React's
  `useActionState` + native `<form action={...}>` directly, which is enough
  for their shape (react-hook-form is not installed).
- Prisma's client generator is the new `prisma-client` (Prisma 7), which
  **requires an explicit driver adapter** — see `src/lib/prisma.ts`
  (`@prisma/adapter-pg`). A bare `new PrismaClient()` throws at runtime.
  `src/lib/prisma.ts` builds its own `pg.Pool` (rather than letting
  `PrismaPg` construct one) so it can set `max` (20 by default, overridable
  with `DATABASE_POOL_MAX` — the budget page alone fires ~14 queries in
  parallel) and a 10s `idleTimeoutMillis`, and registers that pool with
  `attachDatabasePool()` from `@vercel/functions` so an idle client doesn't
  leak past a suspended Fluid compute instance (a documented no-op off
  Vercel). See DEPLOYMENT.md §3 ("Connection pooling") for how this
  interacts with the pooler `DATABASE_URL` must point at in production.
  **Dropped connections (BUG-1)**: the pool also has a 10s
  `connectionTimeoutMillis` and an `error` listener that reports an idle
  client dying (via `reportError`, so it reaches Sentry) and lets pg discard
  it, rather than crashing the process. The exported client is extended
  (`src/lib/db-retry.ts`) so a *read* (`find*`, `count`, `aggregate`,
  `groupBy`, `$queryRaw`) that fails with "Connection terminated
  unexpectedly" is retried once on a fresh connection; writes are never
  retried, since they may already have been applied.
  **Slow hand-out (BUG-5)**: interactive `prisma.$transaction(async …)` calls
  in the shopping-list and inventory actions pass `INTERACTIVE_TX_OPTIONS`
  (`src/lib/db-transaction.ts`: `maxWait` 10 s, `timeout` 15 s) instead of
  Prisma's 2 s / 5 s defaults, which a slow connection hand-out could
  exhaust before the first write. The tick action (`togglePurchasedAction`)
  returns the usual generic error state if the transaction still fails
  (P2028 included), so the row reverts with a toast instead of a 500.
- **Sentry is kept out of the root bundle (PERF-8).** The browser SDK is
  only ever loaded through a dynamic `import("@sentry/nextjs")` behind a
  `NEXT_PUBLIC_SENTRY_DSN` check, in `src/instrumentation-client.ts`
  (`init` and `onRouterTransitionStart`) and `src/lib/sentry-client.ts`
  (`captureClientException`, used by `error.tsx` and `global-error.tsx`).
  The DSN is inlined at build time, so with none set no Sentry chunk is
  emitted and `/login` etc. no longer carry ~130 KB gzipped of it. Never add
  a static `@sentry/nextjs` import to client code. With a DSN set, the SDK
  loads async, so an error in the first moments before the chunk arrives
  isn't captured. `withSentryConfig` (applied only when `SENTRY_DSN` is set)
  also passes `bundleSizeOptimizations` (debug statements, tracing and
  Session Replay code excluded; `tracesSampleRate` is 0 and Replay is never
  enabled).
- **Sentry sends error details only (DEPS-5).** `@sentry/nextjs` 11 collects user
  info, cookies, headers, bodies, query strings and stack-frame local
  variables unless each is opted out, so both `Sentry.init()` calls pass
  `SENTRY_DATA_COLLECTION` (`src/lib/sentry-data-collection.ts`): Sentry's
  documented equivalent of v10's `sendDefaultPii: false`, plus local
  variables, database query data and the AI/MCP categories off. That keeps
  what the privacy page describes (message, stack trace, page address,
  browser and device). `sentry-data-collection.test.ts` pins the opt-outs
  and that the server's `register()` passes them. Re-checked on DEPS-12's bump to
  11.20.0: Sentry's `DataCollection` options are unchanged since 11.17.0, so
  the opt-outs still cover every category. Re-checked on DEPS-19's bump to
  11.28.0: the only key left at its default is `frameContextLines`, the
  source lines around each stack frame, which is the app's own code and
  not user data. Re-checked on DEPS-22's bump to 11.29.0: the
  `DataCollection` options are the same as in 11.28.0, and the reworked
  Vercel cron check-ins stay opt-in (`_experimental.vercelCronsMonitoring`,
  which `next.config.ts` doesn't set).
- **Cache Components is on, with nothing cached yet (PERF-31).**
  `next.config.ts` sets `cacheComponents` and `partialPrefetching`, the
  prerequisite for `"use cache"` (PERF-32a on). The five route handlers
  (`/api/health`, both crons, the digest unsubscribe redirect and the
  calendar feed) dropped `dynamic = "force-dynamic"`, which the flag
  rejects; they read the request or the DB, so they stay uncached. The root
  layout and `dashboard/layout.tsx` read no runtime data themselves: the
  locale, theme preference and cookies (root) and the session, household
  and cookies (dashboard) sit in `RootChrome` / `DashboardShell` under a
  `<Suspense fallback={null}>`, so the layouts can prerender. The empty
  fallback matches what a blocking render showed, and each route's own
  `loading.tsx` still shows inside the shell. `getUserPreferences`, `requireUserId`,
  `requireHousehold` and the three public pages that call `auth()` directly
  `await connection()` first, because Auth.js can reach
  `crypto.getRandomValues()` for a visitor with no session cookie, which Next
  rejects as an unstable value unless the render is already per-request. One visible difference: the
  server-rendered `<html lang>` is `en` and `HtmlLang`
  (`src/components/i18n/html-lang.tsx`) sets the real locale from an inline
  script before any content paints (the locale needs a DB read, which would
  make the whole document request-bound), so a client that runs no
  JavaScript sees `lang="en"`. `e2e/smoke.spec.ts` and `public.spec.ts`
  assert `html[lang]` in both languages.
- **Home's household data can be cached, behind a flag that's off
  (PERF-32a).** `HOME_CACHE=1`, with both Upstash variables set
  (`src/lib/home-cache-flag.ts`), turns it on; anything else, the default
  included, leaves Home and every action exactly as before. On:
  - `src/lib/home-data.ts` holds the household half of Home's parallel
    batch (tasks, items, active lists, list count, household budget and
    safe to spend, tonight's dinner and missing ingredients, planned-meal
    count, prep batches, sample-data state) and runs it through
    `"use cache: remote"`, keyed by household, user, UTC day and budget
    period, tagged `householdTag(id, "home")`, with `cacheLife` stale 30 s,
    revalidate 5 min, expire 1 h. The page keeps the rest per request: the
    three cookie-backed setup flags, the user's name and personal budget,
    the member count, incoming stock, and the Coming up card's events
    (GAP-35's `ComingUpCard` runs its own small query, so the calendar's
    actions need no invalidation). `HOME_CACHE_TIMING=1` logs the
    batch's time (`home batch`, cache on or off, no ids) for PERF-32b's
    measurement.
  - `householdTag(id, area)` (`src/lib/household-cache.ts`) builds every
    tag as `household:<id>:<area>`, so none is unscoped.
  - Every Server Action that writes data in that batch (tasks, inventory and
    item conversions, shopping lists and items, the share-link tick,
    receipts, meal planning, prep, budget categories, transactions,
    recurring items, planned expenses, barcode stock, sample data) calls
    `invalidateHome(householdId)`, `updateTag` on that tag, next to its
    `revalidatePath` calls. A no-op while the flag is off.
  - `next.config.ts` registers `src/lib/cache/redis-cache-handler.mjs` as
    `cacheHandlers.remote`, on the rate limiter's Upstash Redis. Reads
    (`get`, `refreshTags`) time out after 60 ms, the client never retries,
    and any error is a miss, never a slow or broken page. Invalidations go
    to a Redis sorted set, which `refreshTags` reads once per request, so
    one instance's `updateTag` reaches the others; while that read is
    failing, every read misses without asking Redis. It checks soft (path)
    tags itself, so `revalidatePath` clears entries too, for every
    household (a path tag isn't scoped). With `HOME_CACHE_TIMING=1` each
    read logs its outcome (hit, miss, invalidated, unsynced, error) with
    running counts, no keys or ids. Entries live at most 7 days, as long as an invalidation is
    remembered.
  - Writes outside a Server Action don't clear it: the crons, the
    background AI category fallback and anything run straight against
    Postgres. The 5 min revalidate bounds how long Home can show those
    stale. PERF-36 adds `revalidateTag` to the crons.
  - Tests: `household-cache.test.ts` (tag and flag), `home-data.test.ts`
    (which path runs, what it tags, the keys), `redis-cache-handler.test.ts`
    (hit, miss, timeout, refreshTags across instances, soft tags) and
    `e2e/home-cache.spec.ts` (a task renamed on Tasks and ticked on Home,
    and an item renamed on its page, show on Home at once). DEPLOYMENT.md,
    "Home cache (PERF-32)", says how to turn it on and what to measure
    (PERF-32b).
- **Recently visited pages stay in the browser for 15 s (PERF-21).**
  `next.config.ts` sets `experimental.staleTimes.dynamic` to 15 (Next 16's
  default is 0), so switching back to a tab seen seconds ago reuses its
  cached payload instead of a server render plus the page's queries. A
  Server Action's `revalidatePath` clears this client cache, so your own
  edits show at once; another household member's change can take up to 15 s
  to appear on a client navigation (a reload always shows it). `static`
  keeps its 5 min default. The flag is experimental in Next; reverting is
  deleting the block. It still applies with Cache Components on (PERF-31):
  only Home's cached batch uses `cacheLife`, and only with PERF-32a's flag
  on (stale 30 s, Next's minimum), so otherwise there is no `stale` value to
  conflict with it; once routes do, `cacheLife`'s `stale` replaces it per route. `e2e/flows.spec.ts`
  ("an edit still shows after navigating away and back") covers it.
- **Dialogs load on first use (PERF-26).** A dialog is most of a heavy
  page's unused JS, so a page declares each one's chunk with
  `createLazyDialogLoader(() => import(...))` (module level, shared; the
  meal planning ones are in `src/components/meal-planning/lazy-dialogs.ts`)
  and renders it through `<LazyDialog>` from
  `src/components/ui/lazy-dialog.tsx`, which mounts the real component the
  first time it is asked to open and keeps it mounted after. Two ways to
  ask: a dialog that opens through a Base UI handle (`createDialogHandle`)
  is opened with `openLazyDialog(handle)` where `handle.open(null)` used to
  be (the host waits for the chunk and for the Root to attach, because a
  handle ignores `open()` until one is mounted); a dialog the parent
  controls with an `open` prop passes `open` to `<LazyDialog>`. The chunk is
  fetched before it's needed so the first open is no slower than before: in
  idle time after the host hydrates (`requestIdleCallback`, a short timeout
  on Safari), and on pointer-enter, focus or touch-start of an opener that
  spreads `preloadOnIntent(loader)`. A tap that still beats both opens the
  dialog as soon as the chunk arrives. A chunk that fails to load (offline,
  or replaced by a deploy) shows the page's generic error toast (the page
  wraps itself in `LazyDialogErrorMessage`) and the next tap retries.
  Applied to the meal planning page group (`week-planner.tsx`,
  `recipe-manager.tsx`, `prep-tab.tsx`, `cook-now-list.tsx`): meal entry
  (add and edit), cook mode, mark cooked, move, fill empty days, missing
  ingredients, add to plan, recipe form, record prep and plan portions.
  Dialogs that used to own their trigger (meal entry, recipe form, record
  prep, add to plan) now take a `handle`, with the opener button kept in
  the page (`AddMealSlot` in the planner, `LazyAddToPlan` for the Cook now
  tab's server-rendered rows). `e2e/meal-planning-lazy-dialogs.spec.ts`
  covers the first tap without the idle prefetch and the failed-load toast
  and retry (with the service worker blocked, since `page.route()` can't
  see requests it handles).
  The shopping list (PERF-25) uses it too: item form, receipt scan, put
  away, import, resolve mappings, reorder sections, rename, save template
  and partial price (loaders in `src/components/shopping/lazy-dialogs.ts`).
  Openers stay in the page's own chunk: a dialog that owned its trigger
  either gets a handle plus eager opener buttons (a row's edit form:
  `ShoppingItemEditTriggers`) or a same-looking stand-in via `fallback`
  (`LazyReceiptScan`, whose real component mounts with its menu already
  open). The lists overview's Register receipt (PERF-40) works the same
  way: `LazyRegisterReceipt` is the stand-in for `RegisterReceiptDialog`,
  so the overview's first load, where most visits only open a list,
  doesn't carry its matcher, item combobox and review rows.
  `e2e/shopping-lazy-dialogs.spec.ts` covers the first tap and the
  failed-load toast and retry, on the list page and the overview.
  Every lazy-loading spec's failed-load test refuses chunks through
  `failChunkLoads` (`e2e/ui.ts`), whose `goOnline()` waits until every
  refused fetch has failed in the page before scripts go through again
  (MAINT-122): the import fails as soon as one chunk gives up, while
  Turbopack may still be retrying another, and a tap that joins that
  retry fails again.
  The inventory page group is lazy too
  (`src/components/inventory/lazy-dialogs.ts`): the header's stock scan,
  bulk paste, bulk scan, AI shelf scan and Add item, a row's Edit form
  and the empty state's Add item (`ItemFormDialog`), and the item page's
  Change unit and Merge into (`LazyChangeUnit` and `LazyMergeInto` in
  `item-page/lazy-item-dialogs.tsx`, since the page is a Server
  Component). Those dialogs take a `handle` instead of a `trigger`, and
  the phone's ⋯ menu and floating Add item open the same single instance
  the desktop buttons do. `e2e/inventory-lazy-dialogs.spec.ts` covers the
  first tap and the failed-load retry.
  The budget pages (household and personal, PERF-30) are lazy too
  (`src/components/budget/lazy-dialogs.ts`): add and edit transaction,
  log a recurring item, add and edit a planned bill or income, and log a
  shared expense. Those four dialogs (`TransactionDialog`,
  `RecurringTemplateDialog`, `PlannedExpenseDialog`,
  `LogSharedExpenseDialog`) take a `handle` instead of a `trigger`. Rows
  render many of them, so the call sites use the wrappers in
  `lazy-budget-dialogs.tsx` (`LazyTransactionDialog` and its siblings),
  which keep the old `trigger` element in the page's chunk, give each
  opener its own handle and share one loader, so a row's Edit button or
  the swipe row's Edit still opens it on the first tap.
  `e2e/budget-lazy-dialogs.spec.ts` covers the first tap and the
  failed-load retry.
  The dashboard shell's popups (PERF-27) are lazy on every page
  (`src/components/dashboard/lazy-shell.ts`): the command palette
  (`command-palette.tsx` keeps only the ⌘K listener and the `open` state;
  the dialog is `command-palette-dialog.tsx`), the household switcher's
  menu and create form (`household-switcher-menu.tsx`) and the bottom bar's
  More menu (`bottom-nav-more-menu.tsx`). A Base UI menu positions against
  the trigger inside its Root, so the two menus use the `LazyReceiptScan`
  shape: the trigger stays in the shell as a same-looking stand-in, and a tap
  mounts the real menu with `defaultOpen`. The dashboard layout wraps the
  shell in `LazyDialogErrorMessage`. `e2e/shell-lazy-popups.spec.ts` and
  `e2e/shell-lazy-more-menu.mobile.spec.ts` cover the first press or tap
  and the failed-load retry. The ⌘K listener attaches in a passive effect,
  after React already owns the shell's elements, so the spec presses the
  shortcut again until the palette or the load error shows rather than
  pressing once after `expectHydrated` (MAINT-95). UX-165 (M2): the menu opens upward, so "Log out"
  is its top row, farthest from the thumb, never the last.
- **Hidden tabs are not wrapped in `<Activity>` (PERF-29, tried and
  dropped 2026-10-28).** Wrapping the inactive tabs of `MealPlanningView`
  and `BudgetTabs` in `<Activity mode="hidden">` cut long-task time
  before the tab bar hydrated by only 50–90 ms (within run-to-run noise
  for time to interactive), downloaded the same JS, and cost the hidden
  tabs' server-rendered DOM (no find-in-page or print before hydration).
  Revisit only if per-tab code splitting (loading a tab's JS on first
  open) is ever wanted, since `<Activity>` is how that would keep state.
- **Server-side errors go through `reportError` (MAINT-11).** Caught
  failures in cron routes, `/api/health`, the digest unsubscribe route,
  `weekly-digest.ts`, `push.ts` and the Redis fallback in `rate-limit.ts`
  call `reportError(message, error, { householdId? })`
  (`src/lib/report-error.ts`): one redacted `logger.error` line plus
  `Sentry.captureException`, tagged with `householdId` when the failure
  belongs to one household. No server code calls `console.error`/`warn`
  directly (only `logger.ts` does). Rejected cron requests and the
  missing-`AUTH_SECRET` skip use `logger.error` alone, since they aren't
  exceptions.
- **next-themes** drives the light/dark theme toggle; **a hand-rolled
  cookie + dictionary system** (not a routing library like `next-intl`)
  drives English/Swedish translation. See "Theming" and
  "Internationalization" below.

## Internationalization

English and Swedish are both fully supported; there's no locale-prefixed
routing (no `app/[lang]/...`) — every route stays where it is, and the
active locale is a `locale` cookie (`src/lib/i18n/locales.ts`), read
server-side, the same pattern already used for `active_household` and
`sidebar_expanded`. This was a deliberate simplification over the
`app/[lang]` structure Next's own i18n guide leads with: this app has no
SEO/static-export need for locale-prefixed URLs, and restructuring every
existing route under `[lang]` would have been a much larger, riskier change
for the same user-facing result. **Don't "fix" this into `[lang]` routing or
`next/root-params`** without a real reason (e.g. a future requirement for
locale-specific URLs) — it's a considered tradeoff, not an oversight.

- **Dictionaries**: `src/lib/i18n/dictionaries/en.ts` is the source of
  truth; `type Dictionary = typeof en`. `sv.ts` is typed
  `satisfies Dictionary`, so TypeScript fails the build if a key is missing
  or a nested shape drifts between locales. Values are plain strings (or
  `{ one, other }` plural pairs) — never functions — so the whole dictionary
  is serializable and safe to pass as a prop across the Server/Client
  Component boundary.
- **Reading the dictionary**: `getDictionary()` / `getLocale()`
  (`src/lib/i18n/get-dictionary.ts`, `"server-only"`, wrapped in React's
  `cache()`) read the `locale` cookie. Every Server Component that needs
  translated text calls `getDictionary()` itself — there's no `[lang]` param
  to thread through layouts, so `cache()` is what dedupes the repeated
  `cookies()` read within one request instead. Locale precedence: signed-in
  account locale, then the `locale` cookie, then the browser's
  `Accept-Language` (`negotiateLocale()` in `locales.ts`, primary-subtag
  match, q-values honoured), then `en`.
- **Signup stores the language it was shown in (UX-56)**: `signupAction`
  and `joinViaInviteSignupAction` create the user with `locale` set to
  `getLocale()` (the pre-auth cookie or browser language). Without it the DB
  default `en` applied, and since the account locale outranks the cookie, a
  Swedish signup met an English dashboard on first login (and English
  reset/digest emails). `e2e/signup-locale.spec.ts` covers it.
- **Signup explains household name and points invitees away (UX-60)**:
  `/signup` opens with "Joining someone's household? Open the invite link
  they sent you." (someone whose partner already uses Squirrel would
  otherwise create a second, empty household), and "Household name" has
  helper text (`aria-describedby`) saying everyone you invite sees this
  name, since the placeholder vanishes on focus.
  `e2e/signup-household-hint.spec.ts` covers it.
- **A warm join page (UX-62)**: `/join/[token]` opens like `/signup`: the
  brand badge, an h1 "{inviter} invited you to {household} on Squirrel", a
  one-line pitch, then the same icon-in-field styling as signup. The
  inviter comes from `Invitation.invitedById` (set by `createInviteAction`,
  `ON DELETE SET NULL`); a link made before the column existed, or whose
  inviter deleted their account, reads "You're invited to {household} on
  Squirrel". The page is public, so `getInvitationForDisplay` selects the
  inviter's display name only (never id or email), and only for a valid
  token. A dead link offers "Go to Squirrel" and "Log in" (a signed-in
  visitor gets "Go to dashboard"), since the invitee may never have had an
  account. `e2e/ux-62.spec.ts` covers it.
- **Server-action errors and shared labels (UX-16)**: what an action
  returns as `{ error }` is in the request's language. `dict.errors` holds
  the shared messages; `fail("itemNotFound")`, `zodFail(parsed.error)` and
  `toFriendlyError(error)` (all in `src/lib/actions/errors.ts`, all async)
  resolve them with `getDictionary()`. A Zod schema is a module-level
  constant and can't know the language, so its messages are `errors` keys
  wrapped in `v("nameRequired")` (a typo is a compile error), and
  `zodFail` translates the first issue; Zod's own English text is never
  shown, it falls back to `errors.invalidInput`. `errorText` falls back to
  English when the dictionary can't be read, so a failure path never throws
  a second error. `dict.common` (`loading`, `close`, from
  `src/lib/i18n/common.ts`) labels the loading skeletons and the dialog
  Close buttons; `components/ui/dialog.tsx` has no `dict` prop, so it reads
  `commonCopy[getDocumentLocale()]` (the page's `<html lang>`, which also
  covers an account locale that has no cookie on this device yet). `global-error.tsx` follows the cookie
  locale and the OS colour scheme, using the globals.css tokens instead of
  hex. **Every Server Action now returns its errors translated** (MAINT-7
  finished the conversion). Guarded by
  `src/lib/actions/error-strings.test.ts`, which fails on a string-literal
  `error:` in any action file (`actions.ts`, `*-actions.ts`,
  `action-helpers.ts` and everything in `src/lib/actions/`), and by
  `e2e/localised-errors.spec.ts`.
  MAINT-7 (one feature per PR) converted the household
  actions (`lib/actions/household.ts`): invites, joining by invite, members,
  ownership transfer, leaving or deleting a household, and the owner-only
  settings, including the "can't delete your only household" reason the
  delete dialog shows. `passwordTooLong` spells out the 72-character limit
  because a Zod message can't carry variables. The invite email's delivery
  failure (`sendInviteEmailAction`) is `emailNotConfigured` or `emailSendFailed`
  rather than the English text `lib/email.ts` returns for its logs. The receipt
  and shelf photo scans (`receipt-scan.ts`, `inventory-scan.ts`) return
  snake_case codes their dialogs already map to `dict` text, and
  `parse-import-csv.ts` returns codes the same way, so those are guarded as
  `RETURNS_KEYS` in the test instead of converted.
  The household notes board (`notes-actions.ts`), the push actions (quiet
  hours validation, unknown subscription), the weekly-digest toggle and the
  barcode scan, link and create-item actions (`lib/actions/barcode.ts`) are
  converted too. `householdNoteTooLong` spells out the 1000-character limit
  for the same reason, with a test that it matches `NOTE_BODY_MAX_LENGTH`.
  The shared share-split parser (`lib/share-split-form.ts`) now translates its own
  three messages (invalid split, negative amount, member no longer in the household),
  so the planned-bill actions return its `{ error }` as is instead of mapping English
  text back to keys.
  It has also converted the auth actions (`lib/actions/auth.ts`: signup,
  login, password reset, email verification and its resend, including the
  "if an account exists" confirmations, which stay identical whether or not
  the account exists) and the profile actions
  (`dashboard/profile/actions.ts`: name, email, password, delete account).
  The personal budget's actions (`dashboard/personal-budget/actions.ts`:
  categories, transactions, recurring items and the month start day) and,
  last, the household budget's (`budget/category-actions.ts`,
  `transaction-actions.ts`, `recurring-actions.ts`, `settlement-actions.ts`,
  split from one `actions.ts` by MAINT-110, plus the duplicate-period check
  in their shared `action-helpers.ts`) are converted as well. The owner
  decided the household budget shouldn't wait for BUDGET-6 (PRODUCT.md,
  2026-11-25). The two budgets now share the same keys, so a household
  category's "Name must be 60 characters or fewer" and "Recurring item not
  found" read the same as the personal budget's. The monthly-limit and
  savings-goal fields both budgets share (`monthlyLimitField` in
  `budget-category-limit.ts`, `goalAmountField` and `goalDateField` in
  `savings-goal-calc.ts`) carry `errors` keys as their messages, written
  out with `satisfies ErrorKey` instead of `v()` so those pure modules
  don't import `errors.ts`.
- **Database failures in actions (MAINT-6)**: a Server Action that writes
  wraps the risky `prisma.*` call in `try`/`catch` and returns
  `toFriendlyError(error)` (a translated `{ error }`, logged and sent to
  Sentry), so a dropped connection toasts or shows inline instead of
  reaching the error boundary. Only the database call sits inside the
  `try`; `redirect()`, `signOut()` and `revalidatePath()` stay outside so
  their control-flow throws propagate. Covered: the planner and recipe
  writes, `updatePasswordAction`, the receipt-apply, unlink and
  add-missing-ingredients actions, `setPushQuietHoursAction`, and the
  notification dismiss actions (now `Promise<ActionState>`; the bell and
  the history page toast the error). `subscribeToPushAction`,
  `unsubscribeFromPushAction` and `clearPushQuietHoursAction` still throw on
  purpose: their callers already `try`/`catch` and show their own error.
- **Public language toggle**: `LegalFooter` (rendered by every logged-out
  page) carries a `PublicLanguageToggle` button that names the language in
  use ("Language: English", UX-51) and switches to the other, calling
  `setLocaleAction` like the dashboard toggle (via `useLocaleToggle`, whose
  async transition keeps the button disabled, dimmed and `aria-busy` until
  the refreshed page arrives).
  The `locale` cookie is already in `cookie-inventory.ts` as a preference.
  Covered by `e2e/public.spec.ts`.
- **Passing translations to Client Components**: the convention is to pass
  a named sub-object (e.g. `dict.household.invite`) as a `dict` prop, or a
  `Pick<Dictionary, …>` slice when a component reads several namespaces —
  not the **whole `Dictionary`** and not hand-picked individual strings. A
  client prop is serialized into the document and every
  layout-re-rendering action response, and the full dictionary is ~87 KB.
  The dashboard layout follows this (PERF-5): `Sidebar` and `BottomNav`
  take `ShellDictionary` (`nav`, `notifications`, `language`, `theme`,
  defined in `nav-items.ts`) and `HouseholdSwitcher` takes
  `dict.household.switcher`. `src/lib/i18n/format.ts` exports `format(template, vars)`
  (`"{key}"` interpolation) and `plural(count, { one, other })`, both plain
  functions usable from Server or Client Components, for the handful of
  strings that need a count or a name substituted in.
- **Dates and numbers follow the locale too (UX-15)**: anything formatted
  for display takes the viewer's `locale` (from `getLocale()`, passed down
  as a prop) and goes through `Intl.DateTimeFormat`/`Intl.NumberFormat` or
  `createMoneyFormat` — never `toLocaleDateString()` with no locale (the
  runtime's default, which is English on the server) and never
  `toFixed(2)` for on-screen text. So the budget month reads
  "oktober 2026", the meal planner's week "28 sep.–4 okt. 2026"
  (`formatRange`, in UTC since week keys are UTC dates, so server and
  browser agree), split warnings and "Your share" use the household's
  money format, and the cost analyzer's price change is a locale percent
  ("+12,5 %"). A list the user didn't name is called
  `datedName(prefix, locale)` (`src/lib/i18n/format.ts`), e.g.
  "Inköpslista — 5 okt. 2026"; the shopping-list and receipt dialogs'
  name placeholders use the same helper so they match what gets saved.
- **Money and quantity fields take a decimal comma (UX-30)**: a
  Swedish-region iPhone's decimal keypad offers only ",", and WebKit
  submitted `""` for "12,5" in a `type="number"` field, losing the
  amount. So every money and quantity field (budget amounts, split
  shares and payments, limits and goals, settlements, shopping
  quantities and prices, receipt lines, inventory quantities and
  thresholds, recipe ingredient, component and nutrition amounts, a
  task's "Amount each time", cooked quantities) is a `DecimalInput`
  (`src/components/shared/decimal-input.tsx`): `type="text"
  inputMode="decimal"` with `DECIMAL_PATTERN`, still the decimal keypad
  and still 16 px. One parser reads them, `src/lib/decimal-input.ts`:
  - `normalizeDecimal` runs on the server before Zod (on the FormData
    value, or in the limit/goal preprocess), and `parseDecimal` in the
    client's previews (split remainders, the "Added 12,50 kr" toast,
    live totals) and in the JSON the bulk and scan dialogs send, so a
    preview never disagrees with what saves.
  - Whitespace is dropped, including sv-SE's no-break thousands spaces
    ("1 234,5" is 1234.5). One "," with no "." is the decimal separator.
    Both separators together, or two commas ("1,234.5", "1.234,5",
    "1,2,3"), are not a number rather than a guessed thousands
    separator, so "1,234" is 1.234. Anything else that isn't a plain
    decimal ("abc", "0x10", "1e3") is not a number either; "" stays ""
    so each schema's own empty rule still applies.
  - Money is stricter (`normalizeMoney` / `parseMoney`): a value with
    more than two decimals is not a number, so "1,200" (twelve hundred to
    an English-locale user) is turned down with "Write the amount with at
    most two decimals and no thousands separator" (`amountFormat`) rather
    than saved as 1.2. Every amount, split share and payment, settlement,
    limit, goal and shopping price uses it, on the server and in the
    client previews; quantities keep the plain reader (1,250 kg).
  - The receipt dialogs (register receipt, receipt scan) name a line
    whose typed price or quantity doesn't read instead of leaving it out
    of the total; only a line with no price is skipped.
  - The stock check reads its count with `parseDecimal` too.
  - *Shopping writes them the same way (UX-236)*: a Swedish viewer reads
    "1,5" in every shopping amount and pre-filled field, not only on the
    list row (UX-200): the Next up dock (and its button's spoken name), the
    printed list, the share page, the put-away sheet, the Edit item dialog,
    the inline price editor, the "Some bought items have no price" amount,
    the add line's suggestions and "Topped up" toast, the "The list said
    1,5 l" toast, and the review steps of a pasted list and of both receipt
    dialogs. `formatShoppingItemLabel` requires a locale so that a new
    caller can't leave it out. Quantities go through
    `formatDecimal(value, locale, 10)`, since its default of three
    significant digits would open 1249.5 as "1250" and save that. Prices,
    and the add line's amounts, go through `formatTwoDecimals`, which rounds
    to two decimals first, because the money fields refuse a third; a
    trailing zero isn't written, so 24.50 opens as "24,5". A field saved as
    it opened leaves the stored number alone. Covered by `e2e/ux-236.spec.ts`
    and, for the receipts, `e2e/receipt-scan-dropped.spec.ts`.
  - *So does Meal planning (UX-239)*: Mark as cooked and Record prep (the
    amount field, "in stock", "Recipe needs …", "Remember: 1 dl = 0,5 st"
    and the "Not counted" rows), Add missing ingredients (the field, and
    the "On the list" line, which rounds to two decimals), the recipe form
    (ingredient and sub-recipe amounts when editing, after an import and
    after a paste, and protein, carbs and fat per serving), the recipe's
    nutrition line, and the ingredient review's suggested conversion and
    "In this recipe only" amount. The helpers that write them
    (`toReviewItems`, `rowsFromPastedText`, `rowUnitChoice`) require a
    locale. The hidden `rememberFactor` input keeps the plain number.
    Covered by `e2e/ux-239.spec.ts`.
  - A text field has no `min`/`max`/`step`, so every range rule is the
    action's Zod schema (all of them already checked it).
  - Whole-number fields (portions, servings, leftover portions,
    calories, day of month, "use within N days") stay `type="number"
    inputMode="numeric"`: the digit pad has no separator to get wrong.
- **Units are shown in the viewer's language (UX-44)**: stored units are
  free text ("pcs", "tbsp"), but every place that displays one goes
  through `unitLabel(unit, labels)` (`src/lib/units.ts`), which looks the
  unit's `canonicalUnit()` up in the dictionary's `units` map, so a
  Swedish user sees "6 st" for "pcs" and "msk" for "tbsp" (or
  "tablespoon"), and an unknown unit ("glug") shows as stored. Server
  Components call it with `dict.units`; Client Components use
  `useUnitLabel()` from `UnitsProvider` (`src/components/units-provider.tsx`),
  which the dashboard layout and the public share page fill from
  `dict.units`, instead of threading the map through ~26 components'
  props. Display only: stored values, unit inputs and comboboxes (which
  list and accept the stored spelling), and every comparison and
  conversion (`canonicalUnit`, `classifyUnits`) are unchanged. A
  synonym is shown as its canonical unit's label in English too ("pieces"
  reads "pcs"). A new known unit needs an entry in both dictionaries.
- **Switching locale**: `setLocaleAction` (`src/lib/actions/locale.ts`) sets
  the cookie and calls `revalidatePath("/", "layout")`; the client-side
  `useLocaleToggle` hook (`src/components/language/use-locale-toggle.ts`)
  calls it then `router.refresh()` so the current tab updates immediately
  without a full navigation. A change that never arrives toasts
  `errors.requestFailed` and the page stays in its language (UX-225). The toggle lives in the sidebar (desktop) and
  the bottom nav's "More" menu (mobile) — see "Navigation & responsive
  layout".
- **Tradeoff**: because the landing/login/signup pages now read the
  `locale` cookie (via `getDictionary()`), they're server-rendered on
  every request instead of statically prerendered (visible in `next build`
  output — those routes moved from `○ Static` to `ƒ Dynamic`). Acceptable
  for this app's traffic; worth knowing if performance ever becomes a
  concern.
- New user-facing text must be added to **both** `en.ts` and `sv.ts` — the
  `satisfies Dictionary` check catches a missing key but not a missing
  translation someone forgot to update.

## Multi-tenancy model

- `Household` is the tenant. `User` accounts join one or more households via
  `HouseholdMember` (role: `OWNER` | `CONTRIBUTOR`).
- Every domain table is scoped by `householdId`. Every query/mutation is
  scoped server-side via `requireHousehold()` (`src/lib/session.ts`), which
  resolves the caller's household from their session — never trust a
  client-supplied household id.
- Sharing: an `Invitation` (random token, 7-day expiry) generates a
  `/join/[token]` link. Visiting it while logged in joins that household to
  your account; while logged out, it shows a signup form that creates the
  account and joins in one step, then shows the verification-sent panel
  naming the household (no active-household cookie is written there: it
  would re-render the route and show "Invalid invite" for the used link).
  Anyone joining via invite becomes a
  `CONTRIBUTOR` — invites can't grant ownership. The dialog shows the link
  on-screen for the inviter to copy and send manually; see "Invite email
  delivery" below for the additional option to have it emailed directly.
- **Roles**: `OWNER` is whoever created the household (`signupAction` /
  `createHouseholdAction`); everyone who joins later is a `CONTRIBUTOR`. Both
  roles can fully operate within the household — inventory, shopping lists,
  inviting new contributors, etc. These actions are owner-only, enforced
  server-side in `src/lib/actions/household.ts` (checked against the
  session's `role`, not trusted from the client):
  - `removeMemberAction` — removes a `CONTRIBUTOR` from the household. Fails
    (returns `{ error }`) if the caller isn't the owner, the target is the
    owner, or the caller targets themselves. SEC-4: in the same
    `$transaction` as the delete (shared with `leaveHouseholdAction` via
    `revokeDepartingMemberAccess`) it deletes the member's unused
    invitations (`Invitation.invitedById`, set since UX-62, so no new
    column was needed; links made before that column have no inviter and
    stay until they expire), revokes **every** active shopping-list share
    link in the household (we can't tell which the leaver saw), and
    regenerates the calendar feed token if the feed is on. Rotation is
    automatic rather than a prompt because a skippable prompt leaves the
    hole open; the cost is that members re-share lists and the owner
    re-copies the feed URL. The remove dialog says so up front.
  - `revokeInviteAction(invitationId)` — closes an unused invite. Owner:
    any in the household; contributor: only their own. The Household page
    lists unexpired, unused invites ("Pending invites", `PendingInvites`)
    to every member with the inviter and expiry, never the token. Its
    "Close invite" goes through a `ConfirmDialog` announced as an
    `alertdialog` (UX-206, as shopping's "Revoke link" in UX-201): the
    link stops working for whoever holds it and only a new, re-sent
    invite replaces it. The dialog names the inviter and expiry so it's
    clear which invite is closing, shows "Closing…" on its confirm
    button while the action runs, and on a failure toasts and stays open
    to retry.
  - `deleteHouseholdAction` — deletes the household and everything in it
    (cascades through every domain table via `onDelete: Cascade`). What it
    deletes is always the session's household. The dialog also sends the id
    of the household it asked about, only as a check (UX-220): if the user
    is no longer in that household it is already gone, so the action goes to
    the dashboard and deletes nothing, and if another household is active
    now (switched in another tab) it refuses. Without that, a retry after a
    delete whose answer was lost would delete the next household. Fails if
    the caller isn't the owner, or if it's the only household they belong to
    (a user can't give up their last household on their own — though an
    owner removing them can still leave them with none; see "Users with no
    household" below). On success it falls back the caller's
    `active_household` cookie to another of their households.
    The Household page's danger zone (UX-77) doesn't offer the button to
    someone with only one household: it explains the rule inline. As the
    sole member it links to "Delete account" on the profile page
    (`/dashboard/profile?open=danger#profile-danger`, which opens that
    page's collapsed Danger zone), because `deleteAccountAction` removes a
    household only for its sole member. With other members it says the
    household can't be deleted while they're in it and links to the member
    list (`#household-members`) instead, since deleting the account is
    blocked for an owner until ownership is transferred. The server-side
    guard stays.
  - Managing the calendar feed (`enableCalendarFeedAction`,
    `regenerateCalendarFeedAction`, `disableCalendarFeedAction`, GAP-3):
    it publishes the household's meal plan and bill names at a link that
    needs no login. Contributors can still see and copy the link once it's
    on. See "Calendar feed" below.
  - `renameHouseholdAction` (UX-75) — renames the household. Same trimming
    and 1-60 character rules as creation; returns `{ error }` for a
    non-owner or an invalid name. The Household page shows the "Household
    name" card (`RenameHousehold`) to the owner only, with a Save button
    that is disabled until the name changes. The dashboard layout is
    revalidated, so the header and switcher show the new name; invite emails
    and the join page read it from the database on each request.
  - Everything else on the Household page is open to both roles, including
    the "Shopping" auto-add setting (`setAutoAddLowStockToListAction`,
    AUTO-8) — day-to-day shopping behaviour, not administration — and the
    shared notes board (GAP-16, see "Household notes board" below), where
    any member can add, edit or delete any note.
  - `src/app/dashboard/household/page.tsx` renders remove-member controls
    (`MemberList`) and the delete-household danger zone
    (`DeleteHouseholdDialog`, which requires typing the household's name to
    confirm) only when `role === "OWNER"`; contributors see the plain member
    list with no admin controls.
  - See "Ownership transfer and leaving a household" below for what a
    `CONTRIBUTOR` or the current `OWNER` can do instead of (or before)
    deleting the household.

### Ownership transfer and leaving a household

Every household must always have exactly one `OWNER`, so leaving and
ownership hand-off are two separate actions in
`src/lib/actions/household.ts`, both `MemberList`-driven from
`src/app/dashboard/household/page.tsx`:

- `leaveHouseholdAction` — a `CONTRIBUTOR` removes their own membership.
  Mirrors `removeMemberAction`'s shape but is self-targeted (derives the
  membership to delete from the session, not a client-supplied id), and
  enforces the same "can't leave your only household" rule
  `deleteHouseholdAction` enforces for owners. Falls back the caller's
  `active_household` cookie the same way `deleteHouseholdAction` does. Fails
  if the caller is the `OWNER` — an owner must `transferOwnershipAction` or
  `deleteHouseholdAction` instead, never leave outright.
- `transferOwnershipAction(newOwnerMemberId)` — owner-only. Swaps `OWNER`/
  `CONTRIBUTOR` between the caller and the target member in one
  `$transaction`, the same pattern `removeMemberAction`/
  `deleteHouseholdAction` use for re-deriving both memberships from the
  session-scoped household rather than trusting anything but the target's
  id from the client.
- UI (`MemberList`, `src/components/household/member-list.tsx`): every
  member sees a leave control on their own row, except the owner — the
  owner's row never shows "leave" since they must transfer or delete
  instead. The owner additionally sees one "Member actions" menu (a ⋯
  button) on every other (non-owner) row, holding "Make owner" and "Remove
  from household" (UX-145): two adjacent icons squeezed the name at 320 px
  and put Remove beside the action that hands the household over (M2).
  Transfer, Remove and leave all confirm in a dialog
  (`src/components/ui/dialog.tsx`) before running — transfer names the
  target member, leave states what access is lost — mirroring
  `DeleteHouseholdDialog`'s confirm-before-destructive-action pattern
  without requiring the household name to be typed (lower stakes than
  deleting the household outright, but still not a bare click).

### Users with no household

`leaveHouseholdAction` and `deleteHouseholdAction` both refuse to take away
a user's last household, but `removeMemberAction` doesn't check whether the
removed contributor has any other household (the owner can't see that, and
it shouldn't stop them removing someone). So a signed-in user with zero
`HouseholdMember` rows is a normal state, not a corrupt one.

- `requireHousehold()` redirects such a user to `/no-household`
  (`NO_HOUSEHOLD_PATH` in `src/lib/session.ts`). It used to redirect to
  `/login`, but `src/proxy.ts` sends any page load that has a session away from
  `/login` to `/dashboard`, so that looped forever. Signing the user out
  instead was rejected: their account (and user-scoped data like the personal
  budget) is still valid, and they would just log back in to the same dead
  end.
- `src/app/no-household/page.tsx` sits outside `/dashboard` so the dashboard
  layout's `requireHousehold()` never runs for it. Its guard,
  `requireUserWithoutHousehold()`, sends signed-out visitors to `/login` and
  anyone who does have a household to `/dashboard`. The page offers the same
  two ways into a household as everyone else has: create one (the user
  becomes its `OWNER`), or open an invite link from a member while signed in
  (`/join/[token]`). It also has a log-out button in case this is the wrong
  account.
- `createHouseholdAction` and `acceptInviteAction` only need the caller's
  user id, so they use `requireUserId()` rather than `requireHousehold()`.
  With `requireHousehold()` they would redirect a zero-household user away
  before doing anything, leaving no way out of the page.

### Invite email delivery

`createInviteAction` creates the `Invitation` and returns
its `/join/[token]` URL for the on-screen copy link — email is
additive, not a replacement, and the link keeps working even if email
sending fails or isn't configured. `sendInviteEmailAction(token, email)` is
a separate action that re-validates the token belongs to the caller's
household and isn't expired/accepted, then sends the same link via
`sendHouseholdInviteEmail` (`src/lib/email.ts`), using **Resend** — chosen
as the least-friction provider for a Next.js app (no SMTP server to run,
works with just an API key) since nothing in the codebase had an existing
email provider or preference. Configuration is `RESEND_API_KEY` (required
to actually send — without it, `sendInviteEmailAction` returns a
graceful `{ error }` and the UI falls back to "use the link") and optional
`EMAIL_FROM` (defaults to Resend's shared `onboarding@resend.dev` sender,
which needs no domain verification; set `EMAIL_FROM` to a verified sending
address in production) — see `.env.example`. The join URL embedded in the
email is built server-side from request headers (`x-forwarded-host`/
`host`, `x-forwarded-proto`), not a client-supplied origin, since a Server
Action is a POST endpoint reachable by anyone, not just through the UI that
renders it. `InviteButton` (`src/components/household/invite-button.tsx`)
adds an email input + send button below the existing link/copy UI, sending
the invitation the link on screen points at.

**One link per person (UX-241).** A link lets one person in, so the dialog
says so and never offers one that is spoken for:
- "New link", beside Copy and Share, makes an invite for the next person and
  swaps both the link and the token the email form uses. It is disabled while
  it runs and toasts when the new link is there; if it fails, an error shows
  under the link and the old one stays. Links already shared keep working.
- After a successful email the link leaves the dialog, and the next address
  gets an invite of its own when it is sent, without pressing "New link".
  If the answer to a send is lost, the email may have gone out, so only a
  retry to the same address reuses that link.
- Reopening the dialog sends the last token back as
  `createInviteAction(reuseToken)`, which returns the same link while the
  invite is unused, unexpired and in the session's household, and makes a new
  one otherwise. So reopening doesn't add a row to "Pending invites", and a
  used or closed link is never shown (an emailed one isn't sent back at all).
- A mistyped address and any refusal from `sendInviteEmailAction` are worded
  under the email field (`FieldError`, `noValidate`, `aria-invalid`), which
  keeps what was typed.
- The dialog is ready for the next step as soon as an action has answered
  (MAINT-147). Making a link also refreshes the page behind the dialog, so
  the pending flags are plain state: `useTransition` would stay pending until
  that refresh had streamed in, and Enter does nothing in a form whose Send
  button is still disabled.

`e2e/invite-links.spec.ts` covers the dialog, with the email send answered in
the browser so nothing is ever sent.

If creating the link fails (a returned error or a dropped request), the dialog shows the error with a "Try again" button; every attempt clears the previous error first, so a retry that works never shows the old failure above the link (UX-146). A dropped request on the email send, and on the member actions (remove, transfer ownership, leave in `member-list.tsx`), is caught and shown as an error toast (`invite.sendFailed`, `memberActions.removeFailed`, `transfer.failed`, `leave.failed`) instead of reaching the error boundary; the typed email stays in the field and the transfer dialog closes (UX-182). `sendInviteEmailAction`
is rate-limited (`checkRateLimit`, 10/hour) keyed on the *sending* household
member (`invite-email:<userId>`), returning `{ error }` past the limit —
without it, any authenticated household member could trigger unlimited
outbound email to arbitrary addresses via this app's sending domain.
- **Switching households**: a user can belong to multiple households (e.g.
  their own home + a shared vacation home). The active one is tracked by the
  `active_household` cookie (`src/lib/session.ts`), read (never written) by
  `requireHousehold()`, which falls back to the first membership if the
  cookie is missing/invalid. Only `src/lib/actions/household.ts`'s
  `switchHouseholdAction`/`createHouseholdAction` write that cookie — both
  run in a Server Action, since cookies can't be set during a Server
  Component render. The header's `HouseholdSwitcher` component is the UI for
  this.
- **"Shared with" indicator**: when a household has more than one member, the
  household page (`src/app/dashboard/household/page.tsx`) surfaces that
  fact — "Shared with N other person/people" — from its already-fetched
  member list. Hidden entirely when the household has only the current
  user. (Home dropped its copy of the strip in the Home redesign: the
  household switcher and More › Household already cover it.)
- **Dropped requests** (UX-220, M8/M5): a save that never arrives (offline,
  a flaky mobile connection) leaves the Household page, the switcher and
  the task sheet on screen instead of reaching the dashboard error
  boundary, and says `errors.requestFailed`:
  - The forms show it as an error line and keep what was typed: the
    household name (`RenameHousehold`), the default split's save, "Create
    household" in the switcher and the More menu, and the add/edit task
    sheet, which also scrolls to the line. The last three wrap their
    action in `guardFormAction` (UX-210). The create dialog and the task
    sheet open clean again after a cancelled attempt, the sheet also from
    the command palette's "Add task".
  - The settings that save on a tap or a change (auto-add, acorn stash,
    household diet, weekday themes, inventory sync, shopping category,
    currency, budget month and turning on the calendar feed), and the
    default split's "Split evenly instead" and its Undo, go through
    `settleOptimisticAction`: an error toast, and the control goes back to
    the saved value. Personal Budget's budget month card is the same
    component.
  - The household switch, and the delete dialog's check and its delete,
    toast and leave the page as it was; a dropped delete leaves the dialog
    open with the name typed. The delete may have gone through with only its
    answer lost, so a retry never deletes a second household (see
    `deleteHouseholdAction`). When they work they redirect, so their catch
    calls `unstable_rethrow` first.
  - `e2e/ux-220.spec.ts` aborts the Server Action requests for each, and
    for the delete also only the answer.
- **Home greeting (UX-72)**: Home's heading greets by first name
  ("Good afternoon, Åsa", never the full display name) and by the hour in the
  user's own time zone. The server runs in UTC and doesn't know the zone, so
  `components/dashboard/greeting.tsx` reads the hour in the browser
  (`useSyncExternalStore`); the server render shows the neutral
  `dashboard.greeting.hello` ("Hello, Åsa") until hydration. Bucketing and
  first-name extraction are `src/lib/greeting.ts`. Nothing is stored, so no
  cookie-inventory entry. Covered by `e2e/overview-greeting.spec.ts`.
- **Shopping & pantry card (UX-71, UX-HOME-2)**: one card on Home
  (`src/components/dashboard/shopping-pantry-card.tsx`) replaces the three
  stat cards and the "Total items tracked" count. Its first row, the
  biggest target on the page, is the active list with how many rows are
  left to buy: it opens the list itself when there's exactly one active
  list, the lists page when there are several, and reads "Start a list"
  when there are none. Below it, out-of-stock and low-stock items are one
  warning worded as the problem ("1 out, 4 running low", never a bare 0;
  "low" is the inventory filter's meaning, so the link goes to
  `?status=low`, or `?status=out` when only out-of-stock items remain),
  on a destructive tint once anything is out and a warning tint otherwise,
  with "N are already on the list" for items with an unpurchased row on an
  active list. "Add N" calls the shopping list's own
  `generateFromLowStockAction` on the list Home adds to (`pickTargetList`:
  the default "Next shop" when active, else the newest active list), and N
  is counted by the same helper the action uses
  (`src/lib/shopping/low-stock-to-add.ts`): items out or low once stock
  bought but not put away is counted, minus those already pending on that
  list. The button is hidden at 0, and toasts what landed. A pantry with nothing low reads "All stocked up"; an empty
  pantry shows neither. "Use soon" names up to five in-stock items past or
  within `EXPIRY_WARNING_DAYS` of their date, soonest first, as chips
  ("Milk · tomorrow"; a typed expiry is stored as UTC midnight, so the
  chip names its UTC date, compared with today in the user's time zone;
  "expired" in destructive) linking to the item page, then "N more" to
  `/dashboard/inventory?status=expiring`. The counting is the pure
  `src/lib/home-summary.ts` (`summarizePantry`, `pickTargetList`,
  `pickUseSoon`). Covered by `src/lib/home-summary.test.ts` and
  `e2e/home.spec.ts`.

## Data model

See `prisma/schema.prisma` for the authoritative version. Summary:

**Hot-path indexes (PERF-3)**: `HouseholdMember(userId)` serves
`requireHousehold`'s lookup by user alone (the `[householdId, userId]`
unique has `userId` second); `Transaction(recurringTemplateId)` serves the
template lookups and the `SetNull` on template delete;
`PersonalTransaction(userId, date)` (replacing `userId`) serves the
month-scoped personal-budget reads; `PriceHistory(inventoryItemId, date)`
(replacing `inventoryItemId`) serves per-item price lookups in date order.
Where a composite replaces a single-column index, its leading column covers
every lookup the old one did.

**Inventory & shopping** (built)
- `InventoryItem` — name, category, quantity, unit, `lowStockThreshold`,
  location, `lastKnownPrice`. Low stock = `0 < quantity < lowStockThreshold`
  (strict, so restocking to exactly the threshold reads "in stock"); out =
  `quantity <= 0`. The forms call the field "Running low below" (UX-120).
  The add form pre-fills 1 for a piece count (UX-156: never above the
  default quantity of 1, so a first item reads "In stock", not "Low stock")
  and nothing for a weight or volume, which follows the unit as it's picked; empty saves as 0, "warn only when out".
  **Ever stocked and created from a list (UX-125, UX-89)**: two booleans
  on `InventoryItem`, `everStocked` and `createdFromList` (both default
  false; one migration, which backfills `everStocked` to true where the item
  has stock, a `lastKnownPrice`, `PriceHistory` or a bought list row —
  already-empty items without any of those stay false until restocked).
  `everStocked` is set, never cleared, wherever quantity goes above 0: the
  item form (create and edit), quick add, bulk create and bulk quantity
  edit, the +/- stepper, the shelf-scan "take stock", barcode scans, stock
  arrival (`applyStockArrival`, so the bought tick and put-away), receipt
  registration, cooking leftovers, and a merge (the keeper takes it from any
  merged item). Opt-in sample data sets it on every row. An item at
  quantity 0 that was never stocked (`isNeverStockedAtZero`,
  `src/lib/stock-status.ts`) is not "out": Home's "N out of stock" count,
  the inventory "out" filter and the header's out count, and the "well
  stocked" note skip it (the row's badge still says what the quantity says,
  and an `OUT_OF_STOCK` notification only fires on a drop from stock, so it
  never fires for one). The catalog's "Never stocked" chip is
  `isNeverStocked`, which now also needs `!everStocked`, so an item saved
  with stock and then used up is no longer labelled never stocked.
  `createdFromList` is set by the list-side create paths (`addAdHocItemAction`
  and quick add, `createInventoryItemFromShoppingListItemAction`, smart add's
  two creates, and the receipt-register create).
  `deleteShoppingListItemAction` deletes the row's linked item too when it is
  `createdFromList`, not `everStocked`, at quantity 0 and nothing else
  references it (no recipe ingredient, other list row, template row, price,
  alias or unit conversion); anything else stays. List rows stay linked while
  the item exists.
  The inventory page (`InventoryClient`) filters client-side (in-memory —
  fine at household scale) by name substring, category, location, and
  status (in/low/out of stock, expiring soon, expired); filter dropdown
  options come from the
  distinct categories/locations already present in that household's items.
  **Labelled filters (UX-155)**: each desktop filter trigger carries an
  `aria-label` (Category, Location, Status, Last updated, Group by) matching
  its mobile Filters-dialog twin, and the table's actions column header has
  `sr-only` text, so a screen reader hears what a control is, not just its
  current value.
  **Whole filter values (UX-199)**: the desktop "Last updated" and "Group
  by" triggers read "label: value", so they size to their content
  (`w-auto min-w-44`, capped at the row's width) instead of a fixed width
  that cut the value off ("Gruppera efter: Ing…"); the row wraps. Every
  option shows in full on desktop, tablet and landscape, in both languages
  (`e2e/ux-199.spec.ts`).
  **What needs attention (UX-121)**: above the search row a "Needs
  attention" group shows tappable counts ("4 out", "1 low", "4 expiring",
  "2 expired"), each hidden at zero. Tapping one sets the Status filter to
  it (`aria-pressed`; tapping the active one clears it). Counts cover every
  item, not the filtered list (`countProblemStatuses`). Expiring is the
  3-day warning window of `getExpiryStatus`, expired is past the date, and
  the two stock and expiry kinds are independent, so a low item that is also
  expiring counts under both. Status also accepts `?status=expiring` and
  `expired`, and the saved view prefs keep them. The "well stocked" note
  needs no expiring or expired items either. **On a phone (UX-166)** the
  group is not above the list: it sits at the top of the Filters dialog,
  each chip reading "Status: 1 out", so search and Filters share the first
  screen. The Filters button there is an icon with a count badge (its name
  stays "Filters").
  Adding an item offers previously-used categories/locations via a native
  `<datalist>` (see Conventions) rather than a fixed enum, so it stays
  freeform but self-suggesting.
  - **Item page (MATCH-6)**: `/dashboard/inventory/items/[id]`
    (design `docs/archive/RECIPE_INGREDIENT_MATCHING.md` §6.1), a Server Component
    that loads the item (with its `ItemUnitConversion`s and `ItemAlias`es),
    its linked `RecipeIngredient`s, its pending rows (not purchased, on an
    `ACTIVE` list), its template rows and the household's other items (for
    "Merge into another item…", MATCH-7) and its last purchases (GAP-47) in
    household-scoped queries
    run together, and `notFound()`s an item of another household. Opened
    from the ⓘ "Details for {name}" link in each inventory row's action
    cluster (desktop table and phone card), from a linked ingredient name
    on a recipe card, and from the item form's "Units, recipes and
    details" link. Sections, stacked on phones:
    - **Back arrow**: goes one step back, to wherever the page was opened
      from, carried as `?from=` (`src/lib/inventory/item-page-origin.ts`,
      a fixed set of values, so never an open redirect): the catalog on
      the filter it was showing ("Manage items", e.g.
      `?filter=unitProblems`, so fixing unit problems is a loop through
      one list), the Recipes tab from a recipe card's ingredient link
      ("Recipes"), else the inventory ("Inventory"). "Merge into another
      item…" keeps the origin on the kept item's page. The catalog's
      chips and the meal-planning tabs also write `?filter=` / `?tab=`
      with `history.replaceState`, so the browser's back button lands on
      the same filter or tab.
    - **Header**: name, category · location, then a **Status** card (UX-172:
      an h2 "Status", so it is the first heading after the title, ahead of
      Units) holding the controls the list
      gives a row (UX-124, `ItemPageControls`, reusing `QuantityStepper`,
      `StockBadge`, `ExpiryBadge` and `ItemActions`): the −/+ stepper (tap
      the number for the exact-amount sheet), the stock badge ("In stock",
      "Low stock", "Out of stock" — an empty item no longer reads "In
      stock: 0 pcs"), the Expiring soon / Expired, Opened and Frozen tags,
      "Best before {date}" (≈ when estimated), and the Edit, Delete, Mark
      opened, Freeze, Add to shopping list and Mark as empty actions (the
      list's own handlers, `useItemHandlers`, so toasts and Undo match;
      no "Details" link, since this is it). Delete returns to where the
      page was opened from. Then "running low below 0.5 pcs" and "Change
      unit…". The stock actions also revalidate this page, so the badges
      follow a change. The "Also on" list links are underlined in the link
      colour.
    - **Units**: a closed native `<details>` disclosure (UX-172, the h2
      "Units" in its 44 px summary), so "1 pcs = 2000 g" and "Try it" don't
      sit above the status. Inside: "Counted in {unit}" and each conversion, written the way
      people know the number (`conversionSentence`, the review's
      `conversionLeadUnit` rule: "1 pcs = 2000 g", "1 dl = 60 g"), with
      edit and delete (confirmed). "Add conversion" opens the same dialog
      blank. The dialog takes the unit and "1 X = [n] Y", pre-filled from
      `unitConversionHint` and marked "≈" while untouched. `saveUnitConversionAction`
      canonicalizes the unit, keeps the factor within
      `MIN/MAX_UNIT_FACTOR`, refuses the item's own unit and a unit the
      generic table already converts (`convertForItem` would never read
      it), and upserts one row per unit (an edit that changes the unit
      replaces its row). `deleteUnitConversionAction` only reaches a
      conversion through an item of the household. "Try it" is a live,
      client-side calculator over `convertForItem`.
    - **Used in N recipes**: each linked row as the recipe writes it, then
      `convertForItem` into the item's unit (three significant digits)
      with ✓, or ⚠ and an "Add {unit}…" button that opens the conversion
      dialog with that unit filled in. The recipe name links to
      `/dashboard/meal-planning?tab=recipes&recipe=<id>`, which opens the
      Recipes tab searched down to that recipe.
    - **Decimals (UX-187)**: every computed or stored decimal on the page
      (the low-stock threshold, converted amounts, conversion sentences,
      the conversion dialog's pre-filled amount, "Try it", and Change
      unit's pre-filled factor and stock/threshold preview) goes through
      `formatDecimal` (`src/lib/i18n/format.ts`, `Intl.NumberFormat`
      without grouping), so Swedish reads "lågt lager under 0,5 st" and
      "= 0,375 st". Converted amounts and hints keep three significant
      digits; the threshold and saved conversions keep up to ten, so they
      read back as typed. Both dialogs read a comma or a point.
    - **Also on**: pending list rows ("E2E Groceries (1 pcs)", linking to
      the list) and templates (linking to the shopping lists page).
    - **Recent prices (GAP-47)**: the item's last 10 `PriceHistory` rows,
      newest first (`getRecentPrices`, `src/lib/inventory/recent-prices.ts`):
      date, the store when one was recorded, the line price and, when the
      row has a quantity and unit, the per-unit price ("SEK 15.00 / l";
      `perUnitPrice`, the same price-over-quantity definition as the spike
      warning). Rows are shown in the base currency they're stored in. The
      read goes through `requireHousehold()` and
      `inventoryItem.householdId`, so another household's item id returns
      nothing. An item with no history shows no section at all.
    - **History (GAP-66)**: a collapsed "History" disclosure (native
      `<details>`, a 44 px summary row) listing who changed the item's amount
      and when, newest first: "Anna used 1 pcs · 2 days ago" (the age via
      `Intl.RelativeTimeFormat` in the viewer's locale, the date beyond 30
      days; `describeStockEvent`, `src/lib/inventory/stock-history-view.ts`).
      It is backed by the append-only `InventoryItemEvent` table (`itemId`
      cascading with the item, `householdId`, nullable plain-string `userId`
      with no `@relation` so a member who leaves takes no history with them
      and the row reads "Someone", signed `delta` in the item's own unit,
      `reason`, `createdAt`). `recordStockEvent(s)`
      (`src/lib/inventory/stock-history.ts`) is called beside
      `recordOutOfStockTransition` in every quantity write, with the session
      user's id and household from `requireHousehold()` (never the client's):
      the +/- taps and barcode scans (`used` for a decrease, `restocked` for
      an increase), mark empty (`used`), marking a meal cooked (`cooked`),
      ticking/putting away a shopping row or registering a receipt
      (`trip`), and any absolute set, i.e. the edit form, bulk quantity edit,
      stock check/shelf scan, the undo of a scan, cook or tick, and the
      keeper's new total after a merge (`adjusted`, shown with a sign). A
      write that leaves the amount unchanged records nothing. Each write
      trims the item to its newest 50 events (two household-scoped queries
      however many items a batch touches). "Change unit…" rescales the
      item's events by the same factor as its stock, in the same
      transaction, so past rows read right in the new unit. The page reads
      by item id and `householdId`. An item with no events shows no section.
      No chart, household-wide feed, backfill or notification; merging items
      drops the merged item's history with it.
    - **Names that map here**: the item's learned aliases, each removable
      (`removeItemAliasAction`, household-scoped), so the name is asked
      about again.
    - **Change unit…** (`changeItemUnitAction`): the new unit and "How
      many {new} is 1 {old}?", pre-filled by `suggestedUnitChangeFactor`
      (the generic table, "l" → "dl" = 10, else a saved conversion from
      the new unit, "1 g = 0.0005 pcs" → 2000), with a before/after
      preview of stock and low-stock level. `planUnitChange`
      (`src/lib/inventory/item-units.ts`, pure, shared by the preview and
      the action) multiplies quantity and threshold by the factor (ten
      significant digits, so "5 g" in kg stays 0.005), multiplies each
      conversion's factor by it, drops a conversion from the new unit or
      one the generic table now converts, and adds the old unit as a
      conversion ("1 pcs = 2000 g"). One transaction writes the item with
      an `updateMany` guarded on the unit, quantity and threshold it read
      (a +/- from another phone in between fails with "The stock
      changed…" rather than being rescaled twice), then replaces the
      conversions. `lastKnownPrice` and `PriceHistory` are untouched.
      This is the only place stock is converted between units.
    - **Item form's unit field**: still a plain edit, but only while
      nothing is measured in the old unit. `updateInventoryItemAction`
      refuses a unit change (other than a respelling like st → pcs) on an
      item with stock or saved conversions and points to "Change unit…".
      UX-128: for an item with stock the form shows the unit read-only
      (it still posts, unchanged) with an inline "Change unit…" link to the
      item page. The one case the form can't see, saved conversions with no
      stock, stays editable; its refusal comes back with `errorField:
      "unit"` and shows under the unit field, in view, with the same link,
      instead of at the foot of the scrolling form.
    - **Duplicate warning in the Add dialog (UX-126)**: while a name is
      typed, `findDuplicateOfName` (`src/lib/inventory/duplicates.ts`)
      checks it against the household's items with the catalog's
      duplicate rules (same normalized name, same after the plural fold,
      or bigram score of at least 0.8; aliases and dismissals don't
      apply). A match shows "Smör is already in your pantry (499 g)." under
      the name field with an "Add to existing" button, which adds the
      form's Quantity to that item through `adjustQuantityAction` (toast,
      dialog closes), converted from the form's unit into the item's with
      `amountInExistingUnit` (2 kg onto an item in g adds 2000 g); when the
      units don't convert (kg vs pcs) the button is replaced by a note that
      they differ instead of creating a second one. The normal Add
      buttons still work, so a genuinely different item can be saved. Only
      the header's Add dialog gets the item list; the empty state's has no
      items to match.
    - **Merge into another item…** (MATCH-7): picks the item to keep with
      `ItemCombobox`, then the catalog's merge preview and confirm (below).
      This item is the one that goes, so a merge ends on the kept item's
      page. Cancel and a disabled Merge show before an item is picked, and
      Escape closes it (`ItemCombobox` passes "nothing picked" to Base UI
      as `null`, which lets Escape through to the dialog).
  - **Inventory on a phone (UX-20)**: below `sm` the page header shows a
    labelled "Add item" plus an icon-only "More inventory actions" ⋯ menu
    (UX-166: sits beside the page title, not as a full-width button of its
    own; below it above 150 % text, UX-215), grouped into "Add by scanning" (Scan, Scan multiple, Scan a
    shelf) and "Manage" (Paste a list, Export CSV, Manage items). The manage-items entry keeps the duplicate-group badge and the
    `?filter=duplicates` deep link: `InventoryActionButtons` computes the
    count (one cached `countDuplicateGroups` per render, shared with the
    desktop link) and the AI-configured flags server-side, since
    non-`NEXT_PUBLIC_` env vars are never readable in a client component.
    The menu opens the dialogs through hidden, non-focusable
    (`tabIndex={-1}`, `aria-hidden`) trigger buttons. From `sm` up the
    individual icon buttons stay. Each row keeps Edit visible and moves
    Details, Mark opened, Mark empty and Delete into a row "More actions"
    ⋯ menu (8 px between the two targets, M3). Small fixes: ghost
    quantity steppers, the table's Last updated cell shows the bare date
    (UX-188 dropped a "Last updated 4 Oct" prefix the column header
    already says), the bulk-edit bar sticks to the bottom on phones, and the
    mobile filter selects have real `Label`s.
  - **Compact inventory rows on phones (UX-45)**: below `sm` the list is
    a bordered `<ul>` (one per group) of two-line rows, about 80 px each, so
    eight or more items fit on a Pixel 7 screen: name with "· category •
    location" muted and truncated on one line beside the badges, then the
    −/+ stepper and Edit / ⋯ on the next. The selection checkbox sits in
    its own column 14 px from the content, so its 44 px tap halo never
    covers the − button. Each `<li>` wraps the row's UX-35 `SwipeRow`; the
    selected tint and left accent sit on the row inside its sliding layer,
    and `pl-3.5` keeps the checkbox halo inside the row's `overflow-hidden`.
    The "Last updated" line is gone from phone rows
    (the desktop table keeps its column); the item page shows "Last
    updated {date} by {name}" under the stock line instead (name dropped
    when the updater left or isn't recorded). `e2e/inventory-compact-rows.spec.ts`
    counts the rows in one screen and checks the stepper and item page.
  - **Row actions stay on screen in the desktop table (UX-130)**: the
    name, category and location cells take 16 / 10 / 10 % of the table
    with `max-w-0` and truncate (full text in the `title`), so a row with all seven icons (Mark
    opened, Freeze, Add to list, Details, Mark empty, Edit, Delete) fits the
    ~990 px column at 1280 px with no horizontal scroll.
    `e2e/ux-130.desktop.spec.ts` asserts it.
  - **Desktop inventory header and Last updated column (UX-188)**: from
    `sm` the toolbar sits under the page title, and only moves beside it
    once the page is 90rem wide (a container query, so a collapsed
    sidebar counts). Beside the title at 1280 px it squeezed the subtitle
    over three lines and wrapped the buttons into three ragged rows.
    "Add item" is the toolbar's first button (DOM, tab and visual order),
    ahead of the scan tools, Manage items and Export CSV. The table's Last
    updated cells show only the date (the column header says the rest;
    the updater's "by {name}" stays in the cell's popover and
    `aria-label`), which gives Category room for "Dairy & eggs".
    `e2e/ux-188.desktop.spec.ts` asserts it in Swedish.
  - **Cards below `lg`, table from `lg` (UX-141)**: the inventory table
    only shows from 1024 px (`lg`). Between `sm` and `lg`, a tablet with
    the sidebar open (810 px), the name column was about three characters
    ("Crè…") and Last updated ran off the edge, so those widths get the same
    card list phones do (names read in full, no horizontal scroll). The
    bulk-edit bar and other `sm` rules are unchanged. `e2e/ux-141.spec.ts`
    runs in the `tablet` project too and asserts it.
  - **"I used some / I bought more" (UX-119)**: the −/+ stepper moves by a
    step that suits the unit (`quantityStep`, `src/lib/inventory/quantity-step.ts`):
    50 for g and ml, 0.25 for kg and l, 1 for everything else (counts and
    custom units), so Smör 500 g goes to 450 g and Gul lök 1.5 kg to
    1.25 kg. Tapping the quantity (a ghost button named "Adjust
    {name} ({amount})") opens `QuantitySheet`, a dialog/bottom sheet with a
    Used / Bought toggle (Used first), one-tap chips that apply at once and
    close it (unit-sized presets: 100, 200, 500 g; 0.25, 0.5, 1 kg; 1, 2, 5
    otherwise; ½ of the stock; All, for Used; and Last {amount}, the previous
    amount for that item kept in memory only), and a decimal-keypad field
    (`inputMode="decimal"`, comma accepted) with a "Use amount" / "Add
    amount" button. A gram item drops by 200 g in two taps. The sheet calls
    the same `adjustQuantityAction` with a signed delta through the
    stepper's optimistic transition, so rounding, the zero floor and the
    low-stock auto-add are unchanged. Swipe right was already removed by
    UX-35. `e2e/inventory-quantity-sheet.spec.ts`.
  - **Item catalog (MATCH-7)**: `/dashboard/inventory/items` (design §6.2,
    §6.3), reached from "Manage items" in the inventory page's header
    actions (decision 5: no bottom-nav tab). That link carries a badge
    with the number of open duplicate groups (`countDuplicateGroups`,
    which reuses the page's item query and adds only the alias and
    dismissal queries) and, when there are any, opens on
    `?filter=duplicates`. The page loads everything in six
    household-scoped queries run together (`loadCatalog` in
    `src/lib/inventory/catalog-data.ts`: items with `_count`s of recipe,
    list, template and price rows; bought list rows per item; distinct
    recipe units per item; conversions; aliases; dismissals), then the
    pure `buildCatalog` (`src/lib/inventory/catalog.ts`). Filter chips,
    each with its count:
    - **All**: name (with "never stocked" and "Can't convert {units}"
      tags), category, stock + unit with the inventory's stock badge,
      "N recipes". Each row links to the item page. A table on wider
      screens; on phones a compact inventory-style row (name, one muted
      line of category · stock · recipes, stock badge and a chevron). Rows
      come in the inventory page's order (`orderBy name asc` in
      `loadCatalog`, kept as given by `buildCatalog`), not a JS
      `localeCompare`. A search box above every chip narrows rows by name
      (and keeps a duplicate group while any member matches) (UX-131). It
      ignores accents as the Inventory search does (GAP-112, under "Pantry
      matching uses both languages").
    - **Possible duplicates**: the groups below.
    - **Never stocked**: quantity 0, no `PriceHistory`, never on a bought
      list row (`isNeverStocked`).
    - **Unit problems**: some recipe uses the item in a unit that
      `convertForItem` can't turn into the item's unit.
  - **Duplicate groups**: `findDuplicateGroups(items, aliases, dismissals)`
    (`src/lib/inventory/duplicates.ts`, pure). A pair is a candidate when
    the normalized names are equal (strength 1), equal after the recipe
    matcher's plural fold (`foldedForms`, 0.95), one's name is an alias of
    the other (0.9), or the bigram score (`itemNameSimilarity`'s Dice
    coefficient) is ≥ 0.8 (the score). Dismissed pairs are skipped, pairs
    join into groups by union-find, and groups sort by their strongest
    pair. The fuzzy pass compares only names sharing a bigram (an
    inverted index), which keeps 2,000 items well under a second (a test
    guards it); beyond `FUZZY_MAX_ITEMS` (3,000) only the other rules
    run. Members are tagged with unit, stock, recipe count, barcode and
    "never stocked", and sorted by `compareKeeper`: stock first, then the
    most recipe/list/template/price rows, then the oldest. In each group a
    radio picks the keeper (the suggested one to start with) and a
    checkbox each item to merge (all ticked), each with a visible "Keep" /
    "Merge" label (UX-131). An item is two lines of a two-column grid,
    each centred on its control: Keep beside the name, Merge beside the
    details (stock, recipes, barcode, never stocked), so both controls
    read as that item's and the details never sit between two items'
    controls. The keeper's Merge is hidden but keeps its place, with the
    details beside it. `e2e/ux-196.spec.ts` measures the seeded pair on
    `desktop`, `mobile` and `tablet`, in both languages (UX-196).
    - **Not duplicates** (`dismissDuplicatesAction`) stores every pair in
      the group as an `InventoryDuplicateDismissal` (`householdId`,
      `itemAId`, `itemBId`, ids sorted, unique, cascading with either item
      and the household), so the group doesn't come back for anyone.
  - **Merge** (decision 4: confirm with a preview, no undo).
    `previewMergeAction(keeperId, mergeIds)` is read-only: one
    household-scoped `findMany` returns the keeper and each merged item
    with its conversions and the counts that would move (recipes, list
    rows, templates, prices, learned names, conversions). The dialog runs
    the pure `planMerge` (`src/lib/inventory/merge.ts`) over it, the same
    one the merge runs, so it shows exactly what happens: each item's
    stock converted into the keeper's unit, the stock before → after, a
    taken or removed barcode, filled-in fields, conversions saved, names
    learned and items deleted. A unit that can't be converted
    (`mergeUnitFactor`: the generic table or the keeper's conversions,
    else the merged item's own conversion from the keeper's unit read
    backwards) asks "How many {other} is 1 {lead}?" inline, and Merge
    stays disabled until every one is answered. Merge is the only button
    that writes. `mergeInventoryItemsAction({ keeperId, merge: [{ id,
    factor? }] })` is Zod-validated, takes at most 10 items, refuses the
    keeper among the merged, checks every id in one household-scoped
    `findMany`, and does all of this in one `$transaction`:
    - the keeper's stock gets each item's stock converted (by the table, a
      conversion or the typed factor), with an `updateMany` guarded on the
      keeper's quantity and unit, and the merged items are deleted with a
      guard on theirs, so a +/- in between fails with "The stock
      changed…";
    - a factor the keeper didn't already have is saved as an
      `ItemUnitConversion` on it, and the merged items' conversions are
      re-expressed through it (the keeper's own row wins, and pointless
      or out-of-range ones are dropped);
    - pending list rows of a merged item on a list where the keeper (or
      another merged item) also has one are added into that row when the
      units convert (`planListRowMerges`; prices add up), otherwise both
      stay;
    - `RecipeIngredient`, `ShoppingListItem`, `ShoppingListTemplateItem`,
      `PriceHistory` and `ItemAlias` rows are re-pointed to the keeper, and
      each merged name (normalized, unless it equals the keeper's) is
      upserted as an alias of the keeper;
    - the barcode is cleared on the merged items first
      (`@@unique([householdId, barcode])`) and given to the keeper only if
      it has none;
    - threshold, `lastKnownPrice`, category and expiry are the keeper's,
      except that an empty one takes a merged item's (the earliest expiry
      of a merged item that has stock);
    - the merged items' `Notification`s are deleted, then the items
      (their own conversions and dismissals cascade).
  - **Expiry/best-before tracking**: an optional `expiresAt` (`DateTime?`),
    set from a native date input on the single-item add/edit form
    (`ItemFormDialog`), or estimated automatically (AUTO-7, below) — never
    typed on any bulk-add flow (scan queue, paste-list, starter kit), since
    those are rapid multi-item entry paths with no natural single date to
    apply. `getExpiryStatus` (`src/lib/inventory/expiry.ts`, pure and
    unit-tested, mirroring `getStockStatus`'s split for the same Server/
    Client Component reason) classifies an item as `"soon"` (within
    `EXPIRY_WARNING_DAYS`, currently 3) or `"expired"` (past the date);
    `ExpiryBadge` renders that next to the existing stock-status badge in
    the inventory table/cards, hidden entirely when no expiry is set or
    it's further out than the window. Also feeds a third notification
    trigger — see "Notification center" below.
    - **Estimated expiry from default shelf life (AUTO-7)**: almost no
      items ever got a real `expiresAt`, since the date picker only exists
      on the single-item form and nobody fills it in on every add. Instead,
      when stock *arrives* — a shopping-list item put away
      (`putAwayItemsAction`, or the tick itself in an `ON_CHECK` household:
      `togglePurchasedAction` and the share-link toggle; see "Put away"
      below), a receipt scan applied in `ON_CHECK` mode or a receipt
      registered (`applyReceiptScanAction`/`registerReceiptAction`), or a
      batch landing via the scan queue/paste-list
      (`bulkCreateInventoryItemsAction`) — an item with a known shelf life
      gets an *estimated* `expiresAt`, flagged by `expiresAtEstimated`
      (`Boolean @default(false)`). `InventoryItem.shelfLifeDays` (`Int?`)
      is `null` to use the category default, a positive number as a
      per-item override, or `-1` (Grocy's convention) to permanently opt
      the item out — the item form's "doesn't expire" checkbox sets that.
      A best-before date typed into the put-away dialog is real, not an
      estimate: it's stored with `expiresAtEstimated: false` in place of
      the estimate.
      The pure resolver (`src/lib/inventory/shelf-life.ts`, unit-tested)
      maps a category label (either locale's `inventory.autoCategories`
      text, same source as AUTO-2's dictionary) to a default: dairy 7 days,
      bakery 4, meat 3, produce 5; frozen/pantry/drinks/cleaning/bathroom
      have none, since those categories span too wide a range of real
      shelf lives to guess responsibly. `estimatedExpiryUpdate` is the
      single gate every arrival path calls through: it only (re)writes an
      estimate when stock crosses from 0 into positive, or the item has no
      `expiresAt` at all yet, and — Guardrails' "corrections stick" —
      **never overwrites a real, user-entered date** (`expiresAtEstimated:
      false`). Per "editing the date in the item form makes it real,"
      `updateInventoryItemAction` only flips `expiresAtEstimated` back to
      `false` when the submitted date actually differs from what's stored
      — compared at day granularity (`sameCalendarDay`), since the date
      input always round-trips a `YYYY-MM-DD` value even when the estimate
      it's showing carries a different time of day. Saving an unrelated
      field (renaming the item, a quantity edit) leaves an existing
      estimate exactly as it was; clearing the date also clears the
      estimate flag. `ExpiryBadge` shows an estimate with a "≈" prefix and a softer
      (`outline`) style than a real date's `destructive`/`attention`
      badge. The `EXPIRING_SOON` notification includes estimated dates too
      (a guess is still worth a heads-up) with softened "probably" wording
      (`ExpiringSoonNotification.estimated`, `dict.notifications.expiringSoonEstimated`)
      rather than excluding them. This supersedes the paragraph above's
      "never... by any bulk-add flow" rule for *estimated* dates only — a
      bulk-add flow still never lets a user type one in directly.
    - **"Mark opened" shelf-life reset (GAP-28)**: Grocy-style separate
      "use within N days once opened" clock (milk keeps ~14 days sealed but
      ~3 once opened). `InventoryItem.useWithinDaysOpened` (`Int?`, an
      optional positive whole number on the item form, saved as null for a
      "doesn't expire" item) and `openedAt` (`DateTime?`). The inventory row
      shows a "Mark opened" button only when `useWithinDaysOpened` is set and
      the item isn't already opened — hidden, not disabled, since it would
      otherwise be a no-op on almost every row. `markItemOpenedAction`
      (household-scoped like every inventory action, and refusing an
      already-opened item so a double tap can't restart the clock) sets
      `openedAt = now` and `expiresAt = min(existing expiresAt, now +
      useWithinDaysOpened days)` via the pure `openedExpiryUpdate`
      (`src/lib/inventory/expiry.ts`, unit-tested) — opening can only pull a
      deadline closer, never push a printed date out; no existing date means
      the opened date is used. **`expiresAtEstimated`**: an earlier existing
      date wins untouched, flag included; when the opened date wins it's
      flagged as an estimate, since "use within N days" is a rule of thumb
      about the product rather than a date printed on this pack (so it gets
      the softer "≈"/"probably" treatment in ExpiryBadge, `EXPIRING_SOON` and
      the expired-waste recap) and so AUTO-7's arrival gate can replace it
      with a fresh estimate when the next, sealed pack arrives, instead of
      it being pinned as a "real" date the estimator must never touch.
      Guardrails' "undo over confirm": applied immediately with a toast
      whose Undo calls `undoMarkItemOpenedAction(itemId, markedOpenedAt,
      previous)`, restoring the previous `openedAt`/`expiresAt`/
      `expiresAtEstimated` — and only while the item still carries the
      `openedAt` that click wrote, so a stale Undo after a restock is a
      no-op. `ExpiryBadge` shows an outline "Opened" tag next to the
      expiry badge whenever `openedAt` is set, even outside the warning
      window. **Restock**: the same AUTO-7 shopping arrival paths (put-away
      or an `ON_CHECK` tick, both through `applyStockArrival` in
      `src/lib/shopping/put-away.ts`; `applyReceiptScanAction`;
      `registerReceiptAction`) merge in `openedResetOnArrival` before the
      estimator's patch — a 0 → positive crossing is a fresh, sealed pack,
      so `openedAt` clears, and an estimated `expiresAt` (which includes
      every winning opened date) clears with it unless the estimator
      writes a new one; a real typed-in date is left alone. Topping up
      while stock remains keeps the item opened (the open pack is still the
      one to use first). The +/- buttons and the form's quantity field
      don't reset it, matching AUTO-7's choice of which events count as
      "stock arrived". Clearing `useWithinDaysOpened` in the form leaves an
      existing `openedAt` alone. One `openedAt` per row: with several packs
      counted on one item, opening one moves the whole row's date — the
      same one-`expiresAt`-per-item simplification as everywhere else.
    - **"Freeze it" (GAP-44)**: the opened clock's mirror image for the
      most common way to avoid waste. `InventoryItem.frozenAt` (`DateTime?`)
      and `useWithinDaysFrozen` (`Int?`, no form field yet: null means the
      default `DEFAULT_USE_WITHIN_DAYS_FROZEN` = 90 days). An inventory row
      shows a "Freeze" button (snowflake icon on desktop, a menu item in the
      phone row's ⋯ menu) only when the item has an `expiresAt` and isn't
      frozen. `freezeItemAction` (household-scoped, refusing an
      already-frozen or date-less item) sets `frozenAt = now` and
      `expiresAt = now + useWithinDaysFrozen` via the pure
      `frozenExpiryUpdate` (`src/lib/inventory/expiry.ts`, unit-tested).
      Unlike the opened rule it *replaces* the date even when that moves it
      later, since extending the clock is the point, and always flags
      `expiresAtEstimated` ("≈", softer copy). Because the date jumps months
      out, the item drops out of `EXPIRING_SOON` and the weekly digest.
      Same Undo toast as "Mark opened" (`undoFreezeItemAction(itemId,
      markedFrozenAt, previous)`, a no-op once the item has moved on).
      `ExpiryBadge` shows an outline "Frozen" tag whenever `frozenAt` is
      set. **Restock**: `frozenResetOnArrival` sits beside
      `openedResetOnArrival` in the same arrival paths (`applyStockArrival`,
      `registerReceiptAction`): a 0 → positive crossing clears `frozenAt`
      and the estimated `expiresAt`. There's no "thaw" button; use Undo, or
      edit the date. **Phone card badges**: the card's header row wraps, the
      name keeps a 40% floor and the badge cluster may shrink and wrap, so at
      200% text (stock + "Opened"/"Frozen" + "≈ Expiring soon") the badges
      drop under the name instead of squeezing it to nothing; guarded in
      `e2e/freeze-item.spec.ts` (en and sv).
  - **Remembered barcode (AUTO-6)**: an optional `barcode`, unique per
    household, set by linking a scanned code to the item — see "Remembered
    barcodes and Scan mode" under "Barcode scanning" below.
  - **Quick-add row (UX-1)**: the empty inventory's `QuickAddBar` (name,
    quantity, unit, category) gives the unit `ComboField` a `w-32` column
    (128px), because the field also holds its clear (×) and chevron
    buttons and the old `w-20` left the input a few pixels, so the default
    "pcs" showed as a single letter. `e2e/quick-add-unit.spec.ts` guards it
    at 390px in `en` and `sv` (its own empty household, since the seeded
    one has items).
  - **Quick-add Enter (UX-132)**: in that row Enter moves focus to the
    next field (name, quantity, unit, category) and only Enter in the
    category field adds the item, so a half-filled row is never submitted;
    the "+" button adds from any field. `e2e/quick-add-unit.spec.ts`
    covers it.
  - **Auto-categorization (AUTO-2)**: a new item created without a
    category is filed under a guessed one instead of `"Uncategorized"`, so
    things added from a list, receipt, paste or quick-add arrive already
    sorted and `ResolveMappingsDialog` rarely has sorting work to do. This
    covers the add form and quick-add bar (blank category), the scan-queue/
    paste/AI-shelf-scan bulk add (no shared category), and every
    shopping-list create path (the smart add line, receipt "add as new
    item", the mapping dialog's single and batch "create new",
    `registerReceiptAction`). The
    pure resolver (`src/lib/inventory/auto-category.ts`, unit-tested) runs
    cheapest-first and needs no AI key: (1) **household memory**: an
    existing item with the same or a confidently similar name (score ≥ 0.8
    via `findInventoryMatches`, so "Mjölk 3%" follows "Mjölk") lends its
    category, skipping items still in any locale's "Uncategorized". This is
    also how a correction sticks: once the user moves an item, later adds
    of that name follow it and the dictionary is never consulted. (2) A
    **built-in bilingual keyword table** maps to nine canonical keys
    (produce, bakery, dairy, meat, pantry, frozen, drinks, cleaning,
    bathroom). It matches the head noun (last word first, since both
    languages put it last), Swedish compounds by suffix ("kycklingfilé",
    "vispgrädde"), English/Swedish plurals, multi-word phrases before single
    words ("peanut butter", "dish soap") and a "frozen"/"fryst" modifier.
    Keys are labelled in the user's locale via `inventory.autoCategories`.
    The pantry/cleaning/bathroom labels deliberately equal the starter
    kits' names (test-enforced), so kit items and auto-filed ones share
    groups. The server half (`createCategoryResolver`,
    `src/lib/inventory/category-resolver.ts`) loads the household's items
    lazily, once per request, and bulk add reuses its own dedupe query.
    Only a *blank* category is ever filled in: a typed or shared category
    always wins, and clearing a category on the edit form is respected, not
    re-guessed. Separately, a barcode lookup (`lookupBarcodeAction`,
    `src/lib/barcode.ts`) maps Open Food Facts' own `categories_tags`
    through the same dictionary (`categoryKeyFromOpenFoodFactsTags`) before
    the resolver is ever consulted — that per-item suggestion, when present,
    wins over a guess the same way a typed category does.
    **(3) AI fallback (AUTO-2b(a), optional)**: only reached once *both*
    of the above miss, and only when a Gemini/Anthropic key is configured
    (`src/lib/inventory/ai-category-fallback.ts`, same env vars and
    provider order as AI shelf scan's `resolveAttempts` — see "AI shelf
    scan" below). The item is committed as `"Uncategorized"` immediately,
    exactly as it would be with no key configured, so this never blocks or
    slows down the add; `scheduleAiCategoryFallback`
    (`src/lib/inventory/category-resolver.ts`) then schedules, via Next's
    `after()`, one small classification call batching every item in the
    request that missed (never one call per item) — only the bare item
    *names*, never quantities, prices or any other household data — and
    patches each resolved name's category afterward. The model is
    constrained to `AUTO_CATEGORY_KEYS`; anything else it answers (a
    hallucinated category, or its own "unknown" when it doesn't know
    either) is clamped away and the item simply stays `"Uncategorized"`,
    same as any other failure (no key, rate-limited, provider error,
    timeout) — none of which ever surfaces to the user. The Anthropic call
    uses `claude-haiku-4-5` (hardcoded, not the scans' vision model — a
    fixed-choice text classification doesn't need a bigger one); Gemini
    uses `GEMINI_MODEL` like the scans. Rate-limited per
    household (`ai-category-fallback:{householdId}`, same 20/hour budget as
    AI shelf scan/AI receipt scan). The patch only touches a row still
    sitting in a placeholder "Uncategorized" category, so a correction made
    in the meantime is never clobbered. Disclosed in the add-item dialog's
    existing category hint (`categoryHintAi`), shown only when a key is
    actually configured, and on the privacy page's "Third parties" section
    (alongside AI shelf/receipt scan). Covers every InventoryItem create
    path: inventory, shopping list, and a recipe's "Create new" ingredient
    rows (below). The `revalidatePath` inside `after()` runs after the response
    is sent, so the adding user sees the patched category on their next
    navigation or refresh, not instantly.
    **Recipe ingredients** (`resolveIngredientDecisions` in
    `recipe-actions.ts`, MATCH-1): a "Create new" row whose category was
    left blank runs through `createCategoryResolver` (seeded with the
    inventory the action already loaded, so a batch costs no extra query),
    falling back to `"Uncategorized"` (plus the AI fallback above, when
    configured) only when neither step recognizes the name. A category the
    user typed in the review is never second-guessed.
    **Correcting a guess in place (AUTO-2b)**: every editable, linked
    shopping-list row in the flat Purchased section shows (UX-22: rows
    under their category's group header don't, since the chip would repeat
    the header) its `InventoryItem`'s category as a small chip
    (`CategoryChip`, `src/components/shopping/category-chip.tsx`, outside
    the row's `<label>` so tapping it doesn't toggle purchased). Tapping it
    opens a menu of the household's existing categories plus "New
    category…" — a one-field dialog rather than an input inside the menu,
    whose typeahead would swallow keystrokes. The change applies at once
    with an "Undo" on the toast, no confirm step, and the row moves to its
    new shopping-mode group. It goes through
    `setShoppingListItemCategoryAction`, which writes the linked
    `InventoryItem` (a list row has no category of its own),
    household-scoped; blank clears to the locale's "Uncategorized". Because
    the resolver's household-memory tier reads that same item, the
    correction sticks for every later add of the name — it's never
    re-guessed. Unlinked rows show no chip (the mapping flow picks a
    category), and read-only lists don't need one (the group header already
    shows it).
- `ShoppingList` / `ShoppingListItem` — a household can have any number of
  shopping lists at once (e.g. a weekly list and a separate big-trip list);
  there's no longer a "one active list" constraint. At most one `ACTIVE`
  list per household is flagged `isDefault` — the always-on "Next shop"
  list low-stock items fill themselves into (see "Always-on default list
  (AUTO-8)" below). Each list has a status:
  `ACTIVE` → `COMPLETED` (via `completeShoppingListAction`; one-way apart
  from the short-lived toast "Undo" below — undoing the completion of the
  default list reopens it as an ordinary list, since completing it already
  handed the default role to a fresh "Next shop") or
  `ACTIVE`/`COMPLETED` → `ARCHIVED` (via `archiveShoppingListAction`,
  reversible with `unarchiveShoppingListAction`, which always returns to
  `ACTIVE`). Any list can be permanently removed with
  `deleteShoppingListAction` (cascades its items; open to any household
  member, not owner-gated — see "Roles" above for what *is* owner-gated).
  `/dashboard/shopping-list` (`ShoppingListsOverview`) lists every list
  grouped into Active/Completed/Archived sections with a "New list" dialog;
  `/dashboard/shopping-list/[id]` (`ShoppingListClient`) is the detail view
  for one list — item add/toggle/delete and the "Add low-stock items" /
  "Complete list" actions are only available while that list is `ACTIVE`
  (both client-side, hiding the controls, and server-side, the actions
  no-op/error on a non-`ACTIVE` list). **Every shopping list item maps 1:1 to
  an `InventoryItem`**: adding an ad-hoc item (`addAdHocItemAction`)
  immediately finds-or-creates a matching `InventoryItem` (case-insensitive
  name match within the household; created with category `"Uncategorized"`,
  quantity 0) and links it — there is no such thing as an unlinked shopping
  list item going forward. `completeShoppingListAction` re-runs that
  find-or-create for any item that still lacks a link, as a defensive
  guarantee at the point the user considers the list "done". **Who added a
  line (GAP-65)**: the user-driven add paths (`addAdHocItemAction`,
  `quickAddShoppingListItemAction`, `importShoppingListItemsAction`,
  `smartAddShoppingListItemsAction`, and the repurchase chips) store the
  session user in `ShoppingListItem.addedByUserId`, a plain nullable string
  with no relation (like `checkedOffByUserId`, so a leaving member takes no
  history with them). It stays null for share-link adds, automatic adds
  (low stock, meal plan), receipt rows and rows from before the column. The
  detail page resolves it to a display name on the server and a row shows a
  muted "Added by Anna" line under its name only when the household has 2+
  members and the adder is not the viewer. A purchase
  **increments** the linked inventory item's quantity by the purchased
  amount (and records a `PriceHistory` row if an estimated price was
  given) — but *when* depends on the household's `inventorySyncMode` (see
  "Put away" below): at the tick itself in `ON_CHECK` mode, or when the
  row is put away in `ON_PUT_AWAY` mode, where a tick only means "in the
  cart". Un-ticking a row whose stock was already counted (`putAwayAt`
  set) reverses the increment; un-ticking one that was never put away has
  nothing to reverse. The dashboard overview card sums pending items across
  every `ACTIVE` list, not just one.
- **Shopping mode (AUTO-3)** — the detail page groups pending items by their
  linked `InventoryItem`'s category instead of insertion order, so a shop
  doesn't mean zig-zagging the store. `groupPendingItemsByCategory`
  (`src/lib/shopping/shopping-mode-grouping.ts`, unit-tested) sorts groups
  produce → bakery → dairy → meat → pantry → frozen → drinks → cleaning →
  bathroom — `AUTO_CATEGORY_KEYS`' own order (auto-category.ts) — matching a
  category stored in either locale to the same group (a household that
  auto-filed some items in English and some in Swedish still gets one
  "Dairy & eggs" group, not two), labelled in the viewer's language (UX-83:
  `groupPendingItemsByCategory`'s `locale` argument, so a Swedish session
  reads "Frukt & grönt" in the headers and the Next up dock even when the
  category was stored in English). A household's own custom category text
  sorts after the known ones, alphabetically; items with no linked item, a
  blank category, or still sitting in the "Uncategorized" placeholder
  collect under "Other" at the end. Only categories actually present get a
  header. That fixed order is only the starting point: AUTO-9 (below)
  replaces it with the household's own store order. Purchased items are
  unaffected — they still collapse into the flat "Purchased" section below.
  While the list is `ACTIVE`, rows get a larger touch target (more
  vertical padding, a bigger checkbox) and the whole row — not just the
  checkbox — toggles purchased, via the row's existing `<label>`/`<input>`
  pairing rather than a new click handler, so keyboard and screen-reader
  behavior is unchanged. `useScreenWakeLock`
  (`src/lib/shopping/use-screen-wake-lock.ts`) also requests a Screen Wake
  Lock while the list is `ACTIVE` and the tab is visible, so a phone's
  screen doesn't dim mid-shop; it feature-detects `navigator.wakeLock` and
  silently does nothing if it's unsupported or the request fails — no
  permission prompt, and nothing stored in the browser.
  - *A tool, not a list (UX-37)* — on an `ACTIVE` list:
    - *Large type, full-row targets*: unticked rows set the name at 16 px
      (16 px, the same at every width since the name got its own line on
      phones) with a bigger checkbox and a 56 px minimum height. The row's `<label>` reaches the whole row through an
      absolutely positioned `::after` (the row is `relative`), so a tap on
      its padding, note or hint ticks it, still through the native
      label/input pairing; the controls column (price, edit, delete) sits
      above it at `z-10`. The row is `isolate`, so that `z-10` stays inside
      it: without it the controls painted over the sticky add bar (also
      `z-10`, earlier in the page) as the list scrolled under it.
    - *Compact two-line row on a phone (UX-79)*: the name has a line of its
      own, the full width of the row, and the amount, price and ⋯ sit on a
      short line under it, about 76 px in all (the ⋯'s 44 px target reaches
      into the row's padding). The ⋯ is pinned to the row's right edge, so
      every row's ⋯ lines up. UX-79 first kept the controls on the name's
      line, which left a long name a sliver of the row: "Köttbullar" broke
      mid-word over three lines. An unticked row whose controls are only
      price and ⋯ (no category chip, not unlinked) has no "Add price" on
      the row when no price is set; the ⋯ menu carries it (Edit, Add price,
      Delete) and opens the same inline editor. Once there is a price, the
      ≈ price button stays on the row. `e2e/ux-79.spec.ts` checks the name
      stays on one line, the row height, the ⋯'s place and that no row
      paints over the add bar.
    - *Two lines below `lg` too (UX-219)*: every row on a list, ticked and
      read-only ones included, keeps its name on a line of its own until
      1024 px, as the inventory list keeps its cards (UX-141). From 640 px
      the controls used to share the name's line, and on a tablet with the
      sidebar open an unmatched row's ("Match item", the stepper, the
      price, edit, ⋯, delete) left the name 0 px. On a touch
      screen in that band an unticked row on an active list also drops the
      pencil and the trash, as a phone does: its ⋯, pinned to the right
      edge, has Edit and Delete, so the controls fit on one line at 810 px.
      With a mouse, whose controls are smaller, the icons stay. A long name
      wraps instead of being cut. From `lg` name and controls share a line
      and a long name truncates, with the whole of it in its `title`.
      `e2e/ux-219.spec.ts` asserts it in both languages, on `tablet` and
      `landscape` too.
    - *Price errors under the field (UX-202)*: the inline price editor's
      form is `noValidate`, so a negative or empty price never gets the
      browser's own bubble (in the browser's language, and under the dock
      on a phone). `save()` checks it, and that message or the server's
      refusal shows under the field (`FieldError`, `role="alert"`) with the
      input kept, `aria-invalid` and `aria-describedby` set; no toast.
      Typing clears it.
    - *Ticks move*: the optimistic tick state (UX-14) is lifted from each
      row into `ShoppingListClient`, because a ticked row now changes
      section. It's plain state, not `useOptimistic`: React 19 entangles
      concurrent async transitions, so an optimistic tick only rolled back
      once every tick in flight had settled. `src/lib/shopping/tick-overlay.ts`
      (unit-tested) keeps, per row, what it should show and how many toggles
      are in flight; each tick settles on its own, so a failed save puts
      its row back at once (with the save-failed toast) while other saves
      are still pending. A saved tick goes at once if the current list
      already shows it, and otherwise holds until the next server list,
      which wins even where it disagrees (another member unticked the
      row), so no row is stuck showing the overlay. "Put everything away"/"Done shopping" wait while any toggle is in
      flight. It stays in
      its aisle for 250 ms (UX-54 shortened it from 350 so the drop still ends inside the 500 ms CLS grace after the tick moment's 200 ms) animating down and out (that fading copy is
      `inert` and `aria-hidden`, so the item is exposed once, as the "In
      the cart" row the overlay already lists), then joins **"In the
      cart"**, a collapsed section (a disclosure button with a count that
      pops on each arrival; the rows stay mounted under `hidden`). A
      completed or archived list keeps the always-open "Purchased" section.
      Under `prefers-reduced-motion` the row moves at once.
    - *Next up dock* (`src/components/shopping/shopping-mode.tsx`): the
      progress "ring" ("12 of 18"), drawn since UX-177 as an acorn outline that
      fills from the bottom as rows are ticked (one SVG shared by the dock, the
      shared list and the all-done moment; a real `progressbar` with that
      valuetext), the aisle the shopper is in now (the first pending group,
      `nextUp()` in `src/lib/shopping/shopping-progress.ts`, unit-tested)
      and its next three items as 48 px full-width tap rows. A chevron in
      the dock's header ("Hide Next up" / "Show Next up", `aria-expanded`)
      hides the rows, leaving the one line with the ring, the aisle and
      the count, so the dock no longer covers a third of a phone screen
      when the shopper would rather read the list. The choice is
      remembered in localStorage (`shopping.nextUpDock`, listed in
      `cookie-inventory.ts`); "shown" also overrides the large-text
      auto-collapse below. Ticking one is
      the same optimistic tick; when an aisle is done the next aisle's items
      move in, so a whole trip can be ticked off from the dock. Phones pin
      it above the BottomNav (`fixed`, with a spacer the dock's measured
      height at the end of the list so the last rows can scroll clear of
      it, and its height plus its gap on `main` as `--shopping-dock`, which
      every row's swipe wrapper (`SwipeRow`, UX-35) uses as its phone
      `scroll-margin-bottom`, so a row just added from the smart-add box
      scrolls into view above the dock rather than behind it. The wrapper,
      not the row inside it, is what scrolls into view: its
      `overflow-hidden` makes it a scroll container, and Chrome clips an
      inner target's scroll-margin to it); from `sm` it's sticky at the bottom of the column; a short
      (landscape) screen shows one item. "+N more in this aisle" sits on the
      "Next up" caption line, never in a footer of its own: the dock is
      pinned by its bottom edge, so a footer appearing when the server
      confirms a just-added fourth row would shift the dock up a line, late
      (MAINT-18; `e2e/motion.spec.ts` guards it). Every item it offers is also in the
      list with its own checkbox (M7). A tick is still instant, but the
      ticked row stays in the dock for 450 ms as a filled check while every
      dock row is disabled, so the second tap of a double tap can't land on
      the item that slides up under the finger (UX-78; the slot count is
      held so the dock doesn't change height).
    - *Typing keeps the dock away (UX-235)*: on Android the keyboard shrinks
      the page, which lifted the fixed dock over the price field and the add
      line. On phones (any width below 640 px, and every touch screen above
      it, since a phone held sideways is wider than that) the dock is now
      hidden while a text field in `main` has focus (`useStepAside`
      in `src/components/shopping/soft-keyboard.ts`). It is only made invisible, so the spacer and the list don't move, and
      the stored `shopping.nextUpDock` choice isn't used. It returns
      150–300 ms after the field is left, and never while a finger is down,
      so a tap on the price's ✓ or ✕ or the add line's + lands before it's
      back. Closing the keyboard without leaving the field (Android's Back;
      the add line keeps focus after every add) brings it back too, unless it
      would cover the field. When the keyboard opens, the price editor
      scrolls just clear of the bottom bar and the add line to the top, with
      its suggestions below (`useRevealAboveKeyboard`; an opening or closing
      keyboard is a height change of 150 px or more at the same width), and
      again each time an open keyboard grows, since some slide in over
      several steps or add a suggestion strip. A
      refused price, or one whose save didn't get through, puts focus back in
      its field, so its message isn't covered either. If the shopper has moved
      on to another text field by then (a save can fail seconds later), focus
      and scroll stay where they're typing, and the message waits under the
      price. iOS doesn't shrink the page and pans to the field
      itself. Covered by `e2e/ux-235.mobile.spec.ts` (Pixel 7,
      320 × 568 and two landscape phones, English and Swedish) and
      `soft-keyboard.test.ts`.
    - *All done*: the cleared state shows the full ring with a tick and pops
      in (motion-safe). When ticked rows still wait to be put away it says
      how many and its primary action is "Put everything away" (UX-81),
      which accepts the put-away sheet's defaults (the list quantity, no
      best-before date, the item's own location) in one tap and, on an
      `ACTIVE` list, completes it; a quieter "Review first" opens the
      put-away dialog in finish mode instead. Otherwise the primary is
      the dock's "Finish trip" (UX-159, below). Both wait for in-flight ticks to save.
      Above the buttons a one-line trip summary reads "15 items · ≈ 240 kr
      · 18 min": the count of ticked rows, the sum of their estimated
      prices (left out when none has one) and the minutes from the first
      to the last tick (`checkedOffAt`; `tripDurationMinutes` in
      `src/lib/shopping/trip-summary.ts` leaves it out under two timed
      ticks, under a minute, or over four hours). The header's "Put away
      (N)" button steps aside while this card shows, so the same action
      isn't offered twice. On the tick that clears
      an active list, the squirrel mark rises into the full ring in place
      of the tick (UX-38, see "Mascot empty states").
    - Covered by `e2e/shopping-mode.spec.ts` (a whole shop from the dock in
      the bottom half of a phone screen with no scrolling, a double tap ticking only one item, the collapsed
      cart and full-row tap, the put-away offer, a new row landing above
      the dock, a failed tick rolling back while a slower one is still
      saving).
  - *Bundle size (PERF-6)*: matching a category label in either locale
    (above) used to mean `shopping-mode-grouping.ts` imported the full
    `en`/`sv` dictionaries, which — since that module is reachable from the
    client `shopping-list-client.tsx` — put both complete dictionaries
    (~68 KB gz) into every `/dashboard/shopping-list/[id]` page load. The
    `uncategorized`/`autoCategories` labels now live in
    `src/lib/inventory/category-labels.ts`, a tiny dependency-free module
    that `en.ts`/`sv.ts` still re-export (so translators keep finding them
    under `inventory.*`) but that `shopping-mode-grouping.ts` imports
    directly instead of the whole dictionaries.
- **Learned store order (AUTO-9)** — shopping mode's groups gradually
  reorder to match the order this household actually ticks things off in,
  with no setup. Pure logic lives in `src/lib/shopping/store-order.ts`
  (unit-tested); `groupPendingItemsByCategory` takes the order as an
  optional third argument and, without one, is exactly AUTO-3's fixed order.
  - *Category keys*: a category is learned under `categoryKey()`
    (shopping-mode-grouping.ts): `auto:<key>` for any `AUTO_CATEGORY_KEYS`
    label in either locale (so "Dairy & eggs" and "Mejeri & ägg" learn as
    one), otherwise the custom category's trimmed, lower-cased text.
    "Other" has no key, is never learned and always sorts last.
  - *Recording*: `togglePurchasedAction` and the share-link toggle set
    `ShoppingListItem.checkedOffAt` in the same row write that flips
    `purchased`, and clear it on un-tick, so a mistaken tick leaves no
    stale step and a re-tick records when the item was really picked up.
    Receipt apply deliberately doesn't set it (a whole receipt lands at
    one instant and says nothing about aisle order). Nothing else is
    stored per trip.
  - *Learning*: `completeShoppingListAction` sorts the list's timestamped
    rows by `checkedOffAt`, gives each the midpoint of its slot on a 0..1
    entrance→checkout scale, averages per category, and moves each
    observed category `LEARNING_RATE` (0.3) of the way toward that rank —
    an exponential moving average. Categories the trip didn't touch keep
    their position; a trip that touched fewer than two categories teaches
    nothing and writes nothing. Before anything is learned a known
    category sits at its `AUTO_CATEGORY_KEYS` slot midpoint and a custom
    one at 1 (after them, alphabetically). The write is best-effort: a
    failure is logged and never fails "Done shopping".
  - *Manual order*: "Reorder sections" in the `⋯` menu (active lists with
    at least two non-"Other" sections) opens `ReorderSectionsDialog`,
    up/down buttons rather than drag and drop (no new dependency, works
    the same by thumb and keyboard). `saveCategoryOrderAction` merges the
    list's sections into the household's whole current order
    (`applySubsetReorder`: they're poured back into the slots they already
    held, so sections this list lacks don't move). A manual order always
    beats the learned one; a category it doesn't mention sorts after every
    arranged one. "Use learned order" (shown only while a manual order
    exists) calls `resetCategoryOrderAction`, whose toast offers Undo.
    Learning keeps running underneath, so a reset lands on an up-to-date
    learned order.
  - *Storage*: two columns on `Household` — `categoryOrderLearned Json?`
    (`{ [categoryKey]: position }`) and `categoryOrderManual String[]`
    (empty = none) — rather than a `HouseholdCategoryOrder` table. The
    learned map is always read and rewritten whole, once per completed
    list, so rows would only add N upserts; a separate manual column means
    a completion can't clobber a hand-saved order, and reset is emptying
    an array. `requireHousehold()` already loads the row, so reading it
    costs no extra query. Household-wide, never per member; per-store
    orders are a non-goal (`PriceHistory.store` is too sparse to key off).
    Migration: `store_order_learning`.
- **"You usually buy this about now" (AUTO-10)** — inventory counts drift
  (nobody updates them after every breakfast), so low-stock detection alone
  misses things. An ACTIVE list's detail page also shows up to five
  dismissible chips under the smart add line, one per item the household
  buys on a rhythm and is due to buy again ("Coffee · usually every 12
  days"). Tapping a chip adds the item to that list; nothing is ever added
  by itself, and nothing reaches the bell or a push notification (the
  Guardrails' "suggest, don't silently mutate").
  - *Purchase dates, derived rather than stored*: a purchase is a
    `purchased` `ShoppingListItem` linked to an inventory item, dated by
    `purchaseTimestamp()` — its AUTO-9 `checkedOffAt` when it was ticked by
    hand, otherwise its list's `completedAt`. The fallback covers exactly
    the rows `checkedOffAt` deliberately leaves blank (AUTO-9's semantics
    are unchanged): receipt apply marks lines purchased without a tick and
    the list's "Done shopping" is when that trip happened, and "Register
    receipt" creates its list already completed at the moment of purchase.
    A separate `purchasedAt` column was rejected because it would only
    ever hold one of those two values again, would need writing on every
    purchase path, and would start empty — deriving means every list
    completed before AUTO-10 shipped already counts as history. The one
    gap is a receipt-applied row on a list that's still ACTIVE: it has no
    date until the list is completed, so until then its item is treated as
    already on a list (below) rather than looking overdue.
  - *Calc*: `src/lib/inventory/repurchase-calc.ts` (pure, unit-tested).
    Purchases on the same calendar day (UTC — there's no stored household
    time zone) collapse into one, so two lines of the same thing in one
    shop aren't a 0-day interval. At least three purchase days are needed
    before anything is suggested. The rhythm is the **median** gap in
    whole days between purchase days (one forgotten fortnight doesn't
    skew a weekly habit). An item is due when `now − lastPurchase ≥ 0.85 ×
    median`, so it's on the list a little before the last pack runs out.
    It's never suggested while it's pending on any ACTIVE list (or ticked
    there by a receipt but not yet dated), nor while snoozed. Most overdue
    relative to the item's own rhythm comes first, capped at five. Only
    the last 365 days of history are loaded
    (`src/lib/inventory/repurchase-suggestions.ts`, two queries per page
    view, only for ACTIVE lists).
  - *Adding* (`addRepurchaseSuggestionAction`,
    `src/app/dashboard/shopping-list/repurchase-actions.ts`): adds the
    item to the list being viewed with last time's quantity and unit (1 of
    the item's unit without one) and the AUTO-4 last-known-price default,
    not flagged `addedAutomatically`. A no-op if it's already pending on
    that list.
  - *Dismissing* snoozes the item for one usual interval from the moment
    of dismissal ("ask me next cycle"): `InventoryItem.repurchaseSnoozedUntil`
    (`DateTime?`, null = never dismissed, a past value = expired). Stored
    server-side so a dismissal holds on every member's device, and
    household-scoped through the item — nothing is kept in the browser.
    The rhythm is recomputed on the server, never taken from the client.
    The toast's Undo clears the snooze. A purchase meanwhile moves the due
    date on by itself; an item still unbought when the snooze ends comes
    straight back. Migration: `repurchase_snooze`.
- **Per-item notes (GAP-5)** — `ShoppingListItem.note` (`String?`,
  migration `20260925124224_shopping_item_note`) holds an optional
  free-text hint for whoever does the shopping ("get the ripe ones", "any
  brand is fine"). It's set from the row's edit dialog
  (`ShoppingItemFormDialog`'s edit mode, a "Note (optional)" textarea) and
  never at add time: the "+" quick-add, the smart add line, imports and
  every automatic path leave it null, so adding stays a fast
  type-and-enter. `updateShoppingListItemAction` takes an optional `note`
  (trimmed, max 200 characters via Zod). Leaving it out keeps the existing
  note, and a blank note clears it to `null`, never `""`. Like every item
  action, the lookup is household-scoped. When set, the note shows as a
  muted second line under the item name, wrapped rather than truncated,
  outside the row's `<label>` so tapping it doesn't toggle purchased. It
  also shows on the public share page (`getShoppingListByShareToken` returns
  it, since the person the list is shared with is often the one shopping)
  and is the last column of the list's CSV export (see "Data export (CSV)").
- **Urgent items (GAP-86)** — `ShoppingListItem.urgent` (`Boolean`,
  default `false`, migration `20261120175219_shopping_item_urgent`) flags
  "we need this today", so whoever is at the store sees it before the
  week's staples. Two ways to set it, both click actions household-scoped
  through the item's list: the row's ⋯ menu ("Mark urgent" / "Not
  urgent", `setShoppingListItemUrgentAction`), and an "Urgent" checkbox
  under the note in the row's edit dialog (`updateShoppingListItemAction`'s
  optional `urgent`; left out keeps the flag). Only an unticked row can be
  marked: the action's write re-checks `purchased: false` and otherwise
  answers "A ticked-off item can't be marked urgent", the edit dialog hides
  the box on a ticked row, and the ⋯ doesn't offer it there. Because the ⋯
  now always has this action, it shows on every unbought row at every
  width (see "Swipe row actions"). An unticked urgent row shows an
  "Urgent" badge (`attention` tint, the word itself, never colour alone)
  inside its label, so a screen reader hears it with the name, and sorts
  first within its aisle: `groupPendingItemsByCategory` stable-sorts urgent
  rows to the top of each group without moving the group, so the list, the
  Next up dock (whose button then reads "{item}, urgent, into the cart"),
  the printed list and the share page all follow. Every way a row gets
  bought clears the flag in the same write: a tick (member or share link)
  and a receipt marking it purchased, so an un-tick or a later re-add
  starts normal. "Move to list…" carries it (a plain move changes only the
  list; a merge makes the target row urgent and its Undo takes that back),
  as does completing a list with carry-over. Templates and "Start from"
  copies don't (`ShoppingListTemplateItem` has no such column), since a
  template is a standing list, not today's. The public share page shows
  the badge read-only (`getShoppingListByShareToken` returns `urgent`). No
  notification: the bell is for real problems.
- **Changing a row's amount in place** — an unbought row on an ACTIVE
  list changes its quantity without the edit dialog (which was ⋯ → Edit
  → field → Save). The amount moves out of the name onto its own control
  (`RowQuantityStepper`, `src/components/shopping/row-quantity-stepper.tsx`):
  "Milk  × 2 l", with the default 1 pcs shown as a muted "× 1" (the label
  itself still leaves it out, UX-86). The checkbox's accessible name keeps
  the whole "Milk × 2 l" (the amount stays in the label as `sr-only`
  text). On a desktop the amount sits between − and +; on a phone only
  the amount shows, as a 44 px target, because a shopping-mode row keeps
  its control line under the name short (UX-79). Tapping the amount (any width) opens a small sheet with −/+ at
  full size, the current amount (read out as it changes) and chips for
  the unit's usual amounts (the inventory sheet's presets: 100/200/500 g,
  0.25/0.5/1 l, 1/2/5 pcs). Every tap saves at once, with no Save
  button. The step suits the unit like the inventory stepper's (UX-119:
  50 g, 0.25 kg/l, otherwise 1), rounded to 2 decimals
  (`applyRowQuantityChange`, `src/lib/shopping/row-quantity-step.ts`,
  shared by the optimistic update and the action). − stops at the last
  step above zero instead of offering to remove the row, so one tap too
  many in a shop can't delete an item; removing stays the row's delete
  with Undo. The change is optimistic in the row's own transition (other
  rows stay usable), and a refused save snaps back with a toast.
  `changeShoppingListItemQuantityAction`
  (`src/app/dashboard/shopping-list/quantity-actions.ts`) takes a step
  (`{ by }`) or a chip's amount (`{ to }`), Zod-checked. A step is added
  to the amount the server holds, so it adds to another member's change
  rather than overwriting it: the write is an `updateMany` conditional on
  the amount it read and on `purchased: false`, retried up to three times
  if the row moved in between. It's household-scoped through the row's
  list, only on an ACTIVE list, and refuses a result at or below 0 or
  above 100 000, and a ticked row ("A ticked-off item's amount can't be
  changed"). The unit and the estimated price are left as they are, as in
  the edit dialog. Ticked rows and read-only lists keep the amount in the
  label with no control.
  `e2e/quick-edits.spec.ts`.
- **Always-on default list (AUTO-8)** — every household has one
  `ACTIVE` list flagged `ShoppingList.isDefault`, named "Next shop" /
  "Att handla" in the locale of whoever caused it to exist, and restocking
  no longer depends on anyone remembering to press "Add low-stock items".
  - **Lazy, always one.** `getOrCreateDefaultShoppingList`
    (`src/lib/shopping/default-list.ts`) returns the active default or
    creates it on first need (an auto-add, a mark-empty, or a completion) —
    a household that never runs low never gets an empty list it didn't ask
    for. "At most one active default" is enforced in the actions and backed
    by a partial unique index written by hand in the migration
    (`ShoppingList_one_active_default_per_household`, `WHERE "isDefault" AND
    status = 'ACTIVE'`); the create is `INSERT … ON CONFLICT DO NOTHING`
    (`createMany({ skipDuplicates })`) plus a re-read, so two members
    triggering the first add at once converge on one list, and it works
    inside an interactive transaction. `completeShoppingListAction` on the
    default list clears its `isDefault` and immediately creates a fresh,
    empty default in the same transaction, so there's always one to fill.
    `archiveShoppingListAction` also clears `isDefault` (un-archive always
    returns a list to `ACTIVE`, and an old default must never come back
    beside the current one); deleting the default is allowed — the next
    need recreates it. The overview lists the default first among Active
    lists with a "Fills itself" badge. Other named lists (the big monthly
    trip) behave exactly as before.
  - **Auto-add on the crossing into low stock.**
    `addToDefaultListOnLowStock(db, householdId, itemId, prev, next)`, the
    sibling of `recordOutOfStockTransition`, is called from exactly the same
    call sites (see "Notification center" → Out of stock:
    `adjustQuantityAction`, `markItemEmptyAction`,
    `updateInventoryItemAction`, `bulkUpdateFieldAction`,
    `bulkSetInventoryQuantitiesAction` (AI shelf scan restock; through the
    batch siblings `recordOutOfStockTransitions` and
    `addToDefaultListOnLowStockBatch`, see below),
    `markMealEntryCookedAction`, and every shopping arrival/reversal via
    `applyStockArrival`/`reverseStockArrival` in
    `src/lib/shopping/put-away.ts`: `togglePurchasedAction`, the share-link
    `toggleItemViaShareTokenAction`, `putAwayItemsAction` and
    `applyReceiptScanAction`) — once per path, in the actions layer,
    never per UI; the in-transaction callers pass their `tx`. It fires only
    when `getStockStatus` goes from `in` to `low`/`out` (judged against the
    item's threshold after the write, so raising a threshold alone never
    adds anything); an item that was already low dropping further is a
    no-op, so the list isn't refilled over a row someone removed on
    purpose. Stock that's ticked off but not yet put away counts as
    covered on both sides of the change (`coveredQuantity`, see "Incoming
    stock" under "Put away" below), so the last carton at home running out
    while two more are in the cart adds nothing. The row is deduped against a pending row for the same item
    exactly like `generateFromLowStockAction`, sized
    `max(1, threshold − quantity)`, carries the item's `lastKnownPrice`
    (AUTO-4) and is flagged `addedAutomatically` (the existing "Low stock"
    badge on the row).
  - **Take stock runs in a fixed number of queries (PERF-15).**
    `bulkSetInventoryQuantitiesAction` (up to 300 updates) writes every
    new quantity in one `UPDATE … FROM unnest(…)` (household-filtered in
    the statement) and judges the whole batch with
    `recordOutOfStockTransitions` (src/lib/notifications.ts) and
    `addToDefaultListOnLowStockBatch` (src/lib/shopping/default-list.ts):
    one read of incoming stock, one of existing alerts/pending rows, one
    `createMany`/`createManyAndReturn`, whatever the batch size. The rules
    are the single-item ones. Differences: several items going out of stock
    in one scan send one "N items are out of stock" push instead of one
    per item, and an itemId repeated in a batch counts once (last
    quantity wins). Unit tests assert the query count does not grow with
    `updates.length`.
  - **Undo, not confirm.** Each of those actions returns
    `autoAdded: AutoAddedItem[]` (the created row ids plus list/item
    names), and `showAutoAddedToast`
    (`src/components/shopping/auto-added-toast.ts`) shows "Added Oat milk
    to "Next shop"" with Undo. Undo calls `undoAutoAddedItemsAction(ids)`,
    which deletes only rows among those ids that are in one of this
    household's lists, still `addedAutomatically` and still unpurchased
    (`deleteMany`, so a double tap is a quiet no-op), and deliberately
    doesn't fire a "list cleared" notification. Mark meal as cooked folds
    its auto-adds into its own existing Undo toast instead of stacking a
    second one (see "Mark meal as cooked" below), and so does emptying an
    item (UX-197, below). The share-link toggle
    auto-adds too, but with no toast: an anonymous visitor has no session
    to undo with.
  - **Mark as empty targets the default list.** `markItemEmptyAction`'s old
    "most recently created `ACTIVE` list" guess is gone. "Mark as empty &
    add to shopping list" puts the item on the default list as an explicit,
    person-added row (not flagged `addedAutomatically`, and regardless of
    the setting below); plain "Mark as empty" behaves like any other
    decrease and auto-adds when the item was in stock.
  - **Emptying an item can be undone (UX-197).** "Mark as empty" (either
    entry, from a row or the item page) and a quantity-sheet amount that
    takes the item to 0 ("All", or a typed amount at least the stock;
    the stepper's − keeps its own auto-add toast) show one toast, "Olive
    oil marked as empty", or 'Marked Olive oil as empty and added it to
    "Next shop"' when the emptying put it on the list (the explicit entry
    or the auto-add, which folds into this toast instead of its own). Its
    Undo (`undoMarkItemEmptyAction`) puts the old amount back, dismisses
    the "Out of stock" alert the emptying raised and deletes the list row
    that emptying created (never one already pending), all in one
    transaction. It only applies while the item is still at 0 with the
    `updatedAt` the emptying stamped; after any later change it refuses
    with "Olive oil has changed since, so the old amount wasn't put
    back". The History gets an "adjusted" event for the restore. The
    sheet still saves its amount as a change (`adjustQuantityAction`),
    which hands back the Undo only when the server's own amount reached
    0: on a stale row (another member restocked since it rendered) a
    typed amount comes off the server's stock instead of zeroing it, and
    nothing is undoable.
  - **Bulk-edit bar stays on screen on phones (UX-123).** Below `sm` the
    bar is a full-width toolbar `fixed` to the top of the bottom bar, two
    rows high (three on a narrow phone, see UX-198 below): the count,
    "Select all" (hidden once everything is ticked), an icon-only cart for "Add to shopping list" and an ✕ for "Clear
    selection" (both keep their labels as accessible names), then the
    field select, the value and Apply. While it's up the Add-item button
    is hidden and `<main>` reserves the bar's height instead
    (`globals.css`, `[data-bulk-bar]`), so the last row scrolls out from
    under it. It replaced a `sticky` card that wrapped to three rows and
    floated mid-list above the Add-item button. From `sm` it's one
    wrapping row above the table with "Clear selection" last. There is
    still no bulk delete.
  - **Bulk-edit bar on a narrow phone (UX-198).** The value field never
    shrinks below 128 px (`min-w-32`): when the field select, the value
    and Apply don't fit on one line (e.g. at 320 px), the row wraps and
    Apply moves to a line of its own at the right edge. Where that happens
    depends on the font, the text size and the locale, so
    `inventory-table.tsx` measures the bar with a ResizeObserver and
    publishes `--bulk-bar-h` on `<html>` (an inline style, nothing
    stored), which `<main>`'s reserve in `globals.css` uses (7.5rem until
    it's measured). The count ("2 varor markerade") wraps instead of
    truncating. At 412 px in Chromium the bar is still two rows.
    `e2e/ux-198.mobile.spec.ts`.
  - **Bulk expiry date, and the bulk unit guard.** The bar's fields
    (`src/lib/inventory/bulk-editable-fields.ts`) are category, location,
    unit, quantity, running-low threshold and "Expires on". Expiry takes a
    native date input: a date sets it on every selected item, and an empty
    one clears it, with Apply then reading "Clear date" so a bare Apply
    can't wipe dates by surprise. Either way `expiresAtEstimated` becomes
    false (a typed date is real, AUTO-7), and setting a date on an item
    marked "Doesn't expire" (`shelfLifeDays` -1) lifts that opt-out, so
    its edit form doesn't open with the box ticked and drop the date on
    the next save. `bulkUpdateFieldAction` checks the value is blank or a
    real `YYYY-MM-DD` ("Invalid date"). A bulk unit change follows the
    item form's MATCH-6 rule: an item holding stock or saved unit
    conversions keeps its unit (a bare rename would rescale its amounts),
    unless the new unit is the same one spelled differently ("gram" →
    "g"). The check is part of the write's own `where` (no stock, no
    conversions), so stock put away between reading the selection and
    writing it still blocks the rename. The rest of the selection still
    changes, the action returns `skipped`, and the bar shows a warning toast: "2 items kept their unit
    because they have stock or unit conversions. Use “Change unit…” on
    their details pages." `e2e/quick-edits.spec.ts`.
  - **Add to shopping list keeps the stock (UX-122).** The inventory row
    (a cart button on desktop, a menu entry on phones) and the bulk bar
    offer "Add to shopping list" (`addInventoryItemsToShoppingListAction`):
    the same explicit, person-added row on the default list as above,
    deduped against a row already pending there, with the stock untouched.
    The toast says how many were added, or that they were already on the
    list. The bulk add runs in a fixed number of queries (PERF-18) via
    `addItemsToDefaultList` (src/lib/shopping/default-list.ts): the default
    list, one read of what's pending, one `createMany`, for 1 or 200 items.
    A row with an unpurchased line on any active list shows an "On
    list" tag. With auto-add on, the row menu drops "Mark as empty & add to
    shopping list" (plain "Mark as empty" already does it); with it off,
    both entries show.
  - **Household setting.** `Household.autoAddLowStockToList` (default on)
    is a checkbox under "Shopping" on the Household page
    (`AutoAddSetting`, `setAutoAddLowStockToListAction` in
    `src/lib/actions/household.ts`). Not owner-gated — see "Roles". Off
    means no crossing ever adds anything; "Add low-stock items" and "Mark
    as empty & add" still work by hand.
- **Put away: "in the cart", then "in the cupboard"** — people tick items
  off in the store, so a tick that updated inventory straight away claimed
  stock that was still in the trolley (and made the pantry look full while
  the bags sat in the car). A purchase is now two steps, and a household
  chooses when inventory moves.
  - *Household setting*: `Household.inventorySyncMode` (`InventorySyncMode`
    enum): `ON_CHECK` (the tick is the arrival, the original behaviour) or
    `ON_PUT_AWAY` (the tick means "in the cart"; stock moves when the row
    is put away). Migration `shopping_put_away` gave every existing
    household `ON_CHECK`, so nobody's habit changed under them, and made
    `ON_PUT_AWAY` the column default for households created afterwards.
    "Updating inventory" on the Household page (`InventorySyncSetting`, a
    select that saves on change) calls `setInventorySyncModeAction` in
    `src/lib/actions/household.ts` — owner-only like the currency, since it
    changes what every member's tick does to shared stock; contributors see
    the current value read-only.
  - *Row state*: `ShoppingListItem.putAwayAt` (`DateTime?`) is when the
    row's stock actually landed in inventory. A row that's `purchased`
    with `putAwayAt` null is *awaiting put-away*. `checkedOffByUserId`
    (plain string, like `Transaction.createdByUserId`) records who ticked
    it, for the reminder below (receipt apply fills it with whoever applied
    the receipt for rows nobody ticked). `priceRecordedAt` has exactly one
    meaning: *a `PriceHistory` row was written for this line* — set by an
    `ON_CHECK` tick, a put-away or a receipt only when they really write
    one (so never on an unlinked row), and cleared whenever the purchase is
    undone (un-tick, "Didn't get it"), since a re-tick is a new purchase.
    The put-away step reads it to avoid recording a receipt's price twice.
    The migration backfilled `putAwayAt = COALESCE(checkedOffAt, list
    completedAt, now())` on every already-purchased row, since the old tick
    had already counted those — without it, each would read as incoming
    and a put-away would count it twice. A follow-up migration,
    `put_away_deploy_window_backfill`, re-runs that backfill for `ON_CHECK`
    households' purchased rows with no `putAwayAt` and no
    `checkedOffByUserId` — rows only the previous app version can have
    written, while the deploy was building. It has to be run once more by
    hand after the deploy is live (DEPLOYMENT.md, "Put-away deploy
    window").
  - *The tick* (`togglePurchasedAction`, `toggleItemViaShareTokenAction`):
    always flips `purchased` and sets/clears AUTO-9's `checkedOffAt` exactly
    as before (store-order learning and AUTO-10's purchase dating are
    unchanged). In `ON_PUT_AWAY` mode that's all it does, plus an explicit
    `putAwayAt: null` so a row never enters the cart already looking put
    away. In `ON_CHECK`
    mode it also runs the arrival (below) and stamps `putAwayAt` in the
    same write, so the data model reads the same either way. Un-ticking is
    decided by the *row*, never the mode: a row with `putAwayAt` gives its
    stock back (`reverseStockArrival`: decrement floored at zero, then the
    out-of-stock and AUTO-8 hooks) and clears `putAwayAt`; a row without
    one has nothing to reverse. Either way `priceRecordedAt` is cleared. So a household can switch modes mid-trip
    without double-counting or losing anything. LIST_CLEARED still fires on
    the tick — it's about the list, not the pantry.
  - *The arrival* (`applyStockArrival`, `src/lib/shopping/put-away.ts`) is
    the one place a shopping purchase moves stock in: the increment, AUTO-4's
    `lastKnownPrice` and GAP-9's `PriceHistory` row (when a price is to be
    recorded), GAP-28's opened-reset, AUTO-7's estimate (or a typed date,
    stored as real), an optional location, and the out-of-stock/AUTO-8
    hooks with the caller's `tx`. Before this, the dashboard and share-link
    toggles each carried their own copy; the share-link one never applied
    AUTO-7/GAP-28, and now does in `ON_CHECK` mode like every other path.
  - *Units at arrival*: a row can be in any unit, so the arrival converts
    its quantity into the item's own unit with `convertForItem` (the same
    unit or a synonym, then the generic table, then the item's saved
    `ItemUnitConversion`s, which are only read when the table can't
    convert) before adding it: "500 g" onto an item counted in kg adds 0.5.
    `lastKnownPrice` is per one of the *item's* unit (30 kr for 500 g is
    60 per kg), since a new row's estimate and the recipe cost scale it by
    an amount in that unit; the `PriceHistory` row keeps the row's own
    quantity and unit, which GAP-9's spike check converts itself.
    `reverseStockArrival` takes back the converted amount the same way.
    When nothing converts it ("1 pack" onto grams, "2 l" onto pcs, no saved
    conversion), the arrival writes nothing at all (no stock, no price) and
    returns `counted: false`, because adding the row's number as-is would
    put a wrong amount in the pantry without anyone noticing. Every caller
    then leaves the row awaiting put-away: an `ON_CHECK` tick, a share-link
    tick and an `ON_CHECK` receipt line take back the `putAwayAt` and
    `priceRecordedAt` they had just stamped (`leaveForPutAway`; a receipt's
    price stays on the row for the put-away to record), and a put-away
    releases its claim. The signed-in tick returns the row in `uncounted`,
    and the list shows "Milk wasn't counted · The list said 2 l, your
    inventory counts pcs" (`showUncountedToast`) with a "Put away" action
    that opens the sheet through `?putAway=1`. A toast rather than a
    dialog, so a tick in the store is never blocked; ignoring it is fine,
    because the row keeps its place under "Put away (N)" like any row still
    waiting.
  - *Putting away* (`putAwayItemsAction(listId, entries)`, a click action):
    each entry is an item id plus the quantity that actually came home
    (default: the row's), an optional best-before date (`YYYY-MM-DD`), an
    optional location, an optional `perUnit` (the answer to the unit
    question below, how much of the item's unit one of the row's unit is,
    in the same range as the item page's conversions), an optional `link`
    for an unlinked row (`{ kind: "new" }` or `{ kind: "existing",
    inventoryItemId }`, see "Not counted" below), or `notBought`. Validated with Zod (at most 300
    entries). The list must be this household's and `ACTIVE` or
    `COMPLETED`, and every entry must be a row on that list — one foreign
    id fails the whole call. That pre-read is for tenancy only. In one
    transaction, rows are processed one at a time: each is *claimed* with a
    conditional `updateMany` (`purchased AND putAwayAt IS NULL`) and skipped
    when the claim matches nothing, then re-read (with its inventory item)
    inside the transaction. The row keeps its confirmed quantity (so a
    later un-tick gives back the right amount), and `applyStockArrival`
    runs on the re-read item, recording the price only if `priceRecordedAt`
    is still null — against the row's *listed* quantity, the one the price
    was paid for, so correcting the quantity can't distort the unit price
    or raise a false price jump. A `perUnit` answer is first saved as the
    item's `ItemUnitConversion` for the row's canonical unit (an upsert, so
    a newer answer replaces an older one), only when the unit really needs
    one (not the item's own, not one the generic table converts). A row
    whose unit still doesn't convert is left waiting, untouched apart from
    the released claim, and returned in `uncounted`. "Not bought" is the
    same claim writing an un-tick instead (it goes back on the list,
    `priceRecordedAt` cleared). The answer is saved through
    `rememberItemUnitConversion` (`src/lib/inventory/item-units.ts`), the
    helper the cook dialog's "Remember" uses too.
    **Not counted** (an unlinked row): with no `link` it's put away with
    nothing to count, as before. With one it's linked first, in the same
    transaction, and its stock then arrives through the same
    `applyStockArrival` conversion path as any linked row: `existing`
    links it to that item (every target is checked against the household
    before the transaction, one foreign id fails the call, and the row's
    name is learned as an alias with `learnItemAlias`, so the next trip
    links it on its own); `new` creates the item with the list-created
    defaults (`listCreatedItemFields`: capitalised name, the row's unit, a
    non-zero threshold; category guessed by AUTO-2 before the transaction,
    a miss scheduled for the AI fallback after it). Two unlinked rows of
    the same name added in one call make one item and add up. A "Same as…"
    item counted in a unit the row's doesn't convert to comes back in
    `uncounted` already linked, so the refreshed sheet asks the unit
    question.
    **What's guaranteed**: a row's stock is counted at most once, however
    many members put away at once, and a row un-ticked meanwhile is
    skipped; the claim holds the row's lock until commit and receipt apply
    claims rows the same way, so a receipt and a put-away can't both record
    one line's price; two rows for one item add up. **Not guaranteed**: the
    inventory item is re-read and then written with an absolute quantity,
    like every stock change in the app, so an unrelated change to the same
    item committing in between (a − tap at that instant) can be
    overwritten. Any subset can be put away; the rest
    stay waiting, and the list isn't completed by this. Once nothing on
    the list is waiting, its undismissed reminder is dismissed.
  - *UI*: a "Put away (N)" button beside "Scan receipt" whenever N rows are
    waiting on a list that isn't archived (completed lists included — the
    end of a trip is when there's unpacking to do), and a "Not put away"
    tag on those rows once the list is completed (UX-81: mid-shop, with
    every cart row waiting, the tag would be on all of them, so an
    `ACTIVE` list shows none). It opens `PutAwayDialog`
    (`src/components/shopping/put-away-dialog.tsx`): one row per waiting
    item, pre-filled with the list quantity, each with Put away / Later /
    Didn't get it, and — for linked items — quantity, best-before and
    location (the item's current location as placeholder, blank = leave
    it). Rows open collapsed to one line (name, quantity, price) with an
    "Edit" button that reveals the choice and the stock fields (UX-81), so
    a 15-item trip is a short list to confirm rather than 15 forms; a row
    set to Later or Didn't get it says so on its collapsed line. A row
    whose unit doesn't convert into its item's (the list page works this
    out from the household's conversions as `stockUnit`) shows one question
    under it even while collapsed, because it can't be put away without the
    answer: "1 pack of minced beef is how many g?", a decimal field with
    the item's unit beside it, and "Asked once. It's saved for minced
    beef." Confirming without an answer says what's missing; Later skips
    the row. If the server still finds such a row the page didn't know
    about, the rest are put away and the sheet stays open with the
    refreshed rows asking. An unlinked row says "Not counted: it isn't in
    your pantry yet." under it, collapsed or not, with a radio group: Don't
    count (the default) / Add to pantry / Same as… (hidden when the
    household has no items). Same as… opens an item picker with the shared
    resolver's one clear guess for the row's name pre-picked (a learned
    alias or a fuzzy hit, never applied without the tap) and listed first;
    confirming with Same as… but nothing picked says so. Either choice
    makes the row's stock fields apply, and its stock arrives with the same
    confirm. "Set for all…" (shown with two or more rows) reveals one
    best-before date and one location that fill every row with no value of
    its own, or still the previous "for all" value, so a date typed for one
    row always wins. A blank location means "keep the item's own", so the
    location only fills rows whose item has none: a "Pantry" for the rest
    never silently moves an item that lives in the freezer. A row with a
    location says so even collapsed ("· to Pantry"). "Put everything away" (UX-81) sends no answers,
    so it leaves those rows waiting, still finishes the list, and shows the
    same "wasn't counted" toast, whose action opens the sheet. "Put away
    all" confirms. `?putAway=1` on the list URL opens it
    straight away (the reminder links there). The client watches the
    parameter rather than reading it once on mount, so tapping the bell
    while the list is already open works, and closing the dialog strips
    the parameter so the next tap is a change again.
  - *Finishing a trip*: `completeShoppingListAction` never touches
    inventory, including rows still waiting — booking stock nobody
    confirmed at the list's quantities is exactly what this feature exists
    to avoid. Instead "Done shopping" and the ⋯ menu's "Complete list" open
    the dialog in finishing mode whenever rows are waiting: "Put away &
    finish" or "Finish, put away later". Both complete the list in one step
    (UX-80): no second "Complete this list?" sheet follows, even with
    unticked rows (including ones just marked "Didn't get it"). While any
    would be left behind, the sheet carries a "Move N unbought items to
    {list}" checkbox, on by default (see "Carrying unbought items over"
    below). Finishing later doesn't lose
    anything: the rows stay ticked on the completed list, still count as
    incoming, and the button and reminder still find them there.
  - *After the trip (UX-81)*: a `COMPLETED` list with nothing left to put
    away shows a "Trip complete" card above its read-only rows with the
    same summary line and two ways on. "Start next list" opens the
    household's active default list when it isn't this one (where unbought
    rows were carried), and otherwise creates a fresh dated list
    (`createShoppingListAction`); "Back to lists" returns to the overview.
    Covered by `e2e/shopping-trip-end.spec.ts`.
  - *Incoming stock* (`src/lib/incoming-stock.ts`, pure half unit-tested):
    a ticked, linked, not-put-away row on an `ACTIVE` or `COMPLETED` list
    is stock on its way home. Everything that reacts to a low count treats
    home + incoming as covered: AUTO-8's auto-add, "Add low-stock items"
    (`generateFromLowStockAction`) and the OUT_OF_STOCK alert
    (`recordOutOfStockTransition`) — so milk in the cart isn't re-listed or
    alerted on. The stock badge, status filter and dashboard counts stay on
    the real count (it isn't home yet); the inventory page shows a muted
    "+N on the way" hint beside the badge instead. A row is dated by
    `incomingSince`: its tick, else when a receipt priced it
    (`priceRecordedAt`), else its list's completion. It stops counting
    `INCOMING_MAX_AGE_DAYS` (7) after that, and a row with no date at all
    doesn't count (every path that leaves a row waiting dates it, so the
    safe failure for stray data is to let the low-stock logic act): a trip nobody put away within a week was put
    away without telling the app, and counting it forever would silently
    stop that item from ever being auto-added again. It can still be put
    away from the dialog.
  - *Reminder*: see "Notification center" → Put away your shopping.
- **Rename, and start from a template or a past list (UX-85)** — a list is
  renamed from "Rename" in its `⋯` menu (any status) or by tapping its
  title (a pointer shortcut through `PageTitle`'s `onTap`; the menu item is
  the keyboard path), which opens `RenameListDialog`.
  `renameShoppingListAction` trims the name (1–120 characters), scopes the
  update to the household and leaves `isDefault` alone. The New list sheet
  has a "Start from" select (shown only when there is a template or a past
  list): a blank list, a saved template, or one of the 10 newest lists that
  have any rows (any status). A past list asks "Only what is still to buy"
  or "All items"; the default is the first, unless nothing on that list is
  left to buy (a finished trip), then "All items". With a template chosen,
  the empty name field's placeholder shows the template's name, which the
  list takes. `createShoppingListAction` reads `start` (`blank`,
  `template:<id>`, `list:<id>`) and `items` (`unbought`, `all`), looks the
  source up by household, and copies rows unticked through
  `resolveTemplateRows` (so inventory links are re-resolved), keeping each
  row's note. A typed name wins; otherwise a template gives its own name and
  a past list a dated default. An unknown source is an error, never a blank
  list.
- **List templates (GAP-4)** — a household can save any list's items as a
  reusable, named template ("BBQ", "Costco run") and stamp it out as a new
  list later. Deliberately separate from AUTO-8's default list: that one
  fills itself from low stock, while a template never changes on its own.
  - *Schema*: `ShoppingListTemplate` (`householdId`, `name`, `createdAt`;
    `@@unique([householdId, name])`, cascades with the household) and
    `ShoppingListTemplateItem` (`name`, `quantity`, `unit`, `position`, and
    an optional `inventoryItemId` with `onDelete: SetNull`). Prices and notes
    aren't stored: a price goes stale between uses and a note is usually
    about one trip.
  - *Saving*: "Save as template" in the list's `⋯` menu (any status with at
    least one item, since saving a finished trip is the common case) opens
    `SaveTemplateDialog`, prefilled with the list's name.
    `saveAsTemplateAction` snapshots every item, checked off or not,
    through `buildTemplateItems` (`src/lib/shopping/list-templates.ts`),
    which merges duplicate name + unit lines by summing quantities. A name
    already in use (case-insensitively) is refused rather than overwritten.
    The cap is `MAX_TEMPLATE_ITEMS` (300, the same as import/paste) and
    names are 1–120 characters, the same as a list name.
  - *Using*: the overview page lists templates alphabetically under
    "Templates" with an item count. "New list" calls
    `createListFromTemplateAction`, which creates a new `ACTIVE` list named
    after the template (never the default list) with all its items in one
    nested write, then opens it. `resolveTemplateRows` keeps a saved
    inventory link while that item still exists in the household. Any other
    row is re-linked by name through `createInventoryLinker`
    (`src/lib/shopping/inventory-link.ts`), the same confident-only link
    through the shared item resolver (exact, learned alias, size/plural
    fold; see "One item resolver" under "Ingredient → inventory linking")
    `importShoppingListItemsAction` uses, so a template behaves
    like re-pasting the list and needs no linking logic of its own. Like
    import, it never creates inventory items: an unmatched row stays
    unlinked for "Resolve mappings", and `completeShoppingListAction`'s
    find-or-create still covers it at the end. Estimated prices come from
    the linked item's `lastKnownPrice` (AUTO-4). The template row's button
    says "Use" (UX-85), so the page has one "New list" button only.
  - *Deleting*: undo over confirm. `deleteShoppingListTemplateAction`
    deletes immediately and returns a snapshot. The toast's Undo passes it
    to `restoreShoppingListTemplateAction`, which validates it with Zod
    like any client input and drops any `inventoryItemId` that isn't in the
    caller's household to `null`.
  - *Tenancy*: all four actions (`src/app/dashboard/shopping-list/template-actions.ts`,
    tested in `template-actions.test.ts`) take the household from
    `requireHousehold()` and look up every list or template id scoped to it.
- **Smart add line (AUTO-1)** — the primary way to add to an `ACTIVE`
  list: one always-visible input (`SmartAddBar`,
  `src/components/shopping/smart-add-bar.tsx`) between the header and the
  items, sticky to the top of the scroll area on phones (same treatment as
  the inventory search bar, except that it is fully opaque, field included,
  so rows scrolled under it never show through, UX-82). Typing `2 l mjölk, bröd, 6 ägg` and pressing
  Enter adds three rows; the text goes through the shared
  `parsePastedList` (via `parseSmartAddInput`), and a row with no typed
  unit takes its inventory item's usual unit rather than "pcs". The amount
  is read by the tokenizer recipe import uses too
  (`src/lib/quantity-parse.ts`), so the list understands the same inputs:
  a unit glued to the number (`500g minced beef`, `1,5dl grädde`), unicode
  fractions (`½ l cream`), Swedish and English units (`2 msk olja`,
  `2 tärningar buljong`), ranges (`2-3 lemons` → 3), an amount at the end
  (`milk 2l`, `mjölk 2 l`), `1 x 400g tin chopped tomatoes` (1 tin) and
  `a bag of apples` (1 bag). The list has no note field, so a pack size or
  a second `+ 1 tsk` measure is dropped rather than left in the name, where
  it would become part of a new pantry item's name. A number glued to a
  word that isn't a unit (`7up`) stays the name. The list reads the
  tokenizer's "shopping" vocabulary: unit words that also start a product
  (`port`, `pound(s)`, `cup(s)`, `tin(s)`, `stick(s)`, `head(s)`,
  `dash(es)`, `cube(s)`, `slice(s)`, `pinch(es)`) stay in the name, so `2
  cup noodles`, `1 pound cake`, `1 tin foil` and `2 port wine` are those
  products, not an amount of noodles or wine; only after a pack size (`2 x
  400g tins tomatoes`) is such a word the unit. Voice add's unit check uses
  the same vocabulary. One thousands group before a large metric unit
  (`kg`, `hg`, `l`, `dl`, `cl` and their spelled-out forms) is a Swedish
  decimal comma: `1,500 kg potatis` is 1.5 kg, while `1,000 g flour`,
  `1,500 ml` and `1,000,000 kg` keep the thousands reading. A comma
  inside brackets doesn't split (UX-88): `dishwasher tablets (lemon-free,
  120 st), paper towels` is two rows with the brackets intact (an unclosed
  bracket doesn't count, so a stray `(` can't swallow the line). Nor does
  a decimal comma (UX-200): a comma with a digit directly on both sides is
  part of the number, so `1,5 l mjölk, bröd` is two rows, 1.5 l of mjölk
  and bröd (the same rule applies to the Import list dialog and to the
  segment autocomplete reads). The row writes the amount in the viewer's
  locale, so it reads back as `mjölk × 1,5 l` in sv. The input
  clears as soon as it's submitted and keeps focus, so the next item can be
  typed straight away (it's put back if the add fails). Each added row
  highlights for ~2 s and scrolls into view if it was off-screen (the
  dashboard `main` has a matching phone `scroll-padding-bottom` so it isn't
  left behind `BottomNav`); a screen-reader live region announces the
  count. `ShoppingItemFormDialog` stays for editing a row and for the
  advanced add (barcode, explicit link/create).
  - **Autocomplete** for the segment being typed (after the last comma, with
    any count/unit in front parsed off, so `2 l mj` suggests for "mj" and
    keeps the "2 l"). `rankSmartAddSuggestions`
    (`src/lib/shopping/smart-add-suggestions.ts`, unit-tested) matches names
    containing the query (normalized) and orders them: an exact name
    first, then low/out-of-stock items, then previously bought items, then
    the rest of the inventory; within a tier a name that starts with the
    query beats one that only contains it, then the more recently bought,
    then the name. Items already pending on the list aren't suggested.
    Picking one (click, or arrow keys + Enter) commits it immediately,
    linked by id, in its usual unit unless one was typed. The data comes
    from the detail page's existing `inventoryItems` query, extended with
    quantity/threshold (→ `getStockStatus`) and the item's newest purchased
    `ShoppingListItem`. There's no `purchasedAt`, so that row's `createdAt`
    stands in for "last bought". That row is one raw `DISTINCT ON
    ("inventoryItemId")` query (Prisma's own `distinct` dedupes in memory,
    which would fetch every purchased row the household ever had).
  - **Last bought amount (GAP-83)** — the amount a pick adds
    (`smartAddSuggestionAmount`, unit-tested with `rowsForSuggestion`):
    a count/unit typed in front always wins, an explicit `1` included;
    with nothing typed, the quantity of that newest purchased row, as
    long as its unit is still the item's usual unit (else 1, as a
    different unit would be the wrong amount). So a household that always
    buys 12 eggs gets 12 by typing "äg" and picking. Each suggestion shows
    the amount it will add ("12 pcs", `smartAdd.suggestionAmount`) before
    it's picked, and the row stays editable afterwards.
  - **Commit path**: one batch Server Action,
    `smartAddShoppingListItemsAction(listId, rows)`
    (`src/app/dashboard/shopping-list/smart-add-actions.ts`), up to 50 rows,
    `ACTIVE` list only. Unlike the paste import, every row ends up linked:
    a picked suggestion's id (ignored unless it's this household's), else
    the shared item resolver's pick (`createSmartAddMatcher` over
    `createItemResolver`, see "One item resolver" under "Ingredient →
    inventory linking"): an exact normalized name, else the household's
    learned alias for it (MATCH-5, tracked aliases only), else a size or
    plural fold (words with a digit don't count, so "mjölk" converges on
    "Mjölk 3%" but "milk" never becomes "Milk chocolate"; "eggs" → "Egg"),
    else a lone fuzzy hit scoring ≥ 0.8. An exact name, an alias and a
    size fold link silently; a plural fold (which over-generates: "cream"
    folds onto "Creamer") or a fuzzy hit is linked as a
    visible guess: the action returns it in `guessedLinks` and the bar
    toasts "Linked mjöl to Mjölk, a best guess" with **Change**
    (`smartAdd.guessedLink*`), which unlinks the new row so its "Match
    item" chip asks. A tie at any step creates rather than guesses.
    Otherwise a new `InventoryItem` is created (quantity 0, category from
    AUTO-2's `createCategoryResolver`), shared by any repeat of the same
    name in the batch. It starts whole (`listCreatedItemFields`,
    `src/lib/shopping/list-created-item.ts`, unit-tested): the row's unit,
    the name with its first letter capitalised and the rest as typed
    ("bananas" → "Bananas"; the list row keeps what was typed), and a
    non-zero `lowStockThreshold` so it can read low and come back onto the
    list: 1 for a count, half the row's amount for a weight or volume
    ("500 g" warns at 250 g, so the purchase itself reads in stock), 1 for
    an unknown unit. "Resolve mappings"' "create new" and the edit dialog's
    "Create new" (`createInventoryItemFromShoppingListItemAction`) use the
    same fields; before, all three wrote threshold 0 and the last two
    dropped the unit to "pcs". The whole-word step runs before the bigram score
    because bigrams can't tell a size suffix from a different word: "Mjöl"
    (flour) scores higher against "mjölk" than "Mjölk 3%" does. Known gap:
    with *only* "Mjölk" in the pantry, "mjöl" still links to it by score.
    The autocomplete (which shows "Mjölk" while typing) and the row's edit
    dialog ("Change" link) are the ways out.
  - **Top up, not duplicate**: a row whose item is already pending on the
    list (the oldest such row) adds its amount to that row: "2 l milk" with
    "milk × 1 l" pending leaves one "milk × 3 l" row and a toast "Topped up
    Milk: 1 l → 3 l" (`smartAdd.toppedUp`/`toppedUpItem`). A row with no
    typed unit is in the pending row's unit; otherwise the amounts are
    summed when the units are the same or convert (`convertForItem`, so
    the item's saved conversions count when the row is in the item's own
    unit), and an estimate already on the row scales with the amount. The
    row is re-read inside the transaction and written only while it's still
    pending at that amount, so a row ticked off meanwhile isn't bumped and
    the estimate scales from the same amount the quantity is added to. A
    repeat earlier in the same batch is added to the row being created the
    same way. A fuzzy *guess* never tops anything up (a top-up toast says
    nothing about the guess): it gets its own row, reported with "a best
    guess · Change", and later repeats don't merge into it. Only when the units don't
    convert ("2 pcs" against a row in litres) is the row skipped and named
    in an "already on the list" toast, as before. Smart add is an explicit
    add, so it sums; "Add missing" raises instead (see "Meal-plan →
    shopping-list bridge").
  - **Voice add (AUTO-12)** — a mic button beside the scan button, using
    the browser's Web Speech API (`useSpeechRecognition`,
    `src/components/shopping/use-speech-recognition.ts`). No schema
    change and nothing new stored in the browser.
    - **Feature-detected**: `SpeechRecognition` / `webkitSpeechRecognition`
      checked through `useSyncExternalStore` (false on the server, so no
      hydration mismatch). Where there's no recognizer (Firefox, many
      installed iOS PWAs) the button isn't rendered at all — voice is a
      bonus, never the only way to add something.
    - **Language** is the server-resolved UI locale (`getLocale()`: saved
      account preference first, then the cookie), passed down as a prop
      rather than read from the cookie on the client — the cookie is only
      set by the locale switcher, so it can be missing on a new device:
      `sv` → `sv-SE`, `en` → `en-US` (`speechRecognitionLang`). The same
      locale picks the normalization rules below.
    - **One phrase per tap** (`continuous = false`, interim results on):
      the running transcript shows in the input as it's heard (autocomplete
      dropdown suppressed meanwhile), the mic turns into a stop button, and
      when the speaker pauses the final transcript is normalized and
      committed exactly as if typed and Enter pressed —
      `parseSmartAddInput` → `smartAddShoppingListItemsAction`, same
      dedupe, same highlight/announcement, text put back in the input if
      the add fails. Tapping stop commits whatever was already heard. A
      denied mic, no speech, or any other recognizer error clears the input
      and shows a toast (`shoppingList.smartAdd.voice*`).
    - **`normalizeVoiceTranscript`** (`src/lib/shopping/voice-transcript.ts`,
      unit-tested) turns speech into what the typed-text parser expects,
      per locale: items split on commas and on "and"/"och" (so "salt och
      peppar" becomes two rows — rarer than "milk and eggs", and easy to
      fix); number words to digits (1–99 incl. "twenty four",
      "twenty-four", "tjugofyra"; "a"/"an" and "en"/"ett" as 1; "a dozen"/
      "ett dussin" as 12) — but only at the start of an item or right
      before a unit, so a number inside a name is left alone; spoken units
      to the parser's abbreviations ("liters"/"liter" → l, "kilo" → kg,
      "hekto" → hg, "gram" → g, "stycken" → st, …) with a following
      "of"/"av" dropped. So "two liters of milk and eggs" → `2 l milk,
      eggs`, "två liter mjölk och sex ägg" → `2 l mjölk, 6 ägg`. English
      number words aren't read in Swedish, or vice versa.
    - **Privacy**: Squirrel never receives audio, only the text. The
      privacy page's "Third parties" section says that some browsers
      (Chrome, Edge, Safari) send the recording to their vendor's servers
      for recognition, and that nothing is recorded until the button is
      tapped.
- `PriceHistory` — feeds the cost analyzer (Budget → Insights) and GAP-9's
  price-jump alerts. `price` is what the whole purchased line cost; as of
  GAP-9 each row also carries that line's `quantity` and `unit` so prices
  can be compared per unit (null on older rows). See "Notification center"
  → Price jump.
- **Share link** (`ShoppingListShareLink`) — lets a household member hand a
  single `ShoppingList` to someone outside the household (a roommate not on
  the account, a partner picking up the shop) without inviting them as a
  full household member. Three product decisions drive the shape, all made
  up front rather than left to be re-litigated:
  - **Permissions**: a visitor holding the link can both **view the list and
    check off items** — not view-only. Checking off an item via the link
    runs the exact same side effects `togglePurchasedAction` has for a
    signed-in member (increments/decrements the linked `InventoryItem`'s
    quantity, `recordOutOfStockTransition`, `PriceHistory` on marking
    purchased) — see `toggleItemViaShareTokenAction` below.
  - **Access**: **no login required at all** — the token is the sole
    credential, the same frictionless model `Invitation`/`/join/[token]`
    already uses for household invites. Unlike `Invitation`, there's no
    `expiresAt`.
  - **Expiry**: **manual revoke only**, by any household member (member-,
    not owner-, scoped — same convention as `deleteShoppingListAction`), via
    `revokedAt`. `revokedAt: null` means active; there's no background job
    or time-based expiry at all.

  - **The share page (UX-63)** gives the person in the shop the member
    view's aids: the brand badge (linking to `/`), the list name with
    "Shared by {household}" (the household's name is all it reveals),
    pending rows grouped by aisle in the household's store order (AUTO-9;
    `getShoppingListByShareToken` returns each row's linked item's category
    and the household's order), a progress ring with "n of m", and an All
    done card once every row is ticked. A neutral one-line banner replaces
    the old warning ("Ticking an item here updates the list for everyone who
    shares it"), long names wrap in full instead of clamping to a tooltip,
    and a footer note links to `/`. No dock.

  Schema: `id`, `shoppingListId` (`onDelete: Cascade`), `token`
  (`String @unique`, generated with `randomUUID()` the same way
  `Invitation`/password-reset/email-verification tokens are), `createdAt`,
  `revokedAt`. A list can accumulate more than one row over its lifetime
  (each revoke-then-reshare mints a fresh token), but
  `createShareLinkAction` reuses an existing active link instead of piling
  up duplicates for repeat clicks.

  Actions live in two places, split by trust boundary:
  - `src/app/dashboard/shopping-list/share-actions.ts` —
    `createShareLinkAction`/`revokeShareLinkAction`, both `requireHousehold`-
    scoped exactly like the rest of this feature. `createShareLinkAction`
    builds the full share URL server-side from `APP_URL` (falling back to
    request headers only in local dev with `APP_URL` unset) — the same
    header-spoofing trust boundary the shared `absoluteAppUrl`
    (`src/lib/app-url.ts`, also used by the invite, verification, reset and
    calendar-feed links) already guards against, applied here too.
  - `src/app/share/shopping-list/actions.ts` — `getShoppingListByShareToken`
    and `toggleItemViaShareTokenAction`, which take **no session at all**.
    **The critical security boundary**: `toggleItemViaShareTokenAction`
    doesn't just check the token is active — it re-derives the
    `shoppingListId` from the token first and scopes the `shoppingListItem`
    lookup to `{ id: itemId, shoppingListId }`, so a client can't pair a
    valid, active token for list A with an `itemId` belonging to list B
    (their own, a different household's, or guessed) to toggle an item they
    were never granted access to. A lookup miss (unknown token, revoked
    token, or a real item from the wrong list) all resolve to the same
    generic "not found"/"invalid or revoked" errors — nothing here
    distinguishes *why* a token or pairing failed.
    **Rate limit (SEC-13)**: both are throttled per token with
    `checkRateLimit`, 120 an hour each, the same constants and the same
    reason as the calendar feed (a leaked or guessed link mustn't become a
    cheap way to hammer the database or churn inventory stock). Reads
    (`share-list:<token>`) and toggles (`share-list-toggle:<token>`) have
    separate buckets, because every toggle's `revalidatePath` re-renders
    the page and so costs a read too; one shared bucket would halve how many
    items a shopper can tick in an hour. Over the cap, the read returns
    `null` (the page shows its one "not found or revoked" state) and the
    toggle returns a "too many changes" error, both before any database
    lookup.

  UI: `/dashboard/shopping-list/[id]`'s `ShoppingListClient` renders a
  "Share" button (`ShareListButton`, mirroring `InviteButton`'s show-
  link/copy-button/revoke UX) only while the list is `ACTIVE` — sharing a
  `COMPLETED`/`ARCHIVED` list to let a visitor check off items has no real
  use once the list is done. Revoke goes through a `ConfirmDialog`
  announced as an `alertdialog` (UX-201: it cuts off anyone shopping from
  the link right now, and sharing again mints a new token, so it can't be
  undone); a failed revoke toasts and leaves the confirmation open to
  retry. Each open that has to create a link clears the previous open's
  create error first, so a stale red error never sits beside a working
  link. The public page itself,
  `/share/shopping-list/[token]` (top-level, deliberately **not** under
  `/dashboard` so `src/proxy.ts`'s session gate — which only matches
  `/dashboard/*` — never touches it), is a minimal standalone Card with no
  dashboard chrome, the same shape `/join/[token]` uses for its own
  unauthenticated visitors. An unknown or revoked token renders a clear
  "link not found" message rather than a crash or generic 404.

**Meal planning** (built — see "Meal planning" below)
- `Recipe` + `RecipeIngredient` (ingredients optionally link to
  `InventoryItem`), `MealPlan` + `MealPlanEntry`.
- `PreparedBatch` (GAP-49 meal prep, built — see "Meal prep (GAP-49)"
  under "Meal planning"): a household's batch-cooked recipe with
  `totalPortions`/`remainingPortions`, optional `cookedByMember` and
  `expiryDate`. Recorded by a prep session or by a cook's "Portions left
  over" (GAP-8). A `MealPlanEntry` can draw portions from one via
  `preparedBatchId` + `preparedPortionsUsed` (0 when it draws none).
  Deleting the recipe deletes its batches (unlinking their entries
  first); deleting a batch only unlinks the entries, and a departing member leaves the batch unattributed.

**Budgeting** (built)
- `BudgetCategory` (`name`, `type` — `INCOME`/`EXPENSE`) and `Transaction`
  (`amount`, `categoryId`, `date`, `description`, `isRecurring` +
  `recurrenceFrequency`). UI lives at `/dashboard/budget`
  (`src/app/dashboard/budget/page.tsx`, a Server Component that fetches and
  aggregates, composing Client Components from `src/components/budget/` —
  same split as the household page), with actions split by concern
  (MAINT-110, as MAINT-3 did for the shopping list), each with a colocated
  `*.test.ts`: `category-actions.ts` (create, starter set, update, delete),
  `transaction-actions.ts` (create, update, delete, the split parsing, and
  the shared expense logged from Personal Budget), `recurring-actions.ts`
  (recurring items, their period acknowledgements and one-click logging),
  `settlement-actions.ts` (record and delete a "Clear debt" repayment) and
  the existing `planned-expense-actions.ts`. What more than one of them
  needs (`revalidateBudgetPages`, `assertNoDuplicateTemplatePeriod`, the
  `ParsedSplit` type) lives in the plain module `action-helpers.ts`, since
  every export of a `"use server"` file is a client-callable endpoint.
  There is no `actions.ts` barrel: callers import from the file that owns
  the action.
- **Categories**: managed from a card on the budget page (`CategoryManager`)
  — add (name + income/expense type) and delete. `Transaction.type` is
  **not** a separately user-chosen field even though the schema has one on
  both models: `createTransactionAction`/`updateTransactionAction` always
  set it from the selected category's `type` server-side, so a transaction
  can never disagree with its own category about whether it's income or an
  expense. A category can't be deleted while any `Transaction` still
  references it (`deleteCategoryAction` checks `_count.transactions` and
  returns an error instead) — `Transaction.categoryId` is a required
  relation with no `onDelete` cascade/set-null in the schema, so an
  unguarded delete would otherwise fail at the database level with a
  confusing FK error; this way the user gets a clear message instead.
- **Monthly spending limits (GAP-12)**: an expense category can carry an
  optional `monthlyLimit Float?` (on both `BudgetCategory` and
  `PersonalBudgetCategory`, since `CategoryManager` and `PeriodSummary`
  serve both budgets; migration `20260925124156_budget_category_monthly_limit`).
  It's set from `CategoryManager`'s add and edit dialogs ("Monthly limit
  (optional)", shown only for expense categories) and parsed by
  `monthlyLimitField` in `src/lib/budget-category-limit.ts`: empty means no
  limit (and clears one on edit), anything else must be a positive number.
  Income and savings categories always store null (`limitForType`, decided
  from the stored type on edit, not from the form). In `PeriodSummary`'s
  "Expenses by category" card a capped row draws its bar against its own
  limit (`limitProgress`: fill %, clamped at 100) and reads "spent / limit";
  past 100% the bar and figure turn `text-destructive`/`bg-destructive` with
  an "X over" note. UX-115: bars are never coloured per category (chart
  colours are for marks, not status): every bar is neutral
  (`bg-muted-foreground`), `warning` with "Almost at limit" from 90% of the
  limit (`LimitProgress.near`) and `destructive` over it; only the row's
  sparkline keeps its category hue. Capped categories with nothing spent yet this month are
  still listed at 0 (`withCategoryLimits`, applied by each page). Uncapped
  rows keep the old proportional bar. Purely visual, in keeping with the
  app's "suggest, don't gate" stance on money: nothing blocks a transaction
  and no notification fires. A read-only view of another household's budget
  (PR #27) shows that household's limits the same way, with the edit
  controls disabled like the rest of the Manage tab.
- **Budget category rollover (GAP-21)**: envelope-style carryover on top of
  a monthly limit. `rolloverEnabled Boolean @default(false)` sits on both
  `BudgetCategory` and `PersonalBudgetCategory` (migration
  `20260925140300_budget_category_rollover`), set by a "Roll unspent budget
  over" checkbox under the limit field in `CategoryManager`'s add and edit
  dialogs. The checkbox is disabled (with a "set a monthly limit" hint) while
  the limit field is empty, and the category actions store it through
  `rolloverEnabledField`/`rolloverForLimit` (`src/lib/budget-category-limit.ts`),
  which force it off whenever the stored limit is null, so clearing a limit
  or picking an income/savings type also clears rollover. The maths lives in
  the dependency-free `src/lib/budget-rollover-calc.ts`:
  `computeCategoryRollover` walks the months before the viewed one, adding
  each month's (limit − spent) to a running balance that's clamped at 0
  after every month (`carryForward`). Overspending eats into what was saved
  up but never creates a debt the next month has to dig out of, which is the
  forgiving half of YNAB-style envelopes, in keeping with "suggest, don't
  gate". A month with no spending carries its whole limit, and one that refunds
  took below zero carries more than that (GAP-90). **Where it
  starts** (`rolloverStartMonth`): the later of the category's `createdAt`
  month (no envelope existed before it, so backdated spending in a new
  category can't pad or eat into a phantom allowance) and **January of the
  viewed month's year** (the envelope starts fresh each calendar year). The
  yearly reset keeps it cheap and consistent: the carry needs at most the 11
  months before the viewed one, which the household page already has in its
  12-month `recurringLookbackTransactions` window and the personal page in
  its loader's 12-month `lookbackTransactions` window, so rollover adds no
  query. Within a
  year carried(M+1) = max(0, carried(M) + limit − spent(M)) always holds,
  which a rolling 12-month window wouldn't guarantee. There's no limit
  history and no record of when rollover was switched on, so the *current*
  limit is applied to every month in the window. Changing the limit, or
  turning rollover on mid-year, re-evaluates the year so far, but never
  reaches into the previous year. Each page wraps its expense rows in
  `withCategoryRollover(withCategoryLimits(…))`, which attaches `carried` to
  rollover-enabled rows only (the personal page's `shared:` mirror rows never
  match). `CategoryBreakdown` then draws the bar, the "spent / X" figure and
  the "X over" note against limit + carried and adds an "incl. X carried over"
  line under the bar when anything was carried. Like the limit itself it's
  purely visual for the totals, but not for safe to spend: the carried amount
  is part of the envelope that safe to spend holds back (UX-138, see "Safe to
  spend").
- **Savings goals (GAP-22)**: a savings category can carry an optional
  target amount and date, the way YNAB's and Qapital's goals do.
  `goalAmount Float?` and `goalDate DateTime?` sit on both `BudgetCategory`
  and `PersonalBudgetCategory` (migration `20260925220624_savings_goals`).
  The personal budget got it too because `CategoryManager`, `BudgetTabs` and
  the category actions are already shared, so it cost nothing extra. They're
  set from "Savings goal (optional)" and "Reach it by (optional)" fields in
  `CategoryManager`'s add and edit dialogs, shown only for savings
  categories. The fields are parsed by `goalAmountField` (empty means no goal
  and clears one on edit; otherwise it must be a positive number) and
  `goalDateField` (a `YYYY-MM-DD` date input value stored as UTC midnight of
  that day, like a transaction's date; impossible dates such as 2026-02-31
  are rejected, past dates are accepted so an unrelated rename still saves)
  in `src/lib/savings-goal-calc.ts`. `goalForType` enforces the rule
  server-side: anything but a `SAVINGS` category stores null for both, and
  on edit that's decided from the stored type rather than the form. A
  category's type can't be changed after creation, so a goal can't outlive
  a type change. A date sent without an amount is dropped too.
  `computeSavingsGoalProgress` turns (saved so far, goal amount, goal date,
  today) into a status (`reached`, `noDate`, `inProgress` or `datePassed`),
  a progress percentage (clamped to 100 for the bar) and, while in progress,
  the monthly pace: what's left divided by the calendar months from this one
  through the goal's month, inclusive. A goal dated later this month
  therefore asks for the whole remainder, never a division by zero. "Saved
  so far" is the category's **all-time** `SAVINGS` total, floored at 0. The
  household page sums it with one `transaction.groupBy`, and the personal
  page with one `personalTransaction.groupBy` (PERF-2). A
  `SavingsGoals` card on the Overview tab (under Safe to spend, and only when
  some savings category has a goal) shows each goal as "saved / goal", a bar
  in the calm savings colour and a line such as "Save ~X/month to reach this
  by {date}". It doesn't follow the month navigator, since a goal is a
  running total measured as of today. It's informational only, in keeping
  with the Guardrails on money: there's no notification, no red or warning
  state (a passed date is simply stated), no streaks, and it never blocks
  or affects a transaction, safe to spend or any total.
- **Shopping expense category**: `resolveShoppingExpenseCategory(tx,
  householdId)`, exported from the plain server module
  `src/lib/budget-groceries-category.ts` (not a `"use server"` file, where
  it would be a client-callable endpoint taking a household id — see
  MAINT-2 below), picks the category the shopping-list → budget expense
  link logs to. It returns `Household.shoppingExpenseCategory` when that is
  set, still an `EXPENSE` category and in this household. Otherwise it finds
  the household's `"Groceries"` `EXPENSE` category (case-insensitive name
  match) or creates it, and **stores its id as the household's pick**, so
  later trips look it up by id: renaming "Groceries" to "Mat" keeps the
  link instead of a second "Groceries" appearing on the next trip. It runs
  on the caller's transaction client. The fallback name
  (`GROCERIES_CATEGORY_NAME`) is module-private; callers read
  `category.name`. Like every helper that takes a `householdId`, it trusts its
  `householdId` argument and does no auth check of its own; every caller
  must resolve that id from its own `requireHousehold()` call first, never
  from client input.
- **Choosing the category**: a "Shopping in the budget" card on the
  Household page (`ShoppingExpenseSetting`,
  `src/components/household/shopping-expense-setting.tsx`) lists the
  household's expense categories and saves on change via
  `setShoppingExpenseCategoryAction(categoryId | null)` in
  `src/lib/actions/household.ts`. Open to every member (budget categories
  aren't role-gated either). The action looks the id up scoped to the
  session's household and `type: "EXPENSE"` and refuses anything else;
  `null` goes back to the automatic "Groceries". That automatic option only
  shows while nothing is picked, since the first priced trip pins a real
  category. The column is `onDelete: SetNull`, so deleting the picked
  category (only possible once it has no transactions) falls back too.
- **Transactions**: `TransactionList` shows date, category (badge tinted
  `text-success`/`text-destructive` for income/expense — the same two
  tokens the summary and amounts use, so the income/expense meaning stays
  visually consistent everywhere on the page), description, and a signed,
  colored amount, with edit/delete per row. Add/edit share one
  `TransactionDialog` component (amount, category chips, date,
  description, and a recurring toggle) — editing reuses the same dialog
  with the row's data as `defaultValue`s rather than a second form.
  - **Log an expense in three taps (UX-109, DESIGN.md M4/M5)**: a new
    transaction opens on **Amount**, focused with the decimal keypad even
    on a touch open (`DialogContent focusOnTouch`, the one opt-out from
    UX-34's keyboard-down rule: the sheet exists to type that number).
    **Category** is a radio group of chips (`min-h-11` targets, native
    `required`), not a combobox: grouped Expenses, then Savings, then
    Income (`groupCategoriesForLogging` in `src/lib/recent-categories.ts`),
    with the categories most recently logged (by `createdAt`, not by
    transaction date; the latest 30 rows, at most 5 categories) on top of
    their group. A new transaction starts on the Transactions tab's
    `?category=` filter when that tab is open, else on the last-used
    category (`defaultLoggingCategoryId`); a stale or foreign id is
    ignored. Saving shows "Added 129 kr to Restaurang & café" with
    **Undo**, which deletes exactly the created row: the create actions
    return `{ createdId }` and `BudgetTabs` injects the delete action. A
    log from a recurring template or planned bill keeps its own toast.
    Same on the household and personal budgets. Covered by
    `e2e/log-expense-fast.spec.ts` and `recent-categories.test.ts`.
  - **Several in a row (GAP-118)**: a new transaction on either budget also
    has "Save & add another", as Add item does. After a save the sheet stays
    open with the same date and category, and the amount, description, refund
    and Repeats switches and any split are cleared, with focus back on
    Amount. The toast above says what was saved, and its Undo works with the
    sheet still open. A failed save keeps everything typed. Enter in a field
    is still the plain save, which closes. Not offered on an edit, on a
    payment for a recurring item, planned bill or planned income, or while
    "Split with household" is on. Covered by
    `e2e/add-another-transaction.spec.ts`.
- **Recurring transactions**: `isRecurring` + `recurrenceFrequency`
  (`WEEKLY`/`MONTHLY`/`QUARTERLY`/`YEARLY`) on `Transaction` itself are metadata and
  display only — checking "this repeats" on a transaction marks it and
  shows a "Recurring" badge with its frequency in the list. Nothing about
  a single `Transaction` row auto-generates a future one; the flag just
  documents that a logged transaction is one of an expected repeat (e.g.
  rent, a subscription) for the household's own reference.
  UX-113: a *new* transaction no longer offers "This repeats" (household
  and Personal Budget share `TransactionDialog`). The flag only fed the
  fallback estimate below, so ticking it created no recurring item and
  moved Safe to spend with nothing under Recurring items or "Due this
  period" to explain it. A repeating bill is added as a recurring item
  (Manage), which is listed, due and counted by name. The checkbox stays
  only for a payment logged from a recurring item and for an existing
  transaction already flagged, so it can be cleared. Covered by
  `e2e/transaction-repeats.spec.ts`. (UX-179 later added a separate
  "Repeats" switch that does create an item; see "Repeats switch".)
- **Recurring budget templates** (a separate, later-added system — see
  `RecurringTemplate`/`RecurringTemplateAck` in `prisma/schema.prisma`,
  the pure `src/app/dashboard/budget/recurring-template-calc.ts`, and
  `RecurringTemplatesPanel`/`DueRecurringWidget` in
  `src/components/budget/`): a standing expectation ("Rent", "Netflix" — an
  amount, category, and `WEEKLY`/`MONTHLY`/`QUARTERLY`/`YEARLY` frequency, with an
  optional display-only `dayOfMonth` hint) that's checked off every period
  independently of any single `Transaction`. For the current period,
  `computeTemplateStatuses` derives one of three statuses per active
  template: `"posted"` (a `Transaction` was logged with this template's
  id, via `Transaction.recurringTemplateId`), `"acknowledged"` (marked
  accounted-for with no transaction — e.g. a bill on autopay this app
  doesn't otherwise track — via a `RecurringTemplateAck` row keyed by
  template + a stable per-frequency period string, which makes
  acknowledging idempotent), or `"due"` (neither yet) — "current period"
  meaning whichever month is selected via the Budget page's month
  navigation (see "Month navigation" below), not necessarily today's.
  `computeTemplateStatuses` needs to see transactions outside that month
  too (a YEARLY template's whole calendar year, to tell whether it's
  already been paid), so `src/app/dashboard/budget/page.tsx` feeds it a
  trailing 12-month lookback window (on to the end of the month's quarter,
  see "Every 3 months" below) rather than just the selected month —
  see "Safe to spend" below, which shares the same window for the same
  reason. `DueRecurringWidget`
  surfaces everything `"due"` in an always-visible strip above the Budget
  page's tabs; the full `RecurringTemplatesPanel` groups templates by all
  three statuses and also handles add/edit/pause (`active: false`, which
  keeps history but stops a template counting as due)/delete. This is
  still not an auto-generating scheduler — nothing ever creates a
  `Transaction` on its own — but it is a genuine per-period due/posted/
  acknowledged tracker, meaningfully more than the display-only
  `isRecurring` flag above. Logging a template twice in one period is
  rejected at write time (`assertNoDuplicateTemplatePeriod`, and its
  personal-budget twin): the check reads only the transactions inside
  the period's `[start, end)` range (`getPeriodBounds`), so its cost
  doesn't grow with a template's history. Mirrored for the separate, user-scoped personal
  budget (`prisma/schema.prisma`'s `PersonalBudgetCategory`/
  `PersonalTransaction`) as `PersonalRecurringTemplate`/
  `PersonalRecurringTemplateAck` — not documented further here, as it isn't
  part of this file's original household-budgeting scope.
- **Every 3 months** (GAP-116, migration `quarterly_recurrence`, one value on
  the `RecurrenceFrequency` enum): a recurring item, and a transaction's
  "This repeats", can be `QUARTERLY` ("Every 3 months" / "Var tredje
  månad") on both budgets and in the assistant tools, for water, waste or
  insurance bills. A quarter is three *budget months*: the period key
  `"YYYY-Qn"` is the quarter of `periodKeyOf(date, startDay)`, and
  `getPeriodBounds` runs from the start of its first budget month to the end
  of its third (start day 1: the calendar quarter; start day 25: Q4 is 25 Sep
  to 24 Dec). It follows the start day, unlike `YEARLY`, because the pages
  read a status from the viewed period's first day. The item is Due at its
  full amount, in Safe to spend too, in every month of the quarter until it
  is logged or marked accounted for once, and counts as a third of its
  amount in the "Fixed income & costs" planned month. The transactions read
  for the statuses reach the end of the viewed month's quarter, so a bill
  paid in November isn't Due when looking back at October; for a shared bill
  on the Personal Budget that is its household's quarter. Household events
  share the enum but never offer or store the value (`toEventRecurrence` in
  `src/lib/household-events.ts`). Both dialogs' field is the shared
  `FrequencySelect`. Covered by `e2e/budget-quarterly-bill.spec.ts`.
- **Period summary**: `PeriodSummary` shows the selected calendar month —
  income, expense and savings totals and "Remaining after expenses and
  savings" (the same number as Safe to spend below, passed in as
  `remaining`; it replaced a plain income − expenses "Net" that ignored
  savings and anything still due, so the two cards used to disagree), plus a per-category breakdown for each with a
  proportional bar cycling through the existing `--chart-1..5` tokens (the
  "small rainbow ... for future charts" REQUIREMENTS already called out).
  All aggregation happens in the page's Server Component (grouping the
  month's transactions by `categoryId`); the summary components themselves
  are plain presentational functions, not Client Components, since nothing
  on them is interactive. It lives on the Insights tab only (it used to
  open Overview too, repeating Safe to spend's totals). Budget redesign
  (Oct 2026): it has no stat cards; its three breakdowns sit behind one
  Expenses / Income / Savings switch (`BreakdownSwitch`), expenses first,
  each titled with its total. Expense and savings
  totals are plain `foreground` (DESIGN.md Colour); income stays `success`
  and the remaining total keeps its status colour.
- **Month navigation**: the Budget page defaults to the current calendar
  month (`[monthStart, monthEnd)`, computed server-side from `new Date()`)
  but isn't stuck there — a `?month=YYYY-MM` search param (validated by
  `isMonthKey`/`parseMonthKey` in `src/lib/budget-date-utils.ts`, silently
  falling back to the current month for anything invalid or absent, the
  same graceful-fallback convention the page's `?household=` override
  uses) picks any other month. `MonthNavigator`
  (`src/components/budget/month-navigator.tsx`, shared with the personal
  budget) renders prev/next/"this month" as plain `<Link>`s that change
  the param — a full server-rendered navigation with no client state, so
  the selected month survives a refresh and is shareable as a URL. It is
  a thin wrapper over the shared `PeriodSwitcher`
  (`src/components/period-switcher.tsx`, UX-53), which the meal planner's
  week switcher uses too, so months and weeks share one placement, size
  and set of accessible names ("Previous month" / "Previous week", "Next
  …", "This month" / "This week"). It reads as
  `‹  October 2026  ›`: two 44 px arrow links flanking the month name
  set in `heading`. The arrows are `shrink-0` (UX-149) and sized in px,
  min width included (UX-221), so they stay 44 px at 200% text. The name
  wraps rather than truncating, so a 200% text size never puts the arrows
  on top of it. Above 150% text on a phone the planner's week bar also
  keeps its gaps, the label's icon and padding, and the ⋯ button in px, so
  arrows, week and ⋯ fit one row without overlapping. A "This month" link
  shows under the name only once you've paged away from the current month
  (the server passes its own month key as `currentMonthKey`, so render and
  hydration agree). Every link is built by `budgetHref`
  (`src/lib/budget-url.ts`) and keeps the open tab
  (`?tab=`), the category filter (`?category=`) and `?household=`, so
  paging months from Transactions stays on Transactions. `src/app/dashboard/
  budget/page.tsx` fetches `Transaction` rows bounded to the selected
  month's `[monthStart, monthEnd)` window (rather than the household's
  entire history — see SCALE-F, BACKLOG.md, for why an unbounded query
  here doesn't scale) for the transaction list and this section's totals;
  Safe to spend and the recurring-template status checks each read from
  their own wider trailing window instead (see those subsections) since
  they need to see further back than just the month on screen. The
  settle-up balances count every split bill and repayment the household
  has, since debts carry over until they're cleared, but load only the
  bills that aren't settled yet and repayments summed per pair (PERF-12) —
  see "Household expense splitting".
- **Viewing another household (`?household=`)**: "View in {household}
  Budget" links on shared rows in Personal Budget (F1) open
  `/dashboard/budget?month=…&household=<id>`, so the page shows the bill's
  actual household even when a different one is active.
  `resolveBudgetHouseholdView` (`src/lib/budget-household-view.ts`) only
  trusts the param when it names one of the signed-in user's own
  households (anything else falls back to the active household, like
  `?month=`), and keeps it on `MonthNavigator`'s links so paging months
  stays on that household. Every budget Server Action writes to
  `requireHousehold()`'s *active* household, so when the viewed household
  isn't the active one the page is **read-only**: `BudgetTabs` wraps every
  write control in a `<fieldset disabled>` (the tab bar and month
  navigation stay usable), the CSV export is hidden since it always
  exports the active household, and `ReadOnlyHouseholdBanner` explains why
  and offers "Switch to {household}". That calls `switchHouseholdAction`
  with a `returnTo` (only in-app `/dashboard` paths are honoured, never an
  open redirect), which re-checks membership, makes that household active
  and lands back on the same month, now writable.
- **Display currency (GAP-13)**: every on-screen amount goes through one
  formatter, `createMoneyFormat(locale, currencyCode)` in
  `src/lib/currency.ts` (locale-aware decimal separator, always 2
  decimals). The budget pages and Home's Safe to spend use it through
  `createBudgetMoneyFormat`, which can hide the figure (see "Hide amounts"). `Household.currencyCode` (`String?`, default null) picks the
  label:
  - **Unset**: the plain symbol-free number every amount used before
    GAP-13. Existing households stay here until the owner opts in, and a new
    household lands here only when no currency can be derived (below).
  - **New households get a default (UX-73)**: `signupAction` and
    `createHouseholdAction` set `currencyCode` from
    `defaultCurrencyForNewHousehold(locale, acceptLanguage)`
    (`src/lib/currency.ts`): a Swedish-language signup gets `SEK`;
    otherwise the region of the highest-ranked `Accept-Language` tag
    (`en-GB` GBP, `en-US` USD, `de-DE` EUR, ...) decides, and a missing
    region or one outside `SUPPORTED_CURRENCIES` (`en-CA`) stays unset
    rather than guessing a wrong "$". No schema change. The household
    budget's first-run card shows it as "Amounts show in" with a select
    (`OnboardingCurrency`, the same `setHouseholdCurrencyAction`, owner-only,
    disabled for others and in the read-only view), so a wrong guess is one
    tap to fix.
  - **Set**: `Intl.NumberFormat`'s `{ style: "currency", currency }`, so the
    locale places the symbol ("1 234,50 kr" in Swedish, "SEK 1,234.50" in
    English). An unrecognised stored code falls back to the plain format
    rather than throwing mid-render.
  - **Display only, never converted.** Amounts are plain `Float`s with no
    currency of their own; switching the setting relabels them and rewrites
    nothing. Receipt conversion keeps targeting `HOUSEHOLD_BASE_CURRENCY`
    (see "Currency conversion" under Receipt scanning), and GAP-9's
    price-spike thresholds stay in SEK. The Household page says so in an
    always-visible hint, since "switching to EUR converts my kronor" is
    the one misreading the setting must not invite.
  - **Where it's set**: `CurrencySetting`
    (`src/components/household/currency-setting.tsx`) on the Household
    page, a select of "No currency symbol" plus `SUPPORTED_CURRENCIES` (the
    receipt scanner's list, all two-decimal currencies), with names from
    `Intl.DisplayNames` in the viewer's language. It saves on change with
    `useOptimistic`. **Owner-only**, like the calendar feed: it relabels
    every amount every member sees. `setHouseholdCurrencyAction`
    (`src/lib/actions/household.ts`) re-checks the role, normalises and
    allow-lists the code (`parseHouseholdCurrency`), and revalidates the
    whole `/dashboard` layout. Contributors see the value read-only.
  - **Where it shows**: the household budget (Overview, Transactions,
    Manage, Fixed budget, Cost analyzer, balances, savings goals), shopping
    lists (row prices, the "left to spend" total and the completion toast)
    and recipe cost lines. In F1's read-only view the budget uses the
    *viewed* household's currency, not the active one's. The personal
    budget spans every household the user is in, so it has no single
    currency and stays symbol-free. CSV exports and the weekly digest email
    stay plain numbers (see "Data export (CSV)").

### Cost analyzer

A second tab on `/dashboard/budget` (`BudgetTabs`,
`src/components/budget/budget-tabs.tsx`) — a client-side pill-button tab
switch mirroring `MealPlanningView`'s "Planner"/"Recipes" pattern, not a new
route (`nav-items.ts` is untouched). The page's Server Component renders both
tab bodies once (the existing Overview content, and the new
`CostAnalyzer`) and passes them into `BudgetTabs` as props — Server
Components passed as children/props to a Client Component, per Next's own
Server/Client Components guide — with `hidden` (not conditional rendering)
toggling which one shows, so switching tabs is instant and doesn't re-fetch
anything.

**UX-114:** a cost card with nothing to show (no priced purchases, trends,
store comparison, list basket, stock, or expired items this or last month)
is not rendered; one muted line ("Price and pantry insights appear once you
scan receipts…") stands in for all of them. A card returns as soon as it has
data.

`CostAnalyzer` (`src/components/budget/cost-analyzer.tsx`) surfaces grocery
cost trends from `PriceHistory`, which is populated whenever a shopping list
item is marked purchased with an estimated price
(`togglePurchasedAction`, `src/app/dashboard/shopping-list/purchase-actions.ts`). Like
`PeriodSummary`, it's a plain presentational component — all aggregation
(grouping `PriceHistory` rows by month and by `inventoryItemId`) happens in
`loadPriceInsights` (`src/lib/budget/load-price-insights.ts`), scoped to the
household id it's given (through `inventoryItem: { householdId }`, since
`PriceHistory` itself has no `householdId` column). The page passes the
household it resolved, which in the read-only view isn't the active one, and
the assistant's `get_price_insights` tool passes the session's (GAP-107), so
both give the same figures.

**Prices are compared per unit (GAP-106).** `PriceHistory.price` is what the
whole purchased line cost, so one milk for 15 and later two for 30 used to
read as "+100%", and a store where you bought two packs lost to one that
sold you a single dearer pack. `unitPricesByItem`
(`src/lib/unit-price-calc.ts`, pure and unit-tested) now puts each item's
rows on a common footing before the trend, the cheapest store and the basket
are worked out:

- The unit of the item's newest usable row is the yardstick, and every price
  is divided by its quantity in that unit (500 g for 30 and 1 kg for 60 are
  the same price).
- A row with no price, quantity or unit, or whose unit doesn't convert into
  the yardstick, is left out. That includes every row from before GAP-9. The
  rules are the price-jump alert's own (`isValid` and `quantityIn` in
  `src/lib/price-spike.ts`), so the alert and the cards it links to count the
  same rows.
- Prices are shown with their unit, "SEK 15.00 / l", as in the item page's
  "Recent prices". Grams and millilitres are shown per kg and per l, since a
  price per gram would round to 0.06.

"Grocery spending over time" is about what was spent, so it keeps the line
totals. Nothing stored changed.

- **Spending over time**: a per-month total of every priced purchase,
  shown as a simple bar per month (most recent 12 months). No charting
  library is installed in this app (checked `package.json` before adding
  anything), so this is a hand-rolled CSS bar chart — the same
  proportional-`<div>`-bar technique `PeriodSummary`'s category breakdown
  already uses — rather than a new dependency.
- **Window (PERF-12)**: the analyzer reads only the trailing 12 calendar
  months of `PriceHistory` (this month and the 11 before,
  `PRICE_HISTORY_WINDOW_MONTHS`), not the household's whole history, so
  the query stops growing with every purchase. The spending bars were
  already limited to 12 months; per-item trends, "cheapest store" and the
  basket comparison now also reflect that window (a price older than a
  year no longer counts as an item's "first" price or a store's "last"
  price).
- **Price trend per item**: grouped by `inventoryItemId`, an item needs at
  least 3 comparable purchases (see "Prices are compared per unit" above)
  before it's considered to have
  "enough history to be meaningful" and gets a card — fewer than that and
  a trend line would be noise, not signal. Each qualifying item's card shows
  a small hand-rolled inline SVG polyline (a sparkline, not a library
  chart), its latest unit price and date, and the percent change from
  its first to its latest unit price (`computeItemPriceTrends`; colored `text-success` when the
  price has gone down, `text-destructive` when it's gone up — the same
  green/red semantic the rest of the budget page uses for income/expense).
  The sparkline stretches any spread to its full height, so it draws
  `chartPrices`: prices less than 0.05% apart, too little to show in the
  percentage, are drawn as equal and give a flat line. Otherwise the
  rounding left by dividing (4.20 / 3, or 437 g for 52.00) would look like a
  steep rise beside "0.0%".
- Item and store names in the trend, "Cheapest store" and "Your list, store
  by store" cards wrap instead of being cut, since the cards show the name
  nowhere else.
- Both charts use only the existing `--chart-1..5` tokens — the monthly bars
  via `bg-chart-1`, the sparkline via `stroke-chart-4`/`fill-chart-4` — using
  Tailwind v4's auto-generated utilities for those tokens (already mapped in
  `globals.css`'s `@theme inline` block), so both theme automatically in
  light/dark with no new CSS.
- Empty states (no priced purchases yet; no item with enough history yet)
  are separate per section, same dashed-border/muted-text treatment as
  `noCategoriesWarning` elsewhere on the page.
- **Cheapest store**: a third section below the two charts above, showing
  which store had the cheapest last recorded unit price for any item bought at
  ≥2 distinct stores — see "Store name and cheapest-store comparison
  (GAP-6)" below for the full write-up (it's grouped there with the receipt
  scan/register changes that feed it `PriceHistory.store`
  in the first place).
- **Went past its date (GAP-17)**: the last section — a quiet monthly
  recap of food that expired unused, valued at what it cost last time.
  It's a "here's what happened" card in the same register as
  `MealVarietyRecap`, never a notification. Built as a **derived** figure
  with no migration (no `wastedAt`/`wastedValue` columns, no per-write
  hook), computed by the pure `computeExpiredWaste`
  (`src/lib/inventory/expired-waste.ts`, unit-tested) from one extra
  `InventoryItem` read in `loadPriceInsights` (items whose `expiresAt`
  fell in this or last month and has passed, same household scope as the
  `PriceHistory` read).
  - **Which items count.** There's no stock-movement log, so the amount
    thrown out is lost when a quantity is zeroed, and the figure is read
    from a snapshot. An item counts for a month when its `expiresAt` is in
    that month, the date has already passed, and either it **still has
    stock** (nobody used it up in time) or it's **empty and was last
    written on or after its date** (`updatedAt >= expiresAt`: emptied after
    it expired, the mark-empty/edit-to-0 case). An empty item last written
    *before* its date was used up in time and never counts. The second rule
    is an inference: `updatedAt` moves on any write, so an item emptied
    before its date and renamed afterwards would be miscounted. That was
    judged better than dropping emptied items, which would make throwing
    something out erase it from the recap.
  - **Value.** One `lastKnownPrice` per item, never `lastKnownPrice ×
    quantity`: `lastKnownPrice` is the price of one of the item's unit
    (BUG-3), but older rows still hold a line price, so multiplying it by
    a quantity in grams or millilitres could be nonsense.
    The figure is shown with "≈". Items with no known price are listed and
    counted ("N of them have no known price yet") but add nothing to the
    sum.
  - **Estimated dates (AUTO-7).** An estimated `expiresAt` is a
    category-default guess, and plenty of it is still fine and gets eaten.
    So the headline figure sums **real (user-entered) dates only**; items
    with an estimated date are still listed (with an outline
    "≈ estimated date" badge) and their value is shown separately on a
    softer "Maybe ≈ X more from estimated dates" line instead of being
    folded into money lost.
  - **Range.** This calendar month is the recap (up to 5 items named, real
    dates first then by value, "+N more" after that); last month gets one
    muted line of context. Nothing further back, since the snapshot decays:
    a restock re-estimates an estimated date, and later edits move
    `updatedAt`. An empty month shows a plain "Nothing has gone past its
    date this month" rather than a zero.
- **On hand now (GAP-33)**: a small card just before GAP-17's, showing
  roughly what everything currently in stock is worth — Grocy's headline
  pantry stat, the counterpart to "what went to waste". Derived with no
  migration by the pure `computeStockValue`
  (`src/lib/inventory/stock-value.ts`, unit-tested) from one more
  `InventoryItem` read in `loadPriceInsights` (items with
  `quantity > 0`, selecting only `quantity` and `lastKnownPrice`; same
  household scope as the GAP-17 read).
  - **Which items count.** Only items the household actually has
    (`quantity > 0`); a zero-quantity row is a "we usually keep this"
    placeholder, not stock. Items past their date but still on the shelf
    are counted — they're physically there, and whether they were wasted
    is GAP-17's question.
  - **Value.** Same rule as GAP-17: one `lastKnownPrice` per item, never
    `lastKnownPrice × quantity` (older rows still hold a line price), so a half-used bag counts at its full last price and the
    figure is shown with "≈". Items with no known price (null or 0) add
    nothing but are counted, and the card always says what the figure is
    built from: "Based on N of M items with a known price."
  - **Empty states.** Nothing in stock shows "Nothing is in stock right
    now"; stock with no priced items shows "M items are in stock, but none
    of them has a known price yet" instead of a misleading "≈ 0".

### Shopping-list → budget expense link

**Code layout (MAINT-3).** The dashboard shopping-list Server Actions are
split by concern under `src/app/dashboard/shopping-list/`, each with a
colocated `*.test.ts`: `list-actions.ts` (create, rename, archive, delete,
generate from low stock, complete, uncomplete), `item-actions.ts` (add,
edit, price, link, category, import, delete, auto-add undo),
`smart-add-actions.ts` (smart-add bar and mapping resolution),
`purchase-actions.ts` (tick, offline replay, put-away), `receipt-actions.ts`
(scan and manual registration) and `store-order-actions.ts` (learned
section order), beside the existing `share-actions.ts`, `template-actions.ts`
and `repurchase-actions.ts`. Helpers more than one file needs live in plain
modules, since a `"use server"` file can't export them: `inventory-lookup.ts`,
`expense-log.ts` and `price-schema.ts`. There is no `actions.ts` barrel:
callers import from the file that owns the action.

Completing a shopping list (`completeShoppingListAction` in
`src/app/dashboard/shopping-list/list-actions.ts`) automatically logs a single
expense `Transaction` for that list, in the household's chosen shopping
category ("Groceries" unless changed, see "Shopping expense category"
above), on top of its existing
job of link-fixing unlinked items and flipping the list to `COMPLETED`.
The flip is a conditional write inside the same transaction
(`updateMany` where the list is still `ACTIVE`), so two overlapping
completes (a retry after a timeout, two members at once) log one expense:
the second finds nothing to flip and returns as if the list were already
done.

- **What gets summed**: every item on the list where `purchased` is true
  and `estimatedPrice` is set (not `null`) — `estimatedPrice` is added
  directly to the running total, unmultiplied by `quantity`, the same way
  `togglePurchasedAction` already treats it when writing a `PriceHistory`
  row. Items without an estimated price are silently skipped rather than
  having a price invented for them; if nothing on the list has a price set,
  no `Transaction` is created at all. As of AUTO-4 (below), a new item
  usually arrives with `estimatedPrice` already filled in, so in practice
  this total is rarely 0 once a household has bought something at least
  once.
- **Partly priced trips (UX-87)**: when some, but not all, purchased items
  have a price, "Done shopping" / "Complete list" first opens
  `PartialPriceDialog`, which says how many bought items have no price and
  pre-fills the sum of the priced ones. The user logs that amount, edits it
  to the real total, or chooses "Don't log" (the list completes with no
  expense). `completeShoppingListAction(listId, amountOverride?)` takes the
  chosen amount (`undefined` = the sum as before, `null` = log nothing, a
  number validated like a price, 0 to 1 000 000). All-priced and none-priced
  trips complete without the extra step.
- **Completing twice logs once (UX-234)**: called on a list that's already
  completed (a retry after the first answer was lost, or two members at
  once), the action changes nothing, refreshes the list, overview and budget,
  and returns `alreadyCompleted: true`. The app then says so with no Undo,
  since it has no `transactionId` to remove; the first amount stands. An
  archived list or one that isn't there is refused with an error.

#### Prices fill themselves in (AUTO-4)

`InventoryItem.lastKnownPrice` is kept current everywhere a `PriceHistory`
row is written — the same price, in the same `$transaction`: a shopping-list
item checked off with an estimate (`togglePurchasedAction`,
`toggleItemViaShareTokenAction`), an applied receipt scan
(`applyReceiptScanAction`), and a registered receipt
(`registerReceiptAction`, using the *last* line's price when a receipt
lists the same item twice). It was previously written nowhere, which is why
`estimatedPrice` used to have no way to fill itself in past a scanned
receipt.

Every shopping-list item create path that links an `InventoryItem` with a
non-null `lastKnownPrice` now defaults the new row's `estimatedPrice` to it
— the ad-hoc add/quick-add path (`createAdHocShoppingListItem`), "Add
low-stock items" (`generateFromLowStockAction`), pasted/CSV import
(`importShoppingListItemsAction`), and the smart add line
(`smartAddShoppingListItemsAction`, for a row that resolves to an *existing*
inventory item — a brand-new one has no price yet). `lastKnownPrice` is the
price of **one of the item's own unit** (one carton for an item counted in
pcs, one kg for an item counted in kg) and a row's `estimatedPrice` is the
whole line (`completeShoppingListAction` sums it as is, so a row priced "24"
books as 24 whatever its quantity), so every writer divides by the quantity
it was paid for *converted into the item's unit*, and every create path
multiplies by the new row's quantity converted the same way
(`src/lib/shopping/unit-price.ts`: `unitPriceOf`, `defaultLineEstimate`,
`itemLineEstimate`; `convertForItem`: the same unit, the generic table,
then the item's saved conversions where the path has them loaded): after 3
cartons for 45 the item's `lastKnownPrice` is 15, and the next "Milk ×1"
starts at 15 and a "Milk ×2" at 30 (BUG-3); 30 for "500 g" of mince
counted in kg is 60, and the next "500 g" row starts at 30. A weighed or
measured line of at most one gram or millilitre (`isPlaceholderAmount`) is
no amount a price was paid for: it is the "1 g" a row gets when it's added
by name alone and its item counts in grams. Dividing the pack's price by it
made 89 kr of mince "89 kr per gram", and the next "500 g" row 44 500 kr.
So `applyStockArrival` works the price out against the amount that came
home instead (corrected at put-away), and when that's a placeholder too, it
learns no unit price: the PriceHistory row keeps the price without a
quantity or unit, like a pre-GAP-9 row, and no spike check runs on it.
`itemUnitPrice` (receipts) returns null for one. Migration
`20261215120000_clear_placeholder_unit_prices` cleared the unit prices
already learned that way, the open rows' estimates scaled from them, and
the placeholder amounts on PriceHistory. A row whose
unit doesn't convert into the item's ("1 pack" of an item counted in g, no
saved conversion) gets no estimate rather than a wrong one. The writers are
`applyStockArrival` (tick, share-link tick, put-away: the price over
`priceQuantity`, the quantity it was paid for), the put-away-mode branch of
`applyReceiptScanAction` (`itemUnitPrice`) and `registerReceiptAction`
(which leaves the old price when the line's unit doesn't convert). The
readers are every create path above plus templates, "Buy again", the
cook's "Add missing", and GAP-15's recipe cost. Older rows hold the line
price, or (before arrivals converted units) the price per one of the
line's own unit; both are the same number for a line in the item's unit,
there was no backfill, and the recipe cost reads all three forms.
This only ever runs once, at creation: a receipt-driven create
(`registerReceiptAction`) keeps setting `estimatedPrice` from the receipt's
own (real) price instead, and once a user corrects a row's price nothing
here re-guesses over it (Guardrails: corrections stick). No backfill was run
for pre-existing inventory items — `lastKnownPrice` simply fills in the
next time each one is priced again.

On `/dashboard/shopping-list/[id]` (`ShoppingListClient`), each row shows a
muted "≈ {amount}" next to its edit/delete controls whenever `estimatedPrice`
is set (or, on an `ACTIVE` list, a smaller "Add price" affordance when it
isn't) — placed outside the row's own `<label>` so tapping it doesn't also
toggle the checkbox the label is wired to. Tapping it swaps in a small inline
number input (save/cancel icon buttons, `Escape` to cancel) that calls the
new `updateShoppingListItemPriceAction`; this is the only path a user ever
corrects an estimate through, and the correction sticks — no create path
touches a saved row's price again. The list header shows a running "≈
{amount} still to buy ({priced} of {total} priced)" (UX-87: the count says
how much of what's left the amount covers, so a sum over one priced row of
fourteen doesn't read as the trip's cost), summing `estimatedPrice` the same
per-unit way but only over *pending* (not yet purchased) items — a purchased item's price is
already folded into `lastKnownPrice` and the eventual Groceries expense, so
counting it again here would double it into "what's left". Both the row
amount and the header total use the same `Intl.NumberFormat` convention as
the budget page (`createMoneyFormat`: locale-aware decimals, plus the
household's currency symbol once GAP-13's setting is chosen). The summation
itself is a pure, unit-tested helper
(`sumEstimatedPendingTotal`, `src/lib/shopping/estimated-total.ts`).
- **Category lookup**: `resolveShoppingExpenseCategory` (see "Shopping
  expense category" above), shared with `registerReceiptAction`.
- **The `Transaction` created**: `amount` = the summed total, `type` =
  `"EXPENSE"`, `date` = the moment the list was completed (not any
  per-item purchase date, since `ShoppingListItem` doesn't track one),
  `description` = `From "{list name}"` (translated, built with
  `format()`), `createdByUserId` = the household member who clicked
  "Complete list". Both actions log it through one module-private helper,
  `logGroceriesExpense(tx, …)` (MAINT-5), **inside the same `$transaction`**
  as the list's `status` update (or, for a receipt, the stock and price
  writes), wrapped in `toFriendlyError`. So a failed insert rolls the whole
  completion back and shows a friendly error, instead of crashing after
  stock had already moved and double-applying it on retry.
- **Feedback**: `completeShoppingListAction` returns
  `{ expenseLoggedMessage?: string }` (a change from its previous `void`
  return) built server-side from the `shoppingList` dictionary
  (`expenseLogged`, interpolating the category's name and a
  locale-formatted amount via
  `createMoneyFormat` with the household's display currency — same convention as the rest of
  Budgeting) so the client stays dumb. `ShoppingListClient`
  (`src/components/shopping/shopping-list-client.tsx`) awaits the action
  inside its existing `useTransition` click handler and shows a `sonner`
  toast when a message comes back; nothing is shown when the total was 0.
  There's no toggle to turn this off; only the category is configurable. It also returns `transactionId`, the id of the
  expense it logged (if any), for the Undo below.

#### Store name and cheapest-store comparison (GAP-6)

`PriceHistory.store` has existed in the schema since AUTO-9's own
groundwork (it needed *some* notion of "which store" to eventually learn
a shopping order from), but nothing ever wrote it — every row was created
with `store` left at its default `null`. GAP-6 is purely wiring: an
optional store name on the receipt flows, plus a small Cost analyzer insight built on
top of it. No migration was needed.

- **Receipt scan / register**: `ReceiptScanDialog` and
  `RegisterReceiptDialog` (`src/components/shopping/`) each gained one
  optional "Store" text input next to the currency picker — one store for
  the *whole* receipt, not per line, since a single receipt is always from
  one store. `applyReceiptScanAction` and `registerReceiptAction`
  (`src/app/dashboard/shopping-list/receipt-actions.ts`) both take it as a trailing
  optional `store` parameter, trim it (empty/whitespace-only collapses to
  `null`, same as leaving it blank), and stamp every `PriceHistory` row the
  call writes with it.
- **Not on manual price correction (AUTO-4)**: the inline price edit on a
  list row deliberately has no store field. A correction isn't a purchase
  — checking the item off afterwards writes its own `PriceHistory` row —
  so recording one there too would count the same purchase twice in
  "Grocery spending over time" and add a phantom point to its price
  trend. Receipts are the purchase event, so that's where the store goes.
- **Cost analyzer's "Cheapest store" section**
  (`src/components/budget/cost-analyzer.tsx`): a third card below "Grocery
  spending over time" and "Price trends" — a plain one-line-per-item list,
  not a chart, since there's nothing to plot, just a fact to surface. For
  every item with at least 2 distinct non-null `store` values on record, it
  shows which store had the *cheapest last recorded price per unit*
  (GAP-106; 2 for 30 beats 1 for 20), with that price and its unit — deliberately
  "last recorded", not "lowest ever", so it reflects what you'd likely pay
  today at each store rather than a historical low that might no longer
  hold (the ICA-app-style comparison this data already supported once
  `store` started getting populated). The aggregation
  (`computeCheapestStoreComparisons`, `src/lib/cheapest-store-calc.ts`) is a
  pure, unit-tested function — same "extract the aggregation out of the
  page into a dependency-free calculator" convention as
  `safe-to-spend-calc.ts` — fed the same `priceHistoryRows` query
  `loadPriceInsights` already runs for the two charts
  above it (as unit prices), so it costs no extra query. It's independent of
  `MIN_PRICE_POINTS_FOR_TREND`: an item only needs 2 comparable rows from 2
  different stores to appear here, even if that's not (yet) enough total history for
  a trend card.
- **Whole-basket comparison (GAP-34)**: a "Your list, store by store" card
  right below "Cheapest store" answers the Listonic/Out of Milk question —
  what would the list I'm about to shop cost at each store? The basket is
  every unchecked (`purchased: false`) row with a linked inventory item on
  the household's `ACTIVE` lists, de-duplicated by inventory item (an item
  on two lists is bought once). Only items that meet GAP-6's bar — priced
  at ≥2 distinct stores — count; with fewer than 2 such items the card
  shows an empty state instead. `computeBasketStoreComparison` (same
  module, sharing GAP-6's "last recorded price per store, store names
  folded case/whitespace-insensitively" helper so the two can't drift)
  sums what each store would charge for the items it has a price for.
  - **Coverage is always shown, never hidden**: not every store has a price
    for every item. Rather than rank on only the items *every* store has in
    common — an intersection that one rarely visited store can collapse to
    nothing — each store gets its own total with "N of M items priced"
    (or "All M items priced") beside it. Stores are ranked by coverage
    first and total second, so a partial total can never outrank a more
    complete one just because it's missing the expensive items; a note
    under the list says so whenever any store is partial. The "Cheapest"
    badge only appears when at least two stores price the *whole* basket,
    and goes to the cheaper of those.
  - **Same amount everywhere (GAP-106)**: each item's last unit price at a
    store is multiplied by one amount, the one on the item's newest usable
    purchase at any store, and the card's subtitle says so. The list row's
    own quantity isn't used: it's often a default 1, or in a unit no receipt
    uses. It reads the same `priceHistoryRows`
    as the rest of the analyzer plus one small `ShoppingListItem` id query
    in the same `Promise.all`. No schema change.

#### Detail page polish (UX-22)

- The add line's mic and barcode buttons are ghost buttons inside the
  field's right edge (the input pads for them); only Add sits outside it.
- A row's controls keep one order: [category chip or "Match item"]
  [price] [edit] [delete]. "Match item" is a `warning` badge (text on its
  own tint, with a triangle icon) placed in the chip's leading slot, and
  pending rows under a category header omit the chip that would repeat it.
- An unlinked row shows only that chip (UX-168). The explanation is one
  note under the label of the first pending section that holds an unlinked
  row: "N items aren't in your pantry yet. Match them so buying updates
  your stock.", with a "Match all" button (opens the batch matcher, which is
  mounted for any number of unlinked rows; the ⋯ menu's "Resolve N items"
  keeps its three-row threshold) and a dismiss ×. The dismissal lasts for
  that visit only (component state, nothing stored in the browser). The
  note is one row while the sentence keeps at least a 10rem column; at
  Larger text on a phone (200 %), "Match all" and × wrap onto their own
  row under the sentence, right-aligned, so the sentence keeps the
  note's full width (UX-186).
- The row's edit sheet links only what the person picked in it (UX-240). On
  an unlinked row the "Inventory link" picker starts empty ("Pick an item to
  link"), with likely matches only listed first, and saving with nothing
  picked keeps the row unlinked. "Unlink" empties the picker and takes
  effect on Save, like every other field in the sheet, so Cancel keeps the
  link and the row doesn't move to "Other" (which would close the sheet and
  lose the other edits) while it is open. After "Change" the row keeps its
  link until another item is picked. A pantry item is created only after
  "Create a new item instead"; with an empty pantry that choice is an
  unticked box, "Create an inventory item when I save". Covered by
  `e2e/ux-240.spec.ts`.
- Closing the receipt dialogs (`ReceiptScanDialog`, `RegisterReceiptDialog`)
  or the AI shelf scan while their review step is showing asks first
  ("Discard this review?", `DiscardReviewDialog`), whether by Cancel,
  backdrop, Esc or a back swipe, since re-reading means a new photo and
  another AI call. The receipt dialogs don't close while a review is being
  applied, since its rows are needed again if the save fails (MAINT-142).
  Other phases close at once. The question itself is only covered in passing
  (`e2e/receipt-scan-dropped.spec.ts` discards one Register receipt review).

#### Finishing the trip in one gesture (AUTO-5)

The detail page's header keeps only what's used on every trip visible:
"Register receipt" (UX-22: the same name as the index page's action) and a `⋯` overflow menu (Base UI `DropdownMenu`), with the
smart add line below. The menu holds add item, import, add low-stock
items, resolve mappings (when there are enough unlinked items), share,
export, print (below), then — after a separator — "Complete list", archive/unarchive, and
a destructive-styled delete. The dialogs those items open are rendered
outside the menu, since its popup unmounts as it closes, and are opened
through Base UI dialog handles (`createDialogHandle` in
`src/components/ui/dialog.tsx`; `ConfirmDialog`, `ImportListDialog`,
`ShareListButton`, `ResolveMappingsDialog` and `ShoppingItemFormDialog`'s
create mode take an optional `handle` in place of their own trigger). Opening
through a handle still runs each dialog's `onOpenChange`, so their
reset-on-open logic is unchanged.

The list's ⋯ menu (UX-159; M6, M2) is ordered by when it is needed: a **This
trip** group (Complete list, "Put away (N)" while rows wait, Share link, Copy
as text / Share text), then one **List settings** submenu (Rename, Add item,
Import list, Add low-stock items, Resolve mappings, Reorder sections, Save as
template, Export, Print, Archive/Unarchive), then Delete alone at the bottom.

When the last pending item is checked off, the "All done" cleared state
leaves the thumb-zone dock in place as its last step (UX-159), now just a
**"Finish trip"** button (an outline button while the card's "Put everything away" is the view's one primary, otherwise primary; shown once something was bought; it runs the same
path as the menu's "Complete list", so ticked rows still waiting are offered
for put-away first) completes the list right away — no confirm dialog, since everything is already checked off. The
toast ("List completed", with the expense message as its description)
carries an **Undo** that calls `uncompleteShoppingListAction(listId,
transactionId)`: it puts the list back to `ACTIVE` and deletes exactly the
Groceries expense that completion logged, in one `$transaction`. It's
household-scoped (the expense delete is a `deleteMany` on id +
`householdId`, so a stale or foreign id removes nothing) and idempotent (a
list that's no longer `COMPLETED` is left alone, and only refreshed on
screen, so a second tap after a lost answer shows it reopened). Inventory needs no
reversal, because completing never touches it. The menu's "Complete list" is
still confirm-gated when items are still pending: the sheet says how many
("1 item isn't ticked off yet. …") and carries the same "Move N unbought
items to {list}" checkbox. With nothing pending it completes straight away.
Its toast carries the same Undo. Like "Undo mark cooked", this is a
fat-finger undo on the toast, not a permanent "reopen list" control.

**Carrying unbought items over (UX-80).** `completeShoppingListAction(listId,
amountOverride?, carryOver?)` with `carryOver` moves the list's unticked rows
to the household's active default list (the fresh one when the completed list
was the default, a new "Next shop" when none exists) inside the completing
`$transaction`, so they show as pending there. A row whose inventory item is
already pending on the target stays behind instead of doubling up. The action
returns `carriedOver: { itemIds, listId, listName }`; the toast's description
says "N items moved to {list}", and Undo passes the ids to
`uncompleteShoppingListAction(listId, transactionId, carriedItemIds)`, which
moves back only those still unticked in the household. The checkbox label
names the target list (page query for the active default). Flow spec:
`e2e/shopping-finish-carry-over.spec.ts`.

**Moving one row to another list (GAP-82).** An unbought row's ⋯ menu has
**"Move to list…"** while the household has another `ACTIVE` list (the
detail page loads the household's active lists once, default first; the
same query names UX-80's carry-over target). It shows on a phone and, since
it has no icon of its own, makes the ⋯ visible on a desktop too (see "Swipe
row actions"). It opens `MoveItemDialog`
(`src/components/shopping/move-item-dialog.tsx`, lazy like the page's other
dialogs, a bottom sheet on phones): one button per other active list and a
Cancel. A tap moves at once through the click action
`moveShoppingListItemAction(itemId, targetListId)` (`item-actions.ts`).
It `requireHousehold()`s, finds the row through a list in the household,
refuses a ticked row ("A ticked-off item can't be moved") and takes only an
`ACTIVE` target in the household other than the row's own list. Then, in
one transaction:

- **Plain move** (no inventory link, or that item has no unticked row on
  the target): only `shoppingListId` changes, so note, price and
  `addedByUserId` travel with the row. Toast "Moved {name} to {list}"; Undo
  is the same action back to the source list.
- **Merge** (the item is already unticked on the target, same unit): the
  target row gets the quantity added and keeps its own note, price and
  author; the moved row is deleted. The action returns the target row's id
  and the deleted row's quantity, note, `estimatedPrice`, `addedByUserId`,
  `addedAutomatically` and `sample`. Toast "Merged {name} into {list}"; Undo calls
  `undoMergedShoppingListMoveAction`, which checks the source list is the
  household's and `ACTIVE` and the target row the household's, Zod-validates
  the values with the edit dialog's bounds, keeps the author only if still
  a member, and in one transaction subtracts the quantity (a conditional
  write: the row must be unticked and hold more than that) and recreates
  the row on the source list with name, unit and link read from the target
  row and the deleted row's AUTO-8 and sample flags, so AUTO-8's Undo and
  "Clear sample data" still find it. Otherwise it changes nothing: "That list has changed, so the move
  can't be undone".
- **Different unit**: nothing changes and the sheet stays open with "{name}
  is already on {list} in another unit".

The writes re-check that the moved row is still unticked on its list, and a
merge's addition re-checks the target row the same way (a miss throws, so
the transaction rolls the delete back), so a tick on either row landing
mid-move changes nothing ("Item not found"). A move records no
LIST_CLEARED notification even when it empties the source: the shopping
moved, it isn't done. Unit tests: `item-actions.move.test.ts`; flow spec:
`e2e/shopping-move-item.spec.ts`.

The "Done shopping after Undo leaves a late pending row" spec (MAINT-47) waits
for each server action's answer before it inserts the late row, because the
database changes before the action's revalidated list reaches the page: after
Undo it waits for the "Completed" badge to go, and after the tick for the
save's own POST, for every fetch the page made (counted by a small `fetch`
wrapper) to be read to the end, and two frames. `waitForLoadState("networkidle")`
fires once per navigation and can't be used for this, and an action response's
body can't be read from the test. A late row inserted earlier ends up in that
list and replaces the "Put everything away" button under the click.

#### Printing a list (GAP-24)

For households that still shop from paper, or want a big-text copy on the
fridge. The `⋯` menu's **"Print"** item (on any list, whatever its status)
just calls `window.print()`. There's no print route, no PDF and no new
dependency, only CSS. `ShoppingListClient` renders a `PrintableList` that is
`hidden print:block`. It's the list name as a heading, then the **pending**
items grouped under the same category headers and store-walk order as
shopping mode (`groupPendingItemsByCategory`), one per line in large
(`text-2xl`) black-on-white type, each with an empty box to tick with a pen.
Groups use `break-inside-avoid` so a header isn't stranded at the bottom of a
page. A list with nothing pending prints "Nothing left to buy." Purchased
items, prices, badges and the estimated total are left out on purpose.

Everything else is hidden on paper:

- The page's own column hides every child except the `[data-print-list]`
  section with one arbitrary-variant selector, so the interactive tree is
  untouched. The `⋯` menu popup (portalled, and possibly still fading out
  when the print snapshot is taken) is `print:hidden`.
- The dashboard chrome hides itself: `Sidebar`, the mobile header,
  `BottomNav`, the email-verification banner and the cookie notice are all
  `print:hidden`. The dashboard layout's viewport-height, internally
  scrolling column and `main` are reset to plain document flow in print,
  because otherwise a long list would be clipped to one screenful.
- `globals.css` has an `@media print` block that forces a white page with
  black text, even from the dark theme and with "background graphics" on,
  and hides Sonner's toaster.

The export route (Data export) is still the spreadsheet-oriented option.
Print is the reading-oriented one.

#### Copy a list as text (GAP-53)

Sending the list to a partner at the shop or a neighbour with no account used
to mean retyping it. The `⋯` menu's **"Copy as text"** item (shown while the
list has open items, on any status) puts them on the clipboard as plain text
and confirms with a toast.

- **Format**: `formatShoppingListText` (`src/lib/shopping-list-text.ts`,
  pure, mirrors `recipe-text.ts`): the list name, then one `- 2 dl Milk` line
  per open item (no quantity: just the name). The groups are the screen's
  (`groupPendingItemsByCategory`, store order), printed under their category
  headings when at least one item has a real category; when none has, the
  list is flat rather than one "Other" heading. Ticked items are left out.
  Amounts use `formatCookQuantity` and the household's unit labels.
- **Default amount hidden (UX-86)**: quantity 1 of the default unit (`pcs`) is
  what an untouched add gets, so it shows as just the name ("Bananas", not
  "Bananas × 1 pcs") in list rows, the shopping-mode dock, the print view, the
  public share page and the copied text (`isDefaultAmount` /
  `formatShoppingItemLabel`, same file). Any other amount ("Milk × 2 l",
  "Eggs × 2 pcs", "1 l") still shows. An unbought row on an active list
  shows its amount on its stepper instead, a muted "× 1" for the default
  (see "Changing a row's amount in place").
- **Clipboard and share**: the success toast waits for `clipboard.writeText`;
  a rejection shows an error toast. On a coarse pointer with
  `navigator.share` (`canNativeShare`, as the invite link) a **"Share as
  text"** item beside it opens the system share sheet; closing the sheet is
  not an error.
- **Deliberately not built**: no public link (the existing share link is the
  way to give someone a live list), no schema change, no new browser storage.
- **Tests**: `shopping-list-text.test.ts` (both locales, no quantity,
  grouped vs flat, ticked items left out); `e2e/copy-shopping-list-text.spec.ts`
  adds two items, copies on desktop and mobile, asserts the toast and
  clipboard text, then ticks one and asserts it drops out.

#### Tell the household you're going shopping (GAP-89)

A shared list helps most just before a trip, when a partner can still add
what's missing. The `⋯` menu's **"Going shopping"** item (in "This trip",
on an ACTIVE list, only when the household has another member) pushes
every other member "{name} is going shopping, add anything you need to
{list}", linking to the list, and confirms with a "We've let the household
know" toast.

- **Action**: `announceGoingShoppingAction(listId)` in
  `src/app/dashboard/shopping-list/list-actions.ts`. The household comes
  from `requireHousehold()`; a list that isn't the household's or isn't
  ACTIVE is refused (`listNotEditable`). The push goes through
  `sendPushToHouseholdMembers`, so quiet hours apply, and never to the
  sender. Each recipient gets it worded in their own `User.locale`.
- **Rate limit**: `checkRateLimit("going-shopping:<user>:<list>", 1, 30 min)`.
  A repeat inside the window still succeeds and shows the same toast but
  sends nothing, so a double tap can't buzz everyone twice.
- **Alone**: the page hides the item when the household has one member. If
  the action still runs with no one else to tell (someone left after the
  page loaded), it sends nothing, doesn't use up the window, and the toast
  says "No one else to tell".
- **Deliberately not built**: no bell row (the message is stale once the
  trip ends), no schema change, no "who's shopping now" presence (GAP-26).
- **Tests**: `list-actions.going-shopping.test.ts` (tenancy, a closed list,
  skipping the sender, per-locale wording, the alone case, the rate limit
  per user and list); `e2e/going-shopping.spec.ts` taps the item on desktop
  and mobile and sees the toast, and checks a one-member household has no
  such item.

### Budget month start day (UX-134)

`Household.budgetMonthStartDay` (1 to 28, default 1, migration
`household_budget_month_start_day`) moves the household budget's month
boundary to payday. Swedish salaries land on the 25th, so with 25 a month
runs from the 25th to the 24th. The owner sets it on the Household page
(`BudgetMonthSetting`, `setBudgetMonthStartDayAction`, owner-only, saves on
change); everyone sees the current value.

- **Naming**: a period is keyed and named by the month it *ends* in. With
  day 25, `?month=2026-10` ("October") is 25 Sep to 24 Oct, since the pay
  that lands on 25 Sep funds October's bills. With day 1 every period is the
  calendar month, exactly as before. The month bar shows the dates under the
  name ("Sep 25 – Oct 24") whenever the day is above 1.
- **What uses it**: the Budget page's month tabs and every number on them
  (income, expenses, Safe to spend and its projection and daily allowance,
  category limits and rollover, spend sparklines, the fixed-cost trend), the
  recurring templates' Due/posted/accounted-for statuses (a MONTHLY
  template's period key is the period's, a QUARTERLY one's is that of its
  three budget months), planned bills' due/overdue/paid
  statuses, the overview's Safe to spend and the weekly digest. All of it
  goes through the helpers in `src/lib/budget-date-utils.ts`
  (`periodKeyOf`, `periodBounds`, `dateInPeriod`, `normalizeStartDay`),
  which the calculators take as `startDay` (default 1).
- **Date keys**: a local-time month key ("YYYY-MM") is always built by
  `toMonthKey` and a local-time day key ("YYYY-MM-DD") by `localDateKey`
  (`src/lib/budget-transaction-days.ts`, which builds on `toMonthKey`),
  with the one shared `pad2` in `budget-date-utils.ts` for anything else
  (the ISO week's "W05"). The cost analyzer's monthly totals, the
  recurring-template monthly totals, the CSV export file names
  (`<prefix>-YYYY-MM.csv`) and the tasks recap's dismissed-week key all
  call them rather than padding by hand, so no one key format can drift
  and split a month's totals from the page's (MAINT-133). A stored
  transaction's UTC day stays `utcDateKey`.
- **Not affected**: WEEKLY and YEARLY templates keep ISO weeks and calendar
  years; the Personal Budget, which has its own start day (below); the cost
  analyzer, waste recap (shopping data) and the CSV exports (the current
  calendar month) too. The one exception is the shared-bill Due rows on the
  Personal Budget: each is judged on its own household's periods, so a rent
  logged on 28 Sep under day 25 doesn't stay Due in the personal October
  view and the duplicate guard never blocks clearing a row
  (`loadPersonalBudgetPosition` runs `computeTemplateStatuses` per household
  start day, with today as the reference date when it falls in the viewed
  period).
- **Personal Budget's own start day**: `User.personalBudgetMonthStartDay`
  (1 to 28, default 1, migration `personal_budget_month_start_day`) is the
  same setting for the user's personal budget, independent of any
  household's. The user sets it at the bottom of the Personal Budget's
  Manage tab (the shared `BudgetMonthSetting` card,
  `setPersonalBudgetMonthStartDayAction`, no owner gate since the budget is
  theirs alone). Read through `getPersonalBudgetStartDay`
  (`src/lib/personal-budget-period.ts`), it drives the same things as the
  household's day does on the Budget page: the month tabs and their dates,
  Safe to spend (also Home's "You" tile) with its
  projection and daily allowance, category limits and rollover, sparklines,
  the fixed-cost trend, recurring and planned statuses, the Log dialog's
  default date, and the personal duplicate guard and accounted-for marks. Changing the day moves no transaction:
  they keep their dates and only which period they fall in changes.
- **Logging from a Due list**: the Log dialog starts on the item's due day
  in the viewed period (a template's `dayOfMonth`, or a planned item's due
  date when it falls in the period), so logging October's rent early on 28
  Sep counts it in October and removes it from October's Due list. Without a
  due day, a new transaction starts on today in the current period and on
  the period's first day in any other. "Log as-is" and "Mark as accounted
  for" still act on the current period.
- **Duplicate guard**: `assertNoDuplicateTemplatePeriod` and the
  acknowledgement actions use the household's start day, so the same
  template can't be logged twice in one period.
- **Accounted-for marks**: `RecurringTemplateAck.periodKey` stays
  "YYYY-MM", so when the owner changes the day, an existing mark means the new
  date range of that key (for "2026-10", 1 to 31 Oct becomes 25 Sep to 24
  Oct). Accepted: recurring items marked as accounted for may need marking
  again, and the Household card hint says so.
- Tests: `budget-period.test.ts` (the helpers), the `startDay` cases in
  `recurring-template-calc`, `chart-calc`, `budget-rollover-calc` and
  `household-safe-to-spend` tests, the budget, personal budget and household
  action tests, `personal-budget-position.test.ts`, and
  `e2e/ux-134.spec.ts` plus `e2e/personal-budget-month.spec.ts`.

### Hide amounts (GAP-97)

An eye button in the header of both budget pages (`BudgetPageHeader`) swaps
every money figure for "••••", for opening the budget with someone looking
over your shoulder. An "Amounts hidden" line under the title says so while
it's on.

- **The placeholder** has one length and no minus sign, so it doesn't say how
  big an amount is. It keeps the household's currency where the locale puts
  it ("•••• kr", "SEK ••••"); personal amounts have none.
- **What hides**: both budget pages on every tab, with tooltips, button
  names, toasts, the charts' readouts, hidden tables and scale. Home's Safe
  to spend tiles and the balances under them follow the same choice, without
  a toggle there. In the grocery analysis every total hides (spending, the
  basket per store, stock, expired food).
- **What stays**: bars, trend shapes, status colours, percentages, the "+",
  "−" and "→" signs in front of rows, and the price of a single item in a
  shop (price trends, "Cheapest store"). In dialogs the fields show what's in
  them, and so do lines worked out from those fields ("12.50 of 100.00 left
  to split"), which couldn't help anyone fix a split otherwise. Shopping,
  recipes, inventory, notifications and the CSV export aren't affected.
- **Stored** per device in the `hide_amounts` cookie (a preference in
  `cookie-inventory.ts`; removed when amounts are shown again), so the server
  renders the page already masked. `setHideAmountsAction` writes it: a cookie
  set in a Server Action also empties the browser's client cache, so going
  back to Home never shows an older copy with the figures on.
- **In code**: `createBudgetMoneyFormat` (`src/lib/currency.ts`) is the only
  formatter for budget money. Client Components get it from
  `useBudgetMoneyFormat` (`hide-amounts-context.tsx`), which masks at the tap
  and falls back with a toast if the save fails; Server Components take a
  required `hideAmounts` prop from `getHideAmounts()`. Its type isn't
  `Intl.NumberFormat`, so a plain `createMoneyFormat` can't be passed to a
  budget component, and `hide-amounts-guard.test.ts` fails if one formats
  money on its own.

Covered by `e2e/budget-hide-amounts.spec.ts`, which also scans the whole page
for a figure left behind.

### Safe to spend

A hero stat card at the top of the Budget page's Overview tab, directly
above the due-recurring widget (`SafeToSpend`, `src/components/budget/safe-to-spend.tsx`)
— the PocketGuard-style "what's actually left" number, per the competitive
analysis. Like `PeriodSummary`/`CostAnalyzer`, it's a plain presentational
component; all aggregation happens in `src/app/dashboard/budget/page.tsx`,
which delegates the actual math to a pure, dependency-free
`computeSafeToSpend` function in `src/lib/safe-to-spend-calc.ts`
(unit-tested in the colocated `safe-to-spend-calc.test.ts` — no Prisma
import, so no mocking needed) rather than inlining it, since a Server
Component page function can't itself be unit-tested.

- **Empty budget (UX-116)**: with nothing recorded at all: no income
  (logged or expected), no recurring or due items, nothing owed from
  earlier and no logged expenses or savings (`needsSafeToSpendSetup`;
  spending without income still shows its negative number), the card shows no number and no "good shape"
  line. It says "Add your income and regular bills to see what's safe to
  spend" with two actions, "Add income" (the Transactions tab) and "Add
  regular bills" (the Manage tab), keeping the month and household in the
  URL. Once there is data the arithmetic carries a one-line legend for the
  "+", "–" and "→" in front of its lines. Both actions are outlined
  buttons, Add income first, with an edge that holds 3:1 against the
  card's lilac tint (UX-209, WCAG 1.4.11): `muted-foreground` in light,
  the outline's `input` in dark. Add income used to be a borderless
  `secondary` fill that read as disabled; it isn't filled `primary`
  because the page's Add transaction already is.
- **No income, no verdict (UX-154)**: `SafeToSpendStatus` has a fourth
  value, `unset`: a non-negative balance with no income, logged or
  expected, to judge it against (`deriveSafeToSpend`). It never gets the
  `success` green of "healthy": the card's colour is `muted-foreground`
  and its summary is the setup line. Spending without income is still
  "over". On Home, an `unset` tile has no amount or sign: it reads "Budget
  not set up yet" in muted text and links to the budget's Transactions
  tab to add income. On Insights, "Fixed income & costs" with nothing
  planned and no history is one sentence ("Nothing planned yet. Add your
  income to see how the month adds up.") and an "Add income" button, in
  place of a planned "0.00 in, 0.00 out" under a green "room in the
  budget". That button is outlined like Safe to spend's (UX-217), since
  the page's Add transaction is already the one `primary`.
  `e2e/safe-to-spend-unset.spec.ts` covers both.
- **Categories near or over their limit (UX-108)**: on the budget
  Overview (household and personal), the rows at the top of the Needs
  attention card right under Safe to spend (budget redesign, Oct 2026: they
  were a card of their own) list every capped expense category at 90%
  or more of its limit (`categoriesNearLimit` in
  `src/lib/budget-category-limit.ts`, `NEAR_LIMIT_PERCENT`). Each row has a
  warning icon, the name, "spent / limit" and either "N over" (red, past
  the limit) or "N% used"; over ones come first, then by how far in. The
  limit is the envelope Insights uses (monthly limit plus any rollover
  carried in), and the list reads the same rows as Insights' "Expenses by
  category", so the two tabs agree. A row links to Transactions filtered to
  that category. With no such category the card isn't rendered. When the
  number's status is healthy but the list isn't empty, the status line
  reads "N categories are at or near their limit." instead of "You're in
  good shape…"; a tight or over status keeps its own line.
- **The headline number** ("Remaining after expenses and savings"): the
  selected month's income so far, minus that month's expenses and savings
  so far (the same totals `PeriodSummary` computes from the page's
  month-scoped `transaction.findMany` query, see "Month navigation" above),
  minus everything still due this month (below). Savings is subtracted
  too — money moved into a `SAVINGS` category is money that's no longer
  safe to spend, same as an expense already paid, even though it isn't a
  cost. `computeSafeToSpend` returns each term separately (`breakdown`) as
  well as the total.
- **What's still due — recurring items first**: `computeSafeToSpend` takes
  the month's recurring items with their status (`templates`, from
  `computeTemplateStatuses` — see "Recurring budget templates" above).
  Every active item still `"due"` is subtracted at its full amount: an
  `EXPENSE` item as a *due payment*, a `SAVINGS` item as a *due saving*.
  A due `INCOME` item (a salary not logged yet) is *added* at its full
  amount as *expected income* (`breakdown.dueIncome`). Income items used to
  be ignored, so every future month showed its recurring bills and savings
  but none of the income paying for them. A `"posted"` item counts only
  through the transaction logged from it, even when that was for less than
  the item says: a 5000 saving logged as 3000 means 3000 was saved and the
  other 2000 is spendable, not still owed (likewise a salary logged lower
  than planned counts at what came in). `"acknowledged"` counts as handled.
  Before this, only expense categories were estimated, so a recurring
  saving was never subtracted until it was logged. The "tight" status is
  judged against income so far plus expected income, so a future month
  with nothing logged still gets one.
- **Planned bills**: `computeSafeToSpend` also takes an optional
  `plannedExpenses` list (default `[]`, so nothing changes without any). Every
  `due` or `overdue` planned bill is subtracted at its full amount as a due
  payment under its own name (see "Planned bills" below). They are
  deliberately not merged into `templates`: that input also decides which
  categories skip the fallback estimate below, and a one-off bill must not
  switch off a category's "this repeats" estimate. Planned income comes in
  the same list with `type: "INCOME"` and is added as expected income, but
  only while `due` (see "Planned income" below).
- **Fallback estimate for categories without a recurring item**: for every
  `EXPENSE` category with at least one `isRecurring` transaction dated
  before the selected month and *no* active recurring item, check whether
  it already has any transaction other than a refund (GAP-90) dated in that
  month. If not, the amount of its most recent recurring transaction (by
  `date`) is treated as "expected but not yet logged". Categories that do
  have a recurring item are skipped here, so a bill is never counted twice. This is the original,
  best-effort heuristic (it can't tell "not due yet" from "not entered"),
  kept so households that only ever ticked "this repeats" keep getting an
  estimate. Fed from a trailing 12-month window ending at the selected
  month (rather than the household's entire history — see SCALE-F,
  BACKLOG.md) so "most recent recurring transaction" has enough history to
  find a WEEKLY/MONTHLY/QUARTERLY/YEARLY bill's last occurrence without re-fetching
  every transaction the household has ever logged; `computeTemplateStatuses`
  shares the same window for the same reason.
- **Personal budget and the dashboard**: `loadPersonalBudgetPosition`
  (`src/lib/personal-budget-position.ts`) loads and computes everything
  Personal Budget's number needs, and Home's "You" tile calls the same
  loader, so the two always show the same number. Home used to run its own
  simplified copy of the math that left out shared
  bills, debts to household members and due items. For the personal
  budget:
  - The user's *share* (`amountOwed`) of a split household bill counts as
    an expense in the bill's month, whoever actually paid it. Paying more
    than your share doesn't make you poorer (the others owe it back), and
    paying less doesn't make you richer (you still owe the rest), so paying
    a member back later doesn't move the number a second time.
  - **Owed from earlier months**: what the user still owed when the month
    started is subtracted again (debts carry over until cleared): their net
    debt to other members plus their unpaid share of older bills, from
    `computeMemberPosition` in `settle-up-calc.ts` as of `monthStart`.
    Money others owe the user from earlier months is *not* added back,
    since it isn't spendable until they pay. The loader doesn't read every
    split bill the user was ever in (PERF-2): it loads only the bills that
    aren't settled (the same `isSettledBill` negation as the household
    page's PERF-12 query, a settled bill having an all-zero position) and
    the repayments summed per pair with a `groupBy`, before the month's
    start and its end. `TransactionSplit.amountPaid`
    isn't dated, so paying off an old bill's remainder counts as if it had
    been paid on time.
  - **Window (PERF-2)**: the loader (`loadPersonalBudgetPosition`) reads
    the viewed month's `PersonalTransaction` rows for the list and totals,
    and a second, narrower read of 12 calendar months back from the
    month's start (to the end of the calendar year it starts in, or of its
    quarter when that is later, since a `YEARLY` template is posted by a bill
    anywhere in its year and a `QUARTERLY` one anywhere in its quarter) for the
    calcs that look beyond the month: the "not yet logged" estimate, the
    template statuses, the `UX-138` envelopes, and the page's category
    rollover and sparklines (returned as `lookbackTransactions`). It used
    to read the user's entire history on every dashboard and Personal
    Budget load. The month's split bills are a month-scoped read too; the
    latest bill per template for the hand-split fallback below is found
    with a `groupBy` on each template's latest date. The page reads the
    fixed trend's own recurring-bill rows from the trend window and the
    all-time savings per category with a `groupBy`. The numbers are the
    same as before (equivalence is covered in
    `personal-budget-position.test.ts` and was checked against the old
    loader on randomised multi-year data).
  - **Ack window (PERF-37)**: recurring-template acks
    (`RecurringTemplateAck`, `PersonalRecurringTemplateAck`) are one row
    per template per accounted-for period, forever, but
    `computeTemplateStatuses` only looks one up by the viewed period's key,
    and the viewed period is never older than the 12-month lookback. Every
    ack read (household Safe to spend, the weekly digest, the Budget tabs'
    Recurring tab, and both reads here) therefore filters `periodKey` with
    `ackPeriodKeyWindow(lookbackStart)` (`recurring-template-calc.ts`):
    `{ gte: "YYYY-MM" }` of the lookback's start month. String comparison
    keeps `YYYY` and `YYYY-Www` keys of the viewed period too, and a
    payday start day only makes the bound up to a month looser. A result
    never depends on an older ack, so none changed.
  - Due payments and due savings include the user's share of shared
    recurring items that are still due (the "Rent pops up" rows). A
    household `RecurringTemplate` is shared with the user when it has a
    `RecurringTemplateSplit` row for them or, failing that, when the latest
    bill logged from it (up to the viewed month) was split with them. The
    second case covers bills split by hand each time they're logged, which
    used to vanish from every month they hadn't been logged in yet. Their
    share is that bill's split scaled to the template's current amount,
    and a payer-only share (0 owed) doesn't count. A shared recurring
    `INCOME` item's share counts as expected income, the same way a posted
    split income already counts as income.
  - The user's share of every unpaid, due or overdue **planned bill** also
    counts as a due payment, shown as a "Shared" row with the household's
    name (see "Planned bills"). Unlike shared recurring rows it offers no
    "Log payment" here: a planned bill is logged from the household budget.
  - "Your household balance" shows where the user stands per household at
    the end of the month (`householdDebts`): what they owe other members or
    are owed, and their unpaid share of bills, with a "Settle up" link to
    that household's budget Overview, where who owes whom sits while there
    is a debt. On Personal Budget's Overview it is its own card under Needs
    attention (`HouseholdDebtsCard`, budget redesign, Oct 2026); Home's Safe
    to spend card shows it under the tiles (`HouseholdDebtsList`).
  - **Insights (BUDGET-7)**: the same shares feed the Insights tab. Its
    month totals and per-category bars come straight from the loader's
    totals, so a split bill's share shows there as "<category> (Shared)".
    The "Fixed income & costs" card (`computePersonalFixedInsights`,
    `src/lib/personal-fixed-insights.ts`) adds the user's share of every
    active shared recurring item (`sharedFixedTemplates`, the same shares as
    above, due or not) to the fixed monthly totals, the recurring
    income/costs breakdown ("<name> (Shared)") and so the
    balanced/tight/deficit status; and their share of bills logged from a
    household recurring item over the last 12 months to the trend chart.
    That trend has its own query (the user's own `TransactionSplit` rows via
    their memberships, `amountOwed > 0`), since it runs back from today
    while the loader's split bills stop at the end of the viewed month.
    Only the user's own share is ever read, never a whole bill or another
    member's row. Personal savings goals still count only the user's own
    transactions.
- **The breakdown**: beneath the headline number, one line per term
  (income, expenses, savings, and — only when non-zero — expected income,
  owed from earlier months, due payments, due savings) adding up to
  "Remaining after expenses and savings", then a "Still due this month"
  list of every item counted as due (name + amount; savings tinted
  `text-chart-2` with a "Saving" badge, expected income `+` in
  `text-success` with an "Income" badge, payments `text-destructive`,
  shared items badged "Shared") — so the number is never a black box. The
  list is hidden when nothing is due.
- Same `createMoneyFormat` display-currency convention as the rest of
  Budgeting (GAP-13); the headline number is colored `text-success` (safe/positive)
  or `text-destructive` (negative — spending is on track to exceed income)
  the same way `PeriodSummary`'s net figure is.
- **Still budgeted (UX-138)**: the unspent remainder of every expense
  category with a monthly limit also comes off the headline, as its own
  "Still budgeted" breakdown line (`breakdown.stillBudgeted`), because that
  money is earmarked. Before this a 3 000 food limit with nothing logged on
  the 1st left all 3 000 in the number, and the number then fell as the food
  was bought. `computeStillBudgeted` (`src/lib/safe-to-spend-calc.ts`) takes
  one envelope per limited category (`categoryEnvelopes` in
  `src/lib/budget-category-limit.ts`: limit plus any GAP-21 rollover carried
  in, the same envelope Insights and "Near or over their limit" use, and what
  is spent in it this month) and sums `max(0, available − spent − due)`.
  An overspent category counts as a zero remainder, never a negative one (the
  overspend is already in the expenses total). A due bill or planned bill in
  the same category (`budgetCategoryId` on the expected row) is subtracted
  from the remainder, since it is already in due payments and would
  otherwise be held back twice. Due savings and income never reduce it.
  The household page, `loadHouseholdSafeToSpend` (Home's Household tile) and
  `loadPersonalBudgetPosition` (Personal Budget and Home's "You" tile) and
  the weekly digest (`src/lib/weekly-digest.ts`) all pass the limited
  categories in, so the numbers agree; without any limit
  nothing changes. A limit alone does not count as data for the empty
  state (`needsSafeToSpendSetup`), so a fresh budget still asks for income
  instead of showing a negative number. Decided in #397 (option 1).
- **Where the income goes** (chart redesign, Oct 2026): on the budget
  Overview (`variant="compact"`), under the daily allowance, a bar splits
  the month's income (logged plus still expected) into Spent, Saved, Still
  due (due bills and savings plus anything owed from earlier), Kept for
  limits (`stillBudgeted`) and Safe to spend, titled "Where this month's
  {amount} goes", with a key that prints every part's amount (`incomeSplit`
  in `src/lib/safe-to-spend-calc.ts`, the arithmetic's own terms, so the bar
  and "How we got this number" agree). Safe to spend takes the number's
  status colour; the other parts take the fixed money-flow colours
  (`FLOW_FILL` in `chart-colors.ts`: spent `chart-1`, saved `chart-3`, due
  `chart-2`, kept a lighter step of due), the same as in the fixed income
  chart. The key is capped at 360 px so amounts stay near their names. With
  more going out than coming in, the bar scales to what goes out and a
  warning line says by how much. No bar without income.
- **Projected end of month (UX-39)**: in the current month, under the
  number, a small line chart ("At this pace"): solid for what was safe to
  spend at the end of each day so far, dashed from today to the last day at
  the month's everyday pace, and a sentence with the projected figure
  ("About 1 200 kr left at the end of the month", or "… over", in
  `destructive` with a warning icon). `projectMonthEnd`
  (`src/lib/chart-calc.ts`) sets the pace from *everyday* spending only:
  `EXPENSE` transactions neither logged from a recurring item nor ticked
  "this repeats", since bills are already in the number. No line for a
  past or future month, or before any everyday spending. The household page
  computes it from the month's transactions; `loadPersonalBudgetPosition`
  returns it as `safeToSpendProjection`, so Personal Budget and the
  dashboard card show the same line. Since UX-138 it is a qualifier on the
  headline, not a second figure of the same weight: the sentence keeps
  body size (`text-sm`, Mobile UX rule M9) and is muted, red only when the month ends over, and spending in
  limited categories is left out of the pace (`excludeCategoryIds`), since
  that money is already held back as "Still budgeted" and doesn't lower the
  number.
- **Daily allowance and labelled chart (UX-117)**: in the current month a
  line under the headline answers "how much can I spend today?": "≈ N per
  day for the D days left" (`dailyAllowance` in `src/lib/chart-calc.ts`:
  the headline divided by the days left *including today*, so the last day
  reads "≈ N for today, the last day of the month"). No line for a past or
  future month, or when the headline is zero or negative (the status line
  already says so; a negative "per day" would read as a target) or
  non-finite. Unlike the projection it doesn't need any spending yet. The
  household page computes it; `loadPersonalBudgetPosition` returns it as
  `safeToSpendDaily` for Personal Budget and the dashboard. The chart's
  "Today" and "Month end" labels carry their amounts, and "Month end" always
  has its own line under "Today": side by side the two don't fit at 320 px.
  The headline itself still counts to its new value through
  `AnimatedNumber` after an add. Calm by design: no mascot on money.
- **Due card and Manage placement (UX-118)**: the Overview's "Due this
  period" card tells three empty states apart. No active recurring item at
  all: "Set up recurring bills and income…". Items exist, but none did yet
  in the viewed month (a template never backward-propagates, so a month
  before they were created lists none): "Nothing was due this month".
  Otherwise, nothing left to log: "You're all caught up". Its "Manage
  recurring items" is a link-styled button. The compact Safe to spend card's
  "How we got this number" holds the arithmetic only; the still-due list is
  the Due card's alone, so no item appears twice. On Manage, "Add category",
  "Add recurring item" and "Add planned bill" all sit top right of their
  panel, level with its title, on phones too.

### Household expense splitting

Lets a `Transaction` optionally record who paid and how its cost is
divided among household members (Splitwise's pattern) — opt-in per
transaction, so a transaction with no split behaves exactly as it always
has. Two new Prisma models/fields, added via a hand-written migration
(`prisma/migrations/20260905120000_add_transaction_splits/`) since this is
a real schema change, unlike the schema-free Wave 1 tasks:

- **`TransactionSplit`** — one row per member included in a split
  transaction (`transactionId`, `householdMemberId`, `amountOwed` — their
  share — and `amountPaid` — what they've paid towards the bill itself),
  unique per `(transactionId, householdMemberId)`. A member can pay more
  than their share, less, or nothing, so a bill can be paid partly by
  several members: pay 3000 of a shared 6000 bill and 3000 shows as left
  due. A member who paid without owing a share gets a row with
  `amountOwed: 0`. This replaced a single `Transaction.paidByMemberId`
  ("who fronted the whole bill"); migration
  `20260925050231_partial_payments_and_settlements` backfilled it as "the
  payer paid the whole amount" before dropping the column, and marked
  every member of a split whose payer had since left the household as
  having paid their own share, since those never produced a balance
  before. No
  `householdId` column — scoped through its parent `Transaction`, the same
  convention `PriceHistory`/`RecipeIngredient` already use for a
  household-scoped child row. `amountOwed` is an absolute currency amount,
  not a percentage/share — the simplest, least-surprising representation,
  and what the balances view can sum directly. Its `HouseholdMember`
  relation is `onDelete: Cascade`: an ex-member's own split rows are simply
  removed with them — a known simplification for an edge case explicitly
  out of scope for this task (nothing re-normalizes the remaining splits
  to still sum to the transaction's total if a member with an outstanding
  split leaves).

- **`MemberSettlement`** — a repayment between two members
  (`fromMemberId` paid `amount` to `toMemberId` on `date`), recorded with
  "Clear debt" below. Both member relations cascade, like
  `TransactionSplit`'s, so a leaving member's balance goes as a whole.

**Recording a split** (`TransactionDialog`,
`src/components/budget/transaction-dialog.tsx`, and Personal Budget's
`LogSharedExpenseDialog`, which share `SplitEditor`,
`src/components/budget/split-editor.tsx`): only offered when the
household has more than one member (`members.length > 1`, fetched by
`src/app/dashboard/budget/page.tsx` alongside categories/transactions). A
"Split this expense" checkbox reveals one row per household member with a
"Share" and a "Paid" input. "Paid" defaults to the signed-in member paying
the whole amount (following the amount field until the user edits a
payment), and the editor shows how much is still left to pay. Shares
start as an even split of the amount (or the household's default split,
GAP-93, below) and follow it (typing or changing
the amount, or ticking the box afterwards, never shows 0.00 shares and a
mismatch error) until one share is edited; a saved split (editing, a
template's) is never overwritten (UX-111). "Split evenly" re-arms the
following. The even split is
(`evenSplitAmounts` in `src/components/budget/split-amounts.ts` — a pure,
unit-tested cents-based helper so the shares always sum exactly to the
total instead of drifting from naive floating-point division), individually
adjustable afterward. As shares are
typed, the dialog shows what's still left to split ("176.00 of 476.00 left
to split." for a 476 bill with a 300 share, muted since it's the normal
state mid-typing) or, in red, how far the shares are over the total
(`shareRemainder`, summed in whole cents so the shares must match to the
cent, and `ShareRemainderNote` in
`split-editor.tsx`, which the recurring-item and planned-bill dialogs'
share grids use too). Submit stays disabled while the shares don't (yet)
sum to the transaction total or the payments add up to more than it
(`checkSplitForm`, `split-amounts.ts`); `createTransactionAction`/
`updateTransactionAction` (`src/app/dashboard/budget/transaction-actions.ts`)
re-validate the same invariants server-side (`parseSplitFormData`, ±0.01
floating-point tolerance) plus that every referenced member id actually
belongs to the caller's household, the same "never trust a client-supplied
id beyond re-checking it" rule every other action in this file follows.
Payments may add up to less than the total; the rest is still due. A
member with no share who paid nothing is dropped from the split.
"Log as-is" on a split recurring item records the whole bill as paid by
whoever clicked it.
Editing an existing split transaction pre-fills every field from its
current `TransactionSplit` rows and replaces them wholesale on save
(delete-all then recreate in one `$transaction`), the same convention
recipe-ingredient editing already uses. `TransactionList`
(`src/components/budget/transaction-list.tsx`) shows a "Split" badge
(hover tooltip naming who paid how much) next to a split transaction's
category badge, plus an "{amount} left due" badge while part of it is
unpaid. Personal Budget's shared rows say who paid and what's left due the
same way.

**Default split (GAP-93).** A couple who split by income (60/40, 70/30)
saves it once instead of retyping every share. Each member has a
`HouseholdMember.defaultSplitWeight Int?` (migration
`20261128205203_household_member_default_split_weight`), a whole
percentage; null on every member means no default, so splits start even
as before. The owner edits it in the **Default split** card on the
Household page's Settings tab (`DefaultSplitSetting`,
`src/components/household/default-split-setting.tsx`), right after the
budget month, shown only when the household has more than one member.
One numeric field per member; before anything is saved they start as
the even whole-percent split (50/50, 34/33/33). As the owner types, the
card says what's left to assign or, in red, how far over 100 % the
shares are, and Save stays disabled until they add up to exactly 100.
"Split evenly instead" clears the default; since that wipes every
member's percentage in one tap, its toast offers **Undo** (DESIGN.md,
User control), which puts back exactly the saved weights through
`restoreDefaultSplitAction`. Contributors see the saved
split read-only with an owner-only hint. A member still at null once a
default exists (someone who joined after it was saved) counts as 0 %,
and the card flags them by name with a warning, so nobody's share is
guessed. When a member who had a share leaves, the saved shares add up
to less than 100: new splits divide by the remaining shares relative to
each other (50/30/20 minus the 50 becomes 60/40), and the card says a
member has left until the owner tops the shares back up to 100.
`setDefaultSplitAction` and `clearDefaultSplitAction`
(`src/lib/actions/default-split.ts`) get the household from
`requireHousehold()`, are owner-only, accept only whole percentages
0–100 that sum to 100, and require the submitted member ids to be exactly
the household's current members (re-checked in the database, so another
household's member id or a stale form missing a new joiner is refused),
writing with `updateMany` scoped by `householdId`.
`restoreDefaultSplitAction` (the Undo) is owner-only too and writes each
snapshotted weight scoped by `householdId`; it accepts unset (null)
members and a total under 100, since the snapshot can hold both, but
never over 100.

Every new split starts from the default: `seedShares` in
`split-amounts.ts` uses `weightedSplitAmounts(total, weights)` when any
member has a weight and `evenSplitAmounts` otherwise.
`weightedSplitAmounts` is pure and unit-tested. It works in whole cents,
truncating each share, and the last member with a non-zero weight takes
the leftover cents, so the shares always sum to the total (60/40 of
99.99 is 59.99 + 40.00) and a 0 % member never owes a stray cent. All
five places that start a split seed from it: `TransactionDialog`,
Personal Budget's "Split with household" (`useSharedSplit`),
`LogSharedExpenseDialog` without a bill to prefill from,
`PlannedExpenseDialog` and `RecurringTemplateDialog`. The member options
the budget pages pass down carry the weight. Untouched shares follow the
amount from the default (UX-111). `RecurringTemplateDialog` now follows
the amount too, so a new template, whose split every expense logged
from it inherits, starts from the default as well. With a default
saved, the share grid's heading shows **Use default split** beside
**Split evenly** (`SplitResetButtons` in `split-editor.tsx`). After
"Split evenly" the shares keep following the amount evenly, until "Use
default split" switches back. Saved splits are never re-seeded: editing
a transaction, a saved template or planned bill, a recurring template's
split carried into a logged payment, and a payment prefilled from its
bill (`prefillSplitAmounts`). Covered by `split-amounts.test.ts`,
`default-split.test.ts` and `e2e/budget-default-split.spec.ts`.

What a split dialog opens with comes from one place (MAINT-132):
`savedOrSeededShares(splits, amount, members)` in `split-amounts.ts`,
which `TransactionDialog`, `RecurringTemplateDialog` and
`PlannedExpenseDialog` all call. A saved split wins, with each share
formatted to two decimals and 0.00 for a member it doesn't name (one who
joined after it was saved); with no saved split the shares come from
`seedShares`. `TransactionDialog` passes the transaction's own split,
else the recurring template's it was logged from. Its "Paid" column
opens from the counterpart, `savedOrDefaultPaid`: a saved split's
payments, or on a new split the signed-in member having paid the whole
amount. Both are unit-tested in `split-amounts.test.ts`.

**"Who owes whom"** (`HouseholdBalances`,
`src/components/budget/household-balances.tsx`) — on the Budget page's
Insights tab, shown only when the household has more than one member.
**UX-114**, as moved by the budget redesign (Oct 2026): when something is
owed (a simplified transfer or an unpaid bill) it is on the Overview, under
Needs attention (`BudgetTabs`' `settleUp` slot), not on Insights; with
nothing owed it stays last on Insights, as a record.
Covers every split bill and repayment the household has, not just the
month on screen: a debt carries over until it's cleared. (It used to be
scoped to the selected month, so an unpaid August debt silently vanished
in September.) That is a statement about the numbers, not the queries
(PERF-12): a bill where every member paid exactly their share and nothing
is left unpaid has an all-zero position, so `loadUnsettledSplitBills`
(`src/lib/budget/load-budget-tabs-data.ts`, MAINT-10) skips it in SQL (`isSettledBill` is the tested
definition its `HAVING` clause negates), and repayments arrive as one
`groupBy` sum per payer/receiver pair (`sumTransfersByPair` is the same
reduction, tested), with only the newest 10 rows fetched for the list. The
balances, suggested transfers and "left due" list are identical to
summing the full history; the work scales with open bills, not every bill
ever split. All netting and debt-simplification logic is pure and
unit-tested in `src/lib/settle-up-calc.ts` (moved from
`src/app/dashboard/budget/` since Personal Budget uses it too):

- `computeBillPositions` splits one bill into what each member owes the
  *other members* and what's still owed *to the bill*. A member who paid
  more than their share is owed the difference; a member who paid less
  still has the difference outstanding. The shortfalls cover both the
  overpayments and the bill's unpaid remainder, split in proportion. With
  two members that's exact: pay 4000 of a 6000 bill split 3000/3000 and
  your partner owes you 1000 and the bill 2000. With three or more it's a
  fair approximation, since nothing records whose shortfall an
  overpayment was meant to cover. Money still owed to a bill is nobody's
  debt to another member.
- `computeNetBalances` nets every bill's member-to-member part plus every
  `MemberSettlement` (the payer's balance goes up, the receiver's down)
  down to one balance per member.
- `simplifyDebts` then applies Splitwise's debt-simplification pattern
  (greedily matching the largest debtor against the largest creditor) to
  reduce those balances to the **minimum number of settle-up transfers**,
  not a raw list of every individual split — e.g. if Alice paid for
  everyone and Bob separately paid Carol back for something unrelated, the
  view nets straight to "Bob owes Alice X", never surfacing Carol at all
  once her balance is zero.
- `computeMemberPosition` is one member's balance and unpaid bill share
  counting only bills and repayments dated before a given day — how
  Personal Budget works out "owed from earlier months" (see "Safe to
  spend").
- **Clear debt**: each suggested transfer has a "Clear debt" button
  opening a dialog pre-filled with the whole amount and today's date;
  lowering the amount records a partial repayment.
  `recordSettlementAction` re-checks both members against the caller's
  household and doesn't cap the amount (a rounded-up repayment is real;
  the excess just shows as a balance the other way). Below the transfers
  the card lists split bills with money still due, and the 10 most recent
  repayments, each removable (`deleteSettlementAction`) in case one was
  entered by mistake.
- **Pay with Swish** (GAP-7): when the signed-in member owes someone who
  has saved a Swish number on their Profile, that transfer also gets a
  "Pay with Swish" link next to "Clear debt". It's Swish's app-switch deep
  link, `swish://payment?data=<url-encoded JSON>` — no merchant agreement
  or API key — with `version: 1` (a number; the string `"1.0"` breaks it),
  `payee` as the Swish alias (`46` + the mobile number without its leading
  0), `amount` rounded to two decimals, and a translated message
  (`balances.swishMessage`) sanitized to the characters Swish accepts and
  capped at 50. Every field is sent with `editable: false`: leaving any
  field open also unlocks the payee, and the link is meant to pay exactly
  this debt to exactly this person. The format isn't in Swish's public
  developer docs (those only cover the merchant `paymentrequest` flow), so
  it follows the documented-in-the-wild shape — see `src/lib/swish.ts`'s
  header comment. All of it is pure and unit-tested in
  `src/lib/swish.test.ts` (`normalizeSwishNumber`, `formatSwishNumber`,
  `sanitizeSwishMessage`, `buildSwishPaymentUrl`, `swishNumbersForPayer`).
  - Only the payer sees it: the page passes the component just the numbers
    of members the signed-in member owes a positive amount
    (`swishNumbersForPayer`), and `HouseholdBalances` re-checks
    `fromMemberId === currentMemberId` before rendering a link, so nobody
    else's number reaches the browser for no reason.
  - Swish only moves SEK. The page passes `swishSupportsCurrency` the
    household's display currency (GAP-13), falling back to
    `HOUSEHOLD_BASE_CURRENCY` (`src/lib/currency.ts`, `"SEK"`) when it's
    unset, so the link shows only for a SEK or unset household. A household
    that picked EUR is taken at its word and gets no Swish link. The
    link's aria label already says "kr", so it takes the plain number
    rather than a second symbol.
  - Tapping it records nothing. The app can't see whether a Swish payment
    went through, and money changes are always an explicit action
    (BACKLOG.md's Guardrails), so a hint under the list tells the payer to
    use "Clear debt" once the money has gone.
  - **The number** is `User.swishNumber` (nullable, migration
    `20260925205015_add_user_swish_number`), stored in alias form. It's on
    `User`, not `HouseholdMember`: it's personal data the user sets once,
    and the same person in two households gets paid on the same phone.
    Only the user can set it, from the "Swish number" card on their Profile
    (`SwishNumberForm`, `updateSwishNumberAction` — user id from the
    session, blank clears it). The card says outright that the number is
    shown to household members. `normalizeSwishNumber` accepts
    `07XXXXXXXX`, `+467XXXXXXXX`, `00467XXXXXXXX` and `467XXXXXXXX` with
    any spaces, hyphens, dots or parentheses (and `+46 (0)7…`), and rejects
    landlines and foreign numbers; the form shows it back as
    `070-123 45 67`. It's part of the Profile's "Export my data" JSON
    (`profile.swishNumber`), goes with the `User` row when the account is
    deleted, and is listed on the privacy page.
- Every action that writes split transactions or repayments revalidates
  the household budget, Personal Budget and the dashboard
  (`revalidateBudgetPages`), since all three show numbers derived from
  them.

**User profile** (built)
- `/dashboard/profile` (`src/app/dashboard/profile/page.tsx`) lets the
  signed-in user edit their own `displayName`, email, and password, and
  shows a generated avatar. The page composes three independent forms
  (`src/components/profile/display-name-form.tsx`,
  `email-form.tsx`, `password-form.tsx`) rather than one form mixing
  unrelated submits — the same one-concern-per-`<form>` shape as
  `login-form.tsx`/`signup-form.tsx` — each backed by its own action in
  `src/app/dashboard/profile/actions.ts`. All three re-derive `userId` from
  `requireHousehold()`, never from client input.
  - **Avatar**: `src/components/profile/avatar.tsx`'s `UserAvatar` renders a
    circle with the user's initials (from `displayName`) on a background
    color picked by hashing a stable seed (the `userId`, not the display
    name, so the color doesn't change when someone edits their name) into
    the existing `--chart-1..5` tokens. It's entirely computed — no upload,
    no stored image, no `User.avatarUrl` column, no migration. This was the
    deliberate choice over real file upload: the codebase has no
    file/blob-storage integration at all (no S3/Vercel Blob/Cloudinary),
    and building one would be new infrastructure out of scope for this
    slice, plus a real risk on serverless deploy targets where local
    filesystem writes don't persist. A purely computed avatar needs nothing
    persisted, so there's nothing to keep in sync or migrate.
  - **Email change** (`updateEmailAction`): email is the login identifier,
    so a naive, unverified swap would be a real account-takeover path —
    anyone with a hijacked or left-open session could lock the real owner
    out just by typing a new address. The action requires the current
    password (verified with `bcrypt.compare` against `passwordHash`, same
    as the Credentials provider's `authorize` in `src/lib/auth.ts`) before
    the email changes, plus the usual format/uniqueness checks. Password
    re-verification is a deliberate choice here, not a stand-in for missing
    infrastructure: email delivery via Resend has since landed (see "Invite
    email delivery" above, and `PasswordResetToken`/`EmailVerificationToken`
    in the Data model), so a send-a-confirmation-link flow is buildable now.
    But re-entering the password already re-proves account ownership, not
    just session possession, which is the realistic threat this guards
    against — a confirmation-link flow would additionally guard against a
    hijacked *session* stealing the account outright, which is a real gap,
    but `updateEmailAction` hasn't been revisited to add it since this
    bullet was written.
  - **Password change** (`updatePasswordAction`): current password + new
    password + confirmation, hashed with the same `bcryptjs` approach
    (`bcrypt.hash(newPassword, 12)`) signup already uses in
    `src/lib/actions/auth.ts` — not a different scheme. On success the
    action calls `signOut({ redirectTo: "/login" })`, forcing
    re-authentication with the new password, since rotating a credential
    should invalidate the session that changed it. It also sets
    `User.passwordChangedAt`, which revokes every *other* session for the
    account too — see "Session revocation on password change" under
    "Access control".
  - **Re-auth throttling (SEC-6)**: `updateEmailAction`, `updatePasswordAction`
    and `deleteAccountAction` all re-prove account ownership with the
    current password before doing anything security-sensitive (see the two
    bullets above), but that `bcrypt.compare` was previously uncapped — a
    hijacked or left-open session could brute-force the hash without ever
    touching login's own rate limit. Each of the three now calls
    `checkRateLimit("reauth:<userId>", 5, 15 minutes)`
    (`src/lib/rate-limit.ts`) before comparing, keyed by `userId` only so
    attempts against any of the three actions share one budget — switching
    which action you try doesn't reset the clock. A throttled attempt
    returns the translated `profile.reauthRateLimited` string (`en.ts`/
    `sv.ts`) without ever calling `bcrypt.compare`.

### Refunds (GAP-90)

Money back for something bought lowers what its category has cost. Logged as
income it would inflate the month's income and leave the category over its
limit.

- **How it's added**: "This is a refund" on Add and Edit transaction, on both
  budgets, for an expense category. The amount is still typed as a positive
  number; a typed negative one is refused. With "Split with household" on, the
  personal budget logs a shared refund the same way.
- **How it's stored**: a negative `amount` on an ordinary `EXPENSE` row, no
  schema change, so every sum nets it out. `src/lib/refund-calc.ts` holds the
  rules (`isRefund`, `storedAmount` and its reverse `asTyped`, `canBeRefund`,
  `refundRefusal`) for both budgets. Editing a refund shows it positive with
  the switch on, and saving keeps it a refund.
- **Refused by the actions**: a refund on an income or savings category, one
  that repeats, and a payment for a recurring item or a planned bill (the link
  says that amount paid it), where the switch isn't offered either.
- **Split refunds** store every share and payment negated, "paid" being what
  each member got back (the split editor says "Received" while the switch is
  on). `settle-up-calc.ts` then reverses who owes whom with the same formulas:
  refunding a whole 50/50 bill to the member who paid it clears the other's
  debt from it. Each member's personal budget goes down by their share. Money
  not received yet is nobody's debt.
- **Safe to spend** goes up by the refund in a category without a limit. In one
  with a limit the money goes back into its envelope, rollover included, even
  when the refund takes the month below zero. A refund never counts as this
  month's bill being paid in the "this repeats" estimate, and when refunds
  outweigh the month's spending the split bar counts the difference with the
  income.
- **Where it shows**: a green "+" amount with a "Refund" badge in the list,
  also on the personal budget's shared rows. Searching 400 finds a 400 refund.
  Shares of the month's spending (the donut, "Rent is 57% of what went out")
  are of what went out before refunded categories below zero, and "less than
  usual" stops at 100%. The CSV exports keep the plain negative amount. A
  refund can't be split by category; log one per category instead.
- **Assistants** see a refund as an `EXPENSE` with a negative amount. They log
  one with `refund: true` on `add_transaction` or `add_personal_transaction`
  (GAP-111), the amount and any split still positive, and the actions refuse
  the same categories and bill payments. `update_transaction` and
  `update_personal_transaction` take positive numbers and keep it a refund.

Covered by `e2e/expense-refund.spec.ts`, and for assistants by
`e2e/mcp-budget.spec.ts`.

### Split an expense by category (GAP-101)

A supermarket trip that also bought nappies lands whole in one category.
"Split by category" on an expense's edit sheet, on both budgets, moves part
of it to another expense category. Not to be confused with "Split this
expense" above, which divides a bill between members.

- **What it does**: `splitTransactionAction` (household) and
  `splitPersonalTransactionAction` (personal) lower the original and create a
  second expense with the same date, description and, on the household
  budget, creator, in one `prisma.$transaction`. The total never changes.
  Afterwards they are two ordinary expenses, edited and deleted separately;
  splitting again covers a third category. No schema change.
- **The amount** is divided in whole cents (`divideExpense`,
  `src/lib/category-split-calc.ts`) and must leave something on both sides.
- **Two splits at once**: both can read 500, so the lowering is an
  `updateMany` whose `where` holds the amount just read. The later one matches
  0 rows, creates nothing and asks the user to try again.
- **Not offered, and refused by the action** (`canSplitByCategory`): income
  and savings, a refund (GAP-90), a row with member shares, one linked to a recurring item or
  planned bill, and any row with `isRecurring` set, even without a link:
  `computeSafeToSpend` reads the latest such amount as the category's expected
  bill. The button is also left out when there's no other expense category.
- **The form** (`SplitByCategoryForm`) replaces the edit form in the same
  dialog, opens on the amount, and says what stays ("380.00 stays in
  Groceries"). It works on the saved expense, so with unsaved edits the button
  asks to save them first. Back returns to the edit form.
- **It opens at the top** (MAINT-139), though the edit form was scrolled to
  its button: the sheet's body scrolls to 0 and the amount takes focus with
  `preventScroll`. The field's `scroll-mt-9` keeps its label in view, clear of
  the grabber, when a refused amount takes focus again from down among the
  chips.

Covered by `e2e/split-by-category.spec.ts`.

### Planned bills

A known, non-recurring bill with a due date (a car repair or dentist invoice
due 20 Nov, split 50/50) that should count as due in the household budget,
and in each participant's personal budget, until it's paid (BUDGET-8).
Expected one-off income uses the same tables (see "Planned income" below).
Planned savings and purchases without a date,
several partial payments against one bill, and reminders and push
notifications are out of scope. A bill that only concerns one person goes
on their personal budget instead (see "Personal planned bills" below).

It's its own pair of tables rather than a `Transaction.status` or a `ONCE`
`RecurringTemplate` frequency. A status column would need a filter in every
existing sum (period summary, category budgets, balances, settle-up,
exports), and a missed one would silently count unpaid money as spent.
Templates are built around per-period keys that reset each period, the
opposite of "carry forward until paid". Migration
`prisma/migrations/20261015120000_planned_expenses/`:

- **`PlannedExpense`**: `householdId`, `categoryId` (an `EXPENSE` category),
  `name`, `amount`, `dueDate`, `createdByUserId`. Due dates are calendar days
  stored at UTC noon (`parseDueDate`), so no timezone moves the day.
- **`PlannedExpenseSplit`**: one row per member with an expected share
  (`amountOwed`), unique per bill and member, cascading with both parents.
  Shares are absolute amounts that sum to the bill's `amount` (±0.01), the
  same rule as `RecurringTemplateSplit`. No rows means unsplit, which still
  counts in the household's safe to spend. Only the expectation: who really
  paid is whatever the logged transaction's own `TransactionSplit` rows say.
  When a member leaves, their share rows go with them (cascade), the same
  tradeoff as `RecurringTemplateSplit`: the remaining shares no longer sum
  to the amount. The household total is unaffected (it counts the bill's
  `amount`), and opening the bill's edit dialog shows the mismatch and
  blocks Save until the shares are fixed or the split is turned off.
- **`Transaction.plannedExpenseId`**, nullable and `@unique`. A bill is
  **paid** when a transaction links to it, so "paid" is derived and never
  stored, and the database guarantees a bill is logged at most once.

**Status** (`getPlannedExpenseStatus`, `src/lib/planned-expense-calc.ts`,
pure and unit-tested) is judged against the month on screen, not today.
`paidAt` is the linked transaction's date:

| Status     | Condition                                          |
|------------|----------------------------------------------------|
| `paid`     | `paidAt` is set and before the month's end         |
| `upcoming` | not paid, due on or after the month's end          |
| `due`      | not paid, due inside the month                     |
| `overdue`  | not paid, due before the month started             |

"Not paid" includes a payment dated after the month, so a bill due in
October and paid on 3 November is still `due` when October is viewed:
past months show what was due at the time and don't change when a bill is
settled later.

**Where it counts.**

- *Household safe to spend*: `due` and `overdue` bills, at the full amount,
  in the breakdown's due payments (see "Safe to spend"). A `paid` bill counts
  only through its transaction. Category budgets and the period summary are
  untouched: an unpaid bill is never "spent" in its category.
- *Personal budget*: `loadPersonalBudgetPosition` reads the user's
  `PlannedExpenseSplit` rows (their member ids, bill due before the month's
  end and not paid before the month's start, the Budget page's filter) and
  adds each `due`/`overdue` bill at their `amountOwed` as a shared
  due row, folded into the same "not yet logged" reduction as shared
  recurring items. Only members with a share see it.
- *Budget page* (`src/app/dashboard/budget/page.tsx`): loads bills due before
  the month's end that weren't paid before its start, plus upcoming ones, so
  the query and list don't grow with history.

**UI.** `PlannedItemList` (`src/components/budget/planned-expenses-panel.tsx`)
is the "Once" half of the Setup tab's Bills & income card (see "Budget page
layout"), bills and planned income in one list ordered Overdue, Due this
month, Upcoming and Paid (paid in the viewed month only), each row's status
a chip (overdue shows in its amount line instead). A row is one line, like
a repeating item's: its one visible action, Log payment (Log income for
income), and a "More actions for {name}" menu with Edit and, last behind a
separator, Delete (confirmed). Below `sm` Log payment moves to its own line
under the name and amount, with "…" staying top right, so a long name keeps
most of the row's width instead of stacking one word per line at 320 px
(UX-208, M1). A row with a linked payment has no Log and
its menu only Edit. That includes a past month's bill paid later: it still shows as
due there, with "Paid {date}" after its due date, since a second payment
would be refused and deleting it would silently detach the real one
(`PlannedExpenseRow.paidAt`). The dialog keeps the typed name and category
when the server rejects a save (UX-13).
`PlannedExpenseDialog` has name, amount, category (a searchable combobox),
due date and, when the household has more than one member, an opt-in
share-only split section pre-filled with `evenSplitAmounts`, the same UI
`RecurringTemplateDialog` uses rather than `SplitEditor`, whose "Paid" column
means nothing before anything is paid. `DueRecurringWidget` also lists due
and overdue bills with the same Log payment action (likewise hidden once a
payment is linked).

**Logging a payment.** Log payment opens the normal `TransactionDialog`
pre-filled (name, amount, category, planned shares, the current member as
payer) through `TransactionTemplatePrefill`, extended with
`plannedExpenseId`. Saving toasts "{name} marked as paid." rather than the
recurring item's "logged for this period".
Everything stays editable, so the transaction may differ from the plan and
one payment closes the bill at whatever amount was logged. In Personal
Budget, `SharedDueRow` gained `householdId` and an optional `logPrefill`,
left unset for planned bills. `createTransactionAction`
(`src/app/dashboard/budget/transaction-actions.ts`) sets the link only on creation
(editing a transaction leaves it alone) and rejects a bill from another
household, one already paid, or a payment in a non-`EXPENSE` category, with
localised errors (`fail()`). A race between two payments hits the unique
index, and the `P2002` on `Transaction_plannedExpenseId_key` is mapped to the
same "already paid" error. With the pg driver adapter the violated
constraint is under `meta.driverAdapterError`, not `meta.target`, so
`isPlannedExpenseTarget` checks both.

**Actions** (`src/app/dashboard/budget/planned-expense-actions.ts`, apart
from `actions.ts`, which is already 1 000+ lines): `createPlannedExpenseAction`
and `updatePlannedExpenseAction` validate with Zod (name, amount > 0, an
`EXPENSE` category of the household, a real calendar date) and the shared
split parser (`src/lib/share-split-form.ts`: shares sum to the amount,
members belong to the household); update replaces the splits wholesale in one
`$transaction` and is allowed on a paid bill without touching its
transaction. `deletePlannedExpenseAction` is a household-scoped click action.
Errors are localised through `fail()`/`zodFail()`. All revalidate the budget,
personal budget and dashboard.

**Deleting.** Deleting a bill sets its transaction's `plannedExpenseId` to
null (`onDelete: SetNull`): the transaction survives as an ordinary one.
Deleting the transaction makes the bill unpaid again. A category a bill
uses can't be deleted (the relation is `Restrict`): `deleteCategoryAction`
names the bill, as it does a recurring item, instead of failing on the
foreign key.

Covered by `planned-expense-calc.test.ts`, `planned-expense-actions.test.ts`,
the `safe-to-spend-calc` and `personal-budget-position` tests, and
`weekly-digest.test.ts`, the budget `actions.test.ts`, the export route's
test, and `e2e/planned-expenses.spec.ts` (desktop and mobile). Touches
`AUTOPILOT.md`'s human-only money areas, so the owner reviews and merges.

#### Personal planned bills

The same one-off bill with a due date on Personal Budget, for a cost that
only concerns the signed-in user (a dentist visit, a course fee). Nobody
else sees it, and it never touches a household's numbers.

- **Schema** (migration
  `prisma/migrations/20261019120000_personal_planned_expenses/`):
  `PersonalPlannedExpense` (`userId`, `categoryId` of an `EXPENSE`
  `PersonalBudgetCategory`, `name`, `amount`, `dueDate` at UTC noon) and
  `PersonalTransaction.plannedExpenseId`, nullable, `@unique` and `SetNull`,
  mirroring `PlannedExpense` and `Transaction.plannedExpenseId`. A straight
  duplicate rather than a nullable `householdId` on `PlannedExpense`, the
  convention every `Personal*` table follows. No split table: one person.
- **Status** is `getPlannedExpenseStatus`, unchanged, and paid is derived
  from the linked transaction as on the household side.
- **Where it counts.** `loadPersonalBudgetPosition` loads the user's bills
  (unpaid, or paid on or after the viewed month's start, so the query
  doesn't grow with history) and passes them to `computeSafeToSpend` as
  `plannedExpenses`: `due` and `overdue` ones are subtracted at their full
  amount as the user's own due payments, on Personal Budget and on
  Home's "You" tile, which share the loader. It also returns
  them (`plannedExpenses`) for the page.
- **UI.** The same `PlannedItemList` and `PlannedExpenseDialog` on
  Personal Budget's Setup tab, in its Bills & income card, with
  `members={[]}` (so no split section) and `dict.personalBudget`, whose
  `planned` texts drop the split ones (`PlannedDict` in `budget-dict.ts`
  makes those optional). Outstanding bills also show in the Overview's due
  strip with Log payment. Log payment opens `TransactionDialog` prefilled,
  and the toast reads "{name} marked as paid." on both budgets.
- **Actions** (`src/app/dashboard/personal-budget/planned-expense-actions.ts`):
  create, update and delete, scoped by `requireUserId()`, validated like the
  household's (`parseDueDate` now lives in `planned-expense-calc.ts` for
  both). `createPersonalTransactionAction` links a payment on creation only,
  and rejects another user's bill, one already paid, or a non-`EXPENSE`
  category; the unique-index race maps to "already paid" through
  `isPlannedExpenseTarget` (`src/lib/prisma-errors.ts`, shared with the
  household action). `updatePersonalTransactionAction` keeps a linked
  payment in an `EXPENSE` category. `deletePersonalCategoryAction` names a
  bill that still uses the category.
- **Export.** `personalPlannedExpenses` and
  `personalTransactions[].plannedExpenseId` are in the account data export.

Covered by the personal `planned-expense-actions.test.ts` and
`actions.test.ts`, `personal-budget-position.test.ts`,
`planned-expense-calc.test.ts`, the export route's test, and
`e2e/personal-planned-expenses.spec.ts` (desktop and mobile).

#### Planned income

A one-off income expected on a date: a bonus, a tax refund, a win. It
works on both budgets (household and personal) and counts in Safe to
spend in its month before it arrives, the same way a planned bill does.
Logging income that has already arrived needs nothing new: it's an
ordinary `INCOME` transaction.

- **No new table.** A planned item's type is its category's: a
  `PlannedExpense` or `PersonalPlannedExpense` in an `INCOME` category is
  planned income. The planned-item actions (both
  `planned-expense-actions.ts`) accept an `EXPENSE` or `INCOME` category of
  the caller's own and refuse a savings one as "Category not found".
  `plannedItemType` (`src/lib/planned-expense-calc.ts`) maps a category type
  to `"EXPENSE" | "INCOME"` for the rows and the calculator.
- **Never split.** A member's share of expected income would have to be
  added to their personal budget as income, which nothing reads
  (`loadPersonalBudgetPosition` only counts planned shares as costs). The
  dialog shows no split section for income, and the household actions refuse
  a split on an income category ("Planned income can't be split").
- **Status** is `getPlannedExpenseStatus`, unchanged; received is derived
  from the linked transaction, as paid is for a bill.
- **Where it counts.** `isPlannedItemCounted(status, type)` decides: a bill
  counts while `due` or `overdue`, income only while `due`, in the month it's
  expected. Income that didn't arrive may never come, and carrying it forward
  would keep promising money that isn't there, so once its month is over it
  stops counting and isn't listed in the due strip. It stays on the Manage
  tab under "Not received" (orange `attention` text and an icon, not
  destructive: it's something to look into, not money owed) with Log income,
  until it's logged or deleted. `computeSafeToSpend` adds counted income as
  expected income (`dueIncome`) under its own name. The household Budget page,
  the dashboard's household card (`loadHouseholdSafeToSpend`), the weekly
  digest and `loadPersonalBudgetPosition` all pass each item's type.
- **UI.** Planned income shares the "Once" list with planned bills on each
  budget's Setup tab, added from Bills & income's Add menu ("One-off
  income"), whose dialog offers only income categories. Its texts are
  `dict.budget.plannedIncome` and `dict.personalBudget.plannedIncome`
  (`plannedTexts` in `budget-dict.ts` picks bills' or income's): statuses
  Not received, Expected this month, Upcoming and Received, "Expected {date}", "Received {date}", the action
  "Log income" and the toast "{name} marked as received." (through
  `TransactionTemplatePrefill.plannedType`). Each panel is a region named by
  its title, so the two "Upcoming" groups can be told apart. Income due this
  month also shows in the Overview's due strip with Log income. With no
  category of its kind, the Add menu's "One-off income" (or "One-off bill")
  item is disabled with the reason under it ("Add an income category
  first"), rather than inviting a click that can't happen.
- **Logging it.** Log income opens the prefilled `TransactionDialog`, like
  Log payment. `createTransactionAction` and `createPersonalTransactionAction`
  require the transaction's category to have the planned item's type ("Planned
  income can only be logged in an income category"; a bill keeps its "can
  only be paid from an expense category"), and refuse income already received
  ("This planned income is already received"). The update actions keep a
  linked transaction on its planned item's side of the budget the same way,
  and editing a paid bill or received income can't move it between an
  expense and an income category ("A paid bill or received income can't move
  between expense and income categories"); an unsettled one can. Deleting
  a category still used by planned income names it ("used by the planned
  income …").

Covered by `planned-expense-calc.test.ts`, `safe-to-spend-calc.test.ts`,
`household-safe-to-spend.test.ts`, `personal-budget-position.test.ts`, both
`planned-expense-actions.test.ts` and `actions.test.ts`, and
`e2e/planned-income.spec.ts` (desktop and mobile). Touches `AUTOPILOT.md`'s
human-only money areas, so the owner reviews and merges.

### Budget component unification

`/dashboard/budget` (household) and `/dashboard/personal-budget` (personal)
used to each render their own copy of the same ~10 presentational
components (`TransactionDialog`/`PersonalTransactionDialog`,
`TransactionList`/`PersonalTransactionList`, etc.) — file-for-file
duplicates that had already started drifting (a Wave-1 UI fix landing on
one side and not the other). `docs/archive/PERSONAL_BUDGET_UNIFICATION.md`
is the design spike that scoped the fix into five sequential backlog items
(BUDGET-2 → BUDGET-5); this section documents BUDGET-2, the first and
largest of them.

**What merged.** Five component pairs collapsed into one file each, now
living only under `src/components/budget/`:
`transaction-dialog.tsx` (`TransactionDialog`), `transaction-list.tsx`
(`TransactionList`), `recurring-template-dialog.tsx`
(`RecurringTemplateDialog`), `recurring-templates-panel.tsx`
(`RecurringTemplatesPanel`), and `due-recurring-widget.tsx`
(`DueRecurringWidget`). The five `personal-*` equivalents under
`src/components/personal-budget/` are deleted; both pages now import the
same component. `CategoryManager`/`AddCategoryDialog` followed in BUDGET-3
(see "CategoryManager (BUDGET-3)" below), and `BudgetTabs`/
`PersonalBudgetTabs` followed in BUDGET-4 (see "BudgetTabs (BUDGET-4)"
below). `BudgetOnboarding`/`PersonalBudgetOnboarding` merged last, in BUDGET-5
(see "Personal starter categories (BUDGET-5)" below).

**What stayed separate, on purpose.** The two Prisma model families
(`BudgetCategory`/`Transaction`/`RecurringTemplate`/`RecurringTemplateAck`
vs. their `Personal*` counterparts), both `actions.ts` files, and both
`page.tsx` Server Components are untouched — the data layer is an
intentional duplication (see `PersonalRecurringTemplate`'s doc comment in
`prisma/schema.prisma`) that this merge doesn't revisit.

**How one component serves both scopes:**

- **Household-only UI (expense splitting) suppresses itself on an empty
  array.** `TransactionDialog`/`TransactionList`/`RecurringTemplateDialog`/
  `RecurringTemplatesPanel` already gated every split-related section
  behind `members.length > 1` before this merge — the personal budget page
  simply passes `members={[]}` and `currentMemberId=""`, which reproduces
  exactly what a genuinely single-member household already saw. No new
  branching was needed for this part.
- **Personal-only UI (the household link) is the mirror image: optional
  props defaulting to empty.** `TransactionList`'s `sharedRows`/
  `showHouseholdName` and `DueRecurringWidget`'s `sharedDueRows`/
  `sharedExpenseHouseholds`/`showHouseholdName` (mirroring the user's own
  share of a split household bill into their personal budget — see
  `docs/archive/PERSONAL_HOUSEHOLD_BUDGET_LINK.md`) default to `[]`/`false`
  and are only ever populated by the personal budget page; the household
  page never passes them, so that UI never renders there.
- **Server Actions are injected as props, not imported by the shared
  component.** Since the two budgets' action files stay separate, each
  component that used to `import { createTransactionAction, ... } from
  ".../budget/actions"` directly now takes `createAction`/`updateAction` (or
  `onDelete`/`onAcknowledge`/`onTogglePause`/etc. for click actions) as
  props of a plain function type (e.g. `TransactionFormAction = (prevState,
  formData) => Promise<ActionState>`, exported from `transaction-dialog.tsx`).
  Each `page.tsx` passes its own scope's actions in (since BUDGET-4, via the
  shared `BudgetTabs` for the ones it forwards).
- **One `dict` type covers both dictionary namespaces.** `BudgetDict`
  (`src/components/budget/budget-dict.ts`) lists exactly the fields these
  five components read, with the household-only (`split`, `recurring.split`)
  and personal-only (`shared`, `logShared`) groups marked optional. Both
  `Dictionary["budget"]` and `Dictionary["personalBudget"]` satisfy it
  structurally with no adapter object — a household caller's dict happens to
  have `split` populated, a personal caller's doesn't, and every read of an
  optional group is already behind a runtime condition (`canSplit`,
  `sharedRows.length`, …) that's false on the side whose dict lacks it. The
  one exception is `RecurringTemplatesPanel`'s "who acknowledged this" line
  (F7), which has no members-count-driven condition to hang off of — it
  checks `dict.recurring.acknowledgedByLabel`'s own presence instead (a
  field `personalBudget`'s dict omits outright), which is `true` exactly on
  the household side.
- **Row types stay "empty-array-safe" too, not optional.** `TransactionRow`
  keeps a required `splits`, and `RecurringTemplateRow` keeps a required
  `splits` — the personal budget page's row-mapping code supplies `[]` for
  these instead of the type making them optional,
  so nothing downstream needs an extra `?? []`.

#### Shared category totals and paused rows (MAINT-131)

The data layer stays separate, but the derivations both budgets make from it
don't have to. `src/lib/budget/category-totals.ts` holds two pure helpers
both sides call, so a fix to one (a new transaction type, a sort tie-break)
can't silently miss the other budget:

- **`categoryTotals(entries)`** takes normalized entries
  (`{ categoryId, categoryName, type, amount }[]`), groups them by
  `categoryId` within each type, sorts each list by total (largest first;
  ties keep the order a category first appeared in) and returns
  `incomeByCategory`/`expenseByCategory`/`savingsByCategory` plus their sums
  `income`/`expense`/`savings`. Each caller maps its own rows to entries: the
  household page (`src/app/dashboard/budget/page.tsx`) maps the month's
  `Transaction`s; the personal budget (`src/lib/personal-budget-position.ts`)
  maps its `PersonalTransaction`s and appends the member's shares of posted
  household shared expenses, keyed `shared:<category name>` and labelled
  with the localized "(shared)" suffix so they stay their own rows next to a same-named personal
  category. Dropping that append would silently take shared shares out of
  personal income, expense and savings.
- **`pausedTemplateRows(templates, { withSplits })`** builds the "Paused"
  section's rows from every inactive template. The household page passes
  `withSplits: true`; the personal page passes `false` and gets `splits: []`,
  per the empty-array rule above.

#### CategoryManager (BUDGET-3)

**What merged.** `CategoryManager` and `AddCategoryDialog` now live only in
`src/components/budget/category-manager.tsx`;
`src/components/personal-budget/personal-category-manager.tsx` is deleted.
Both pages import the same component with their own categories, dict, and
actions.

**Why this pair needed injected actions, not an empty array.** Unlike the
split-UI suppression trick the BUDGET-2 components use (gate a section
behind `members.length > 1`, pass `members={[]}` from the personal side),
`CategoryManager`'s only scope-specific behavior is *which* Server Actions it
calls — there's no UI section to hide. So
`createCategoryAction`/`updateCategoryAction`/`deleteCategoryAction`
(household) and their `Personal*` counterparts (personal) are passed in as
props, typed by two types exported from `category-manager.tsx`:
`CategoryFormAction` (create/update, the `(prevState, formData) =>
Promise<ActionState>` shape `useActionState` expects) and
`DeleteCategoryAction` (delete, a plain click action called from
`useTransition`). Each page imports its own `actions.ts` and passes its
three actions straight through; `category-manager.tsx` itself never imports
from either `actions.ts` file.

**Dict typing.** `CategoryManagerDict` (also exported from
`category-manager.tsx`) is a narrow structural type covering only the
`categories`/`type` dictionary fields this component reads. Both
`Dictionary["budget"]` and `Dictionary["personalBudget"]` satisfy it as-is
with no adapter object, since those two sections are already identical
field-for-field between the namespaces.

**Collateral wiring.** Deleting `personal-category-manager.tsx` meant
switching `personal-budget-tabs.tsx` from its `PersonalCategoryRow` type to
the merged `CategoryRow` (the shared BUDGET-2 components already used
`CategoryRow`). It also required threading a new `createCategoryAction` prop
through `BudgetTabs`/`PersonalBudgetTabs` and `BudgetOnboarding`/
`PersonalBudgetOnboarding` — unchanged otherwise, since their own merge is
BUDGET-4/5 — because their zero-categories empty state renders
`AddCategoryDialog` too.

#### Dropped requests on the budget pages (UX-222)

A save that never arrives (offline, a flaky mobile connection) leaves both
budget pages on screen instead of reaching the dashboard error boundary, and
says `errors.requestFailed` (M8, M5). Each page passes the text once, through
`BudgetRequestFailedMessage` (`src/components/budget/budget-form.tsx`).

- **Forms**: add and edit transaction (with "Split with household"), add
  and edit category, the recurring item, the planned bill or income, Clear
  debt, and "Log payment" on a shared bill use `useBudgetFormAction`, which
  wraps their action in `guardFormAction` (UX-210). The dialog stays open
  with an error line scrolled into view (`BudgetFormError`), and opens clean
  again after a cancelled attempt. They keep what was typed by cancelling
  React's form reset (`keepFormOnReset`): a reset also puts a controlled
  checkbox or radio back to what it was when the dialog opened, so a retry
  could have saved another category or dropped the split.
- **A dialog closed while its save is on its way**: a failure is toasted, as
  there is no form left to show it in, and one opened since keeps its own
  entry with no error. A save that goes through late doesn't close or clear
  a dialog opened since.
- **Click actions**: "Log as-is" and "Mark as accounted for" in Needs
  attention, a recurring item's mark, undo, pause, resume and delete, a
  category's delete, the starter set and the first-run currency go through
  `settleOptimisticAction`: an error toast, and the row, ticks or currency
  stay as they were. A dropped Undo on the "Added …" toast shows that
  Undo's own failure text.
- **The read-only banner's switch** toasts and stays. It redirects when it
  works, so its catch calls `unstable_rethrow` first.

`e2e/ux-222.spec.ts` aborts the Server Action requests for each.

#### BudgetTabs (BUDGET-4)

**What merged.** `BudgetTabs` and `PersonalBudgetTabs` now live in one file,
`src/components/budget/budget-tabs.tsx`; `personal-budget-tabs.tsx` is
deleted and both pages import the same `BudgetTabs`. This completes the
BUDGET-2 → BUDGET-3 → BUDGET-4 sequence from
`docs/archive/PERSONAL_BUDGET_UNIFICATION.md`. `BudgetOnboarding`/
`PersonalBudgetOnboarding` was the one pair left (merged in BUDGET-5, below);
each page builds its own onboarding element and passes it in as the
`onboarding` `ReactNode`, so `BudgetTabs` doesn't care which one it gets.

**What each budget is for (UX-110).** On phones the subtitle is hidden, so
each budget page shows one short purpose line under its title instead
(`budget.purpose`: "Shared money for {household}: rent, food, bills.";
`personalBudget.purpose`: "Only yours — no one else in the household sees
it."). The two first-run cards differ in the same way: the household card
names the viewed household, the personal card says no one else in the
household sees it. The household budget card on Home (shown once it has
categories) is the Household tile of Home's Safe to spend card (UX-HOME-4).

#### Budget page layout (budget redesign, Oct 2026)

Both budget pages share one layout, built so each tab answers one question
and the Overview fits a phone screen. It replaced a page that had grown a
card per feature (about 9 parts in the Safe to spend card, up to 17 cards on
Insights, three Add panels on Manage). No data model changed.

- **Tabs**: Overview, Setup, Activity, Insights. The URL values stay
  `overview`, `manage`, `transactions` and `insights`, so existing links and
  notifications still land. Swedish: Översikt, Upplägg, Aktivitet, Insikter.
- **Overview**:
  1. Safe to spend (`variant="compact"`): the summary line, the number and
     the daily allowance. The month-end projection, the arithmetic, the sign
     legend and the caveat sit behind "How we got this number".
  2. Needs attention (`DueRecurringWidget`): a real `h2` with a count badge.
     Categories near or over their limit (`LimitAlertList`) come first, then
     due recurring items, planned bills and income, and shared rows. Each
     due row has one Log button, with the rarer actions in its ⋯ menu. With a
     limit row listed and nothing due, the empty-state lines don't show.
     "All bills & income" goes to Setup.
  3. Settle up: on the household budget, who owes whom (`HouseholdBalances`)
     while somebody owes something; on Personal Budget, "Your household
     balance" (`HouseholdDebtsCard`). Neither shows with nothing owed.
  4. Savings goals.
- **Setup**: one Bills & income card (`BillsAndIncomePanel`) with one Add
  button. Its menu asks "Repeats regularly", "One-off bill" or
  "One-off income" and opens the recurring item, planned bill or planned
  income dialog. Repeating items (`RecurringTemplateList`) list due, then
  accounted for, then logged, then paused, each with a status chip. A due
  item is logged from Needs attention, not here; "Mark as accounted for" is
  in its menu, and an accounted-for item keeps Undo. One-off items
  (`PlannedItemList`) follow under "Once", one line each like a repeating
  item: a status chip, Log payment or Log income while unpaid, and the same
  ⋯ menu (Edit, then Delete apart). Then Categories, and on Personal Budget
  the budget month setting.
  Each Setup card says what it is in one line and keeps the longer
  explanation behind a native-`<details>` "Learn more" disclosure
  (`LearnMore`, UX-174), so the tab opens on the data, not on paragraphs.
  With no category at all, Add is disabled and the card says so in place of
  its empty text: "Add a category under Categories below first, then you can
  add bills and income here." (`billsAndIncome.needsCategory`). Without an
  expense or income category, the menu keeps "One-off bill" or "One-off
  income" disabled with the reason under it (`needsExpenseCategory`,
  `needsIncomeCategory`), so the menu offers the same three choices every
  time and the missing one explains itself. The dialogs open through dialog
  handles (`openLazyDialog`), not hidden triggers, and closing one returns
  focus to Add (a row's dialogs return it to the row's ⋯ button), via the
  dialogs' `finalFocus` prop.
- **Activity**: the transaction list, unchanged.
- **Insights**: "{Month} at a glance", "This month" (one breakdown at a
  time, see "Period summary"; its Expenses/Income/Savings switch is the
  compact `Tabs` size, smaller than the page's tab bar so it doesn't read
  as a second row of page tabs, 44 px to touch on phones through a hit
  area past the pill, and each breakdown is a `tabpanel` labelled by its
  tab), "Income vs expenses" (`IncomeVsExpenses`) and "Fixed income &
  costs" (`FixedBudgetSummary`).
  - "{Month} at a glance" (`MonthAtAGlance`, `src/lib/month-comparison.ts`)
    leads the tab. It sat on the Overview until the design review (Oct
    2026), which found it made the Overview too long for a phone (M6). It
    compares income logged, spent, saved and "Not spent or saved" with the
    month before. Each row has this month's amount, the change in words and
    a pair of bars, this month (`chart-4`, the emphasis colour) over last
    (`muted-foreground` at 40%). The change is "8% less", "About the same"
    within ±5% or "New this month" from nothing; "Not spent or saved"
    changes by an amount ("1,200.00 less", `amountChangeOf`), since near
    zero or below it a percentage blows up. The bars share one scale
    across all four rows, are square at the baseline with a 4 px rounded
    end; the rows themselves are capped at 42 rem so each change stays
    beside its bars on a wide screen. A line under the title says the
    card counts what was logged, while Safe to spend also counts what's
    still due; the last row isn't called "Left over" so it isn't read as
    Safe to spend. Month names are capitalised where they start the
    heading or stand alone (Swedish `Intl` gives "oktober"). While the
    month is running, the previous one is cut at the same day of its
    period ("Compared with September up to the same day",
    `previousCutoff`); a finished month is compared with the whole one
    before. The change is neutral text with an arrow, never red or green.
    Under it, "What stands out" names the expense category furthest above
    its usual and the one furthest below (`standOuts`, over `usualFor`, so
    nothing under 10%, and up to the same day while the month runs). The
    household page reads last month from its lookback window; Personal
    Budget adds the user's share of last month's shared bills (one
    `TransactionSplit` query, shared with "Income vs expenses"), since this
    month's totals include them. Hidden when neither month has anything
    logged.
  - "Income vs expenses" (GAP-98, `IncomeVsExpenses`) answers "are we
    spending more than we earn, month after month?" for the 6 months ending
    at the viewed one, on both budgets. It counts everything logged, one-offs
    included, and its subtitle says so, since the fixed chart under it counts
    only what was logged against recurring items. Each month has income
    (`CONTEXT_FILL` grey) beside expenses (`FLOW_FILL.spent`) in the shared
    `BarChart`. Beside the readout stand that month's "Not spent or saved"
    (income less expenses and savings, as in "at a glance") and, once a month
    other than the viewed one is picked, "See {month}", a link to Insights
    for it. Savings aren't expenses and have no bar.
    `monthlyTotalsOf` (`month-comparison.ts`) groups the entries into months
    cut by the budget month start day and sums each with `totalsOf`. The
    household page reads its lookback window; Personal Budget adds the user's
    share of shared household bills for all 6 months, so each month matches
    the page's own totals. Hidden when fewer than 2 of the months have income
    or expenses (`hasMonthsToCompare`). Covered by
    `e2e/income-vs-expenses.spec.ts`.
  - The fixed card is one sentence about the plan, its recurring items
    ("Planned each month: {income} in and {costs} out, so {net} is left
    over", or "{net} more goes out than comes in" for a deficit), a status
    line with an icon, the savings line, then the trend chart under "Logged
    against these items each month". The two can differ (a bill logged at 12,399
    against a planned 12,000), so each says which it is. The
  per-item breakdowns sit behind "See what's in it": on Personal Budget
  they're the one place the user's share of each shared bill is listed
  (BUDGET-7). The household budget's grocery analysis (`CostAnalyzer`) sits
  behind a "Grocery prices, stores and waste" disclosure. `?prices=1` opens
  it, which a price-spike notification's link sets. With nothing owed,
  who owes whom is last, as a record.
- **Repeats switch (UX-179)**: the Add transaction sheet (household and
  Personal Budget) has a "Repeats" switch. On save, `createTransactionAction`
  / `createPersonalTransactionAction` also create a monthly recurring item
  (Bills & income) from the row, named by its description (else its
  category), with the same amount and category and the transaction's day of
  month as the due-day hint, and link the row to it
  (`recurringTemplateId`), all in one database transaction. This period then
  reads Logged under Repeating, not Due. A split bill's shares carry onto
  the household item. Not offered on an edit, on a payment logged from a
  recurring item or planned bill, or on a shared expense logged from the
  sheet. A saved repeat shows no Undo, since Undo would remove only the row
  and leave the item Due. Covered by `e2e/transaction-repeats.spec.ts`. It
  picks a category by tapping the visible chip, which waits for the phone
  sheet to stop sliding and resizing; a forced `check()` on the hidden radio
  skipped that wait and sometimes left it unchecked (MAINT-97).

#### Personal starter categories (BUDGET-5)

A fresh personal budget offers a one-click starter set through the same
`StarterCategoryPicker` as household onboarding, so the first screen is no
longer a blank "add a category" form. The set is short and for your own
money, not the household's (`personalBudget.starterCategories`): Salary
(income), Eating out, Subscriptions, Clothes, Fun money (expenses) and
Savings, in English and Swedish. All start selected; deselect what you don't
want, then "Add {n} categories" creates them in one batch and the first-run
card goes away. `createPersonalStarterCategoriesAction`
(`src/app/dashboard/personal-budget/actions.ts`) is the personal twin of
`createStarterCategoriesAction`: Zod-validated (1-20 items), scoped by the
caller's `userId`, names deduped case-insensitively against the user's
existing categories and within the batch, no limit/rollover/goal set.

**Onboarding merge.** `PersonalBudgetOnboarding` is deleted; both pages render
`BudgetOnboarding` (`src/components/budget/budget-onboarding.tsx`), passing
their own dictionary slice, formatted `body`, create-category and
starter-category actions. The household-only currency row is the optional
`currency` prop (the personal budget has no currency of its own). The picker
takes its create action as a prop instead of importing the household one.
This finishes the BUDGET-2 to BUDGET-5 sequence. Tested in
`e2e/personal-starter-categories.spec.ts` and the personal `actions.test.ts`.

**Shared costs before a personal budget exists (UX-112).** A member with no
personal categories but a share of a split household expense (or a balance
with the other members) sees a "Shared with your household" card above the
"Let's set up your budget" prompt, on the personal Overview and on Home. It
shows their share of this month's split expenses (`summarizeSharedCosts`,
`src/lib/shared-costs-summary.ts`: expenses only, their own share, never the
whole bill; on the personal page's past months the row is labelled "Your
share in {month}" rather than "this month") and the same "Your household balance" lines Safe to spend uses
(`HouseholdDebtsList`, extracted from `SafeToSpend` so the two can't drift),
with a link to the Transactions tab. Once they have categories the card goes
and Safe to spend carries the balance as before. There is no separate
shared-expense button (UX-178): Add transaction carries a "Split with
household" switch, see "Split with household from Add transaction". With no
personal categories Add transaction is the outline, inline action (UX-153, it
doesn't float, and its split switch is on and fixed, since a shared expense is
all it can add): the starter-set card's button is the one solid primary, and
once there are categories Add transaction is. Tested in
`e2e/ux-112.spec.ts` and `shared-costs-summary.test.ts`.

**Split with household from Add transaction (UX-178).** On Personal Budget
the Add transaction sheet has a "Split with household" switch (shown when the
user belongs to a household with more than one member; new transactions
only). On, the sheet logs a household expense instead of a personal one: the
category chips become that household's, a household select appears when the
user is in several, and a summary reads "Paid by you, shared with {members}."
with "{name}'s share {amount}" per other member (an even split of the amount)
and a Change button that opens the same `SplitEditor` grid for uneven shares
or partial payments. Save posts through
`createSharedExpenseFromPersonalBudgetAction`, the write
`LogSharedExpenseDialog` always used, so it is a real household Transaction
with splits, listed on the household budget and counted in the other
members' debt. State lives in `useSharedSplit`
(`src/components/budget/shared-split-section.tsx`). The old "Add shared
expense" button next to the tabs is gone; `LogSharedExpenseDialog` remains
only for "Log payment" on a shared bill's due row. Tested in
`e2e/ux-178.spec.ts`.

**Scope-specific props.** The spike's "make `costAnalyzer`/`balances`
optional `ReactNode`s" framing no longer applied: the later four-tab UX pass
had already moved cost analyzer and balances into the `insights` node the
household page builds, so no slot for them is left in `BudgetTabs`. What
`BudgetTabs` does read directly got explicit optional props, following the
BUDGET-2 empty-array-safe convention: `members`/`currentMemberId`
(household; default `[]`/`""`) and `sharedDueRows`/`showHouseholdName`/
`sharedExpenseHouseholds`/`logSharedDialogDict` (personal; default
`[]`/`false`/`[]`/`undefined`). `basePath` replaces the route each old
component hardcoded. The four Server Actions it forwards
(`createTransactionAction`, `updateTransactionAction`,
`onAcknowledgeTemplate`, `onLogTemplateAsIs`) are injected by each page, as
for the BUDGET-2 components.

**Dict typing.** `BudgetTabsDict` (exported from `budget-tabs.tsx`) is
`BudgetDict` plus the root-level fields this file reads (tab labels,
`addTransaction`, the month-navigation labels and `safeToSpend`). Both
`Dictionary["budget"]` and `Dictionary["personalBudget"]` satisfy it as-is.

**No "Manage categories" button on either side.** The spike flagged
personal budget as missing household's persistent "Manage categories" button
next to the tab bar. That gap is gone: the four-tab pass gave Categories its
own section in the Manage tab on both pages, which is the stable home the
button existed to provide, so neither page gets the button.

**Tabs, primary action and charts (UX-23).** The shared `Tabs` bar scrolls
sideways (no wrapping, scrollbar hidden), so on a 320 px phone "Insights"
never sits alone on a second row; Meal Planning gets the same behaviour.
"Add transaction" is only rendered once a category exists (the onboarding
card is the next step until then) rather than as a disabled primary. On
Overview, Safe to spend comes before the due-recurring widget. The starter
category chips are left-aligned and a selected chip also shows a check mark
(not colour alone). `FixedBudgetSummary`'s trend bars show each month's
income, expense and savings without hover (since UX-39 through the shared
`BarChart`, below). Deleting a
transaction hides its row at once with Undo (UX-49), and recurring-row
titles wrap instead of truncating. Covered by `e2e/ux-23.spec.ts`.

**Scroll affordance on the tabs track (UX-170).** When the shared `Tabs`
track can scroll sideways (320 px, 200 % text), it fades out at the edge
with more tabs behind it (a 24 px mask, so any background works) and opens
scrolled to the active tab (measured from the track's own rect, since
`offsetLeft` counts from a positioned ancestor and used to scroll a narrowed
track to its last tab), so a clipped "Insi" reads as "more this way".
The fade follows the scroll position and the track's size, and is mirrored
in `data-fade` (`start`/`end`/`both`, absent when everything fits). The
compact in-card switch doesn't scroll and is unchanged. Covered by
`e2e/ux-170.spec.ts`.

**The open tab is in the URL (phone pass, Oct 2026).** `BudgetTabs` reads
the tab from `?tab=` with `useSearchParams` (`parseBudgetTab` in
`src/lib/budget-url.ts`; anything unknown is Overview) and writes it with
`history.replaceState` (Overview drops the param), the same pattern as
Meal Planning's tabs: switching tabs refetches nothing, a reload or a
browser back reopens the same tab, and a link (Personal Budget's "Settle
up", a price-spike notification) lands on its tab. It used to be client
state seeded from the param once, and `MonthNavigator`'s links dropped it,
so paging months from Transactions bounced back to Overview. Covered by
`src/lib/budget-url.test.ts` and `e2e/budget-month-tab.spec.ts` (both
pages).

**Transaction rows (phone pass, Oct 2026).** Below `lg` (1024 px)
`TransactionList` lists the month as compact rows (about 56 px, twice as
many per screen as the old two-line cards) under a header per day:
"Today" / "Yesterday" from `Intl.RelativeTimeFormat`, otherwise weekday
and date in the viewer's language with no year, and that day's net
(income minus expenses and savings) on the right (`groupByDay` and `dayHeading` in
`src/lib/budget-transaction-days.ts`). A row's day is the UTC calendar
date of its stored `date` (forms store a picked day as UTC midnight);
"Today" is the viewer's local day, rendered from the server's `todayKey`
and swapped for the browser's after hydration (`useSyncExternalStore`), so
the two can't mismatch. Each row is one button: the description as its
title (the category name when there's none), then the category and the
recurring/split/left-due badges in caption size, and the amount on the
right in `tabular-nums`. Tapping it opens the edit sheet, which now ends
in "Delete transaction" (with Undo, UX-49), a footer away from
Save; swiping left offers Edit and Delete with Undo (see "Swipe row
actions"). Shared rows on Personal Budget keep the same layout but stay
read-only, with only their "View in {household} budget" link. Amounts
follow DESIGN.md's colour rules in both layouts: income
`success` with a plus, expenses `foreground` with a minus, savings
`foreground` with an arrow (no more red for every expense or `chart-2`
text). The table keeps its per-row edit and delete buttons and
drops the year from its dates. "Export CSV" moved from the top of the tab
to below the list. Covered by `src/lib/budget-transaction-days.test.ts`,
`e2e/budget-transaction-rows.spec.ts` and `e2e/swipe-rows.mobile.spec.ts`.

*Compact rows below `lg`, table from `lg` (UX-223).* The table used to take
over at 640 px, as the inventory's once did (UX-141). With the sidebar open
on a tablet (810 px) or a phone in landscape (863 px) it was wider than its
column, so the amount was cut off and Edit and Delete were off the screen.
Those widths now keep the compact rows on both budgets; a mouse, which can't
swipe, opens the edit sheet and its Delete by clicking the row. On a touch
screen wide enough for the table, its Edit and Delete sit 8 px apart (M3).
`e2e/ux-223.spec.ts` runs in the `tablet` and `landscape` projects too and
asserts it, with the ends of the band (640, 1023 and 1024 px).

*Nothing cut off or covered (GAP-90, M9).* A compact row's second line wraps:
on a shared refund, whose two badges fill it in Swedish, who received the
money goes on a line of its own. With the text zoomed so far that the left
side would get less than 8 rem, the amount moves below it.
`e2e/expense-refund.spec.ts` checks both budgets in Swedish from 320 px and at
200% text.

**Controls wait for data (UX-171).** A control with nothing to act on is
left out until there is something: the meal-plan search field stays hidden
until any week holds a planned meal (`hasPlannedMeals`, one `findFirst`
in the planner page), "Mark all as read" until there is a notification, and
"Export CSV" on the household and personal budget Transactions tabs until
the month has a transaction. An empty week's empty state also offers a
secondary "Fill empty days" button (only with recipes to fill from, next to
its one primary) and its copy points to the ⋯ menu for Copy last week only.
Covered by `e2e/empty-states.spec.ts`.

**Category filter and drill-down (phone pass, Oct 2026).** The
Transactions tab opens with a category select ("All categories" or one
category; its own full-width row on a phone, M1), stored in `?category=`
with `history.replaceState`, so it filters at once without a refetch and
survives a reload; `MonthNavigator` keeps it when paging months. While a
filter is on, a "Clear filter" link shows (a link, so it also works in
the read-only household view where the select is disabled with every
other control), shared rows on Personal Budget are left out (they belong
to a household category), and a category with nothing that month gets
"Nothing logged in {category} this month." with the same Clear. Every row
of the income, expense and savings breakdowns in `PeriodSummary` is a link
(whole row, chevron, at least 44 px) to that month's Transactions filtered
to the category (`categoryHref`, built by `budgetHref`). The id is only
honoured when it names one of the categories the server loaded for the
signed-in household or user (`resolveCategoryFilter` in
`src/lib/budget-url.ts`): anything else, another household's id
included, is no filter, and no query ever runs on it. Rows that aren't
the viewer's own categories (Personal Budget's "(Shared)" rows,
`FixedBudgetSummary`'s recurring items) stay plain. Covered by
`src/lib/budget-url.test.ts` and `e2e/budget-category-filter.spec.ts`.

**Search the month's transactions (GAP-63).** Above the category select,
the Transactions tab has a Search field (`SearchInput`: `type="search"`,
`enterKeyHint="search"`, `autoComplete="off"`, 16 px text and a 44 px
field on a phone). It filters the rows already loaded for the month on
screen, client-side, so nothing refetches, and it combines with the
category filter. A row matches on a case- and accent-insensitive
substring of its description or category name, or, when the whole term
is a number written with a comma or a dot ("340", "340,50"), on an
amount equal to it to the cent (so "34" does not find 340). The term
lives in `?q=` (written with `history.replaceState` like the category,
read once on the first render, carried by `MonthNavigator`), so a reload
keeps the list narrowed. Period totals and Insights are unaffected; only
the list and its day headers narrow. No match shows "No transactions
match “{query}”." with a "Clear search" button; the field's own x clears
it too. Cross-month search is not built in the app (an assistant can
search any dates, see "MCP server"). In the read-only household view
the field is disabled with every other control. Covered by
`src/lib/budget-transaction-search.test.ts`, `src/lib/budget-url.test.ts`
and `e2e/budget-search.spec.ts`.

**One Overview, nothing twice (phone pass, Oct 2026).** Overview used to
run to about five phone screens, with income, expenses and what's left
shown three times and the due list twice. Now it is Safe to spend, the
due widget and savings goals:

- `SafeToSpend` takes `variant="compact"` here: the summary sentence, the
  number, the projection, then one totals line (income, expenses,
  savings) and a "How we got this number" disclosure (`<details>`) that
  holds the full arithmetic, the caveat and the "Still due this month"
  list. Due amounts in the list
  are plain text (income stays `success`).
- `DueRecurringWidget` is the one list of what's due, one compact row per
  item: the name, then amount and category in caption size, a "Log" button
  (opens the prefilled transaction sheet) and a "More actions for {name}"
  menu holding "Log as-is" and "Mark as accounted for". Three buttons per
  item used to wrap each one to about 370 px on a phone. A long name or
  category wraps in full in every due row (recurring, planned and shared),
  as on Setup, with no `title` tooltip, which touch can't open (UX-216,
  M9). Covered by `e2e/ux-216.spec.ts`. At large text the actions of a
  recurring or planned row drop to their own line (UX-224, "200% text size").
- `PeriodSummary` moved to Insights (see "Period summary").

Covered by `e2e/budget-overview.spec.ts`.

**Manage on a phone (phone pass, Oct 2026).** A recurring item is one
line: name, then amount, frequency, due day and category in caption size,
its one action ("Log" when due, "Undo" once accounted for, "Resume" when
paused, none once logged) and a "More actions for {name}" menu with Mark
as accounted for (due items), Edit, Pause and, last behind a separator,
Delete (confirmed). Five buttons used to wrap, leaving pause and delete
alone on a second line beside each other. Edit and Delete open from the
menu through dialog handles, since a dialog inside the menu would unmount
as it closes, and closing either returns focus to the ⋯ button. A category chip is
now one button (named "Edit {name}") that opens its edit sheet, which
ends in "Delete {name}" with its confirm dialog, a footer away from Save;
the chips dropped their own pencil and bin (delete right beside edit, M2)
and the `12rem` cap that cut off names like "Kids activities" with room
to spare, so a name only truncates when it's wider than the row. Covered
by `e2e/budget-manage.spec.ts` and `e2e/ux-19.mobile.spec.ts`.

**The first phone screen (phone pass, Oct 2026).** On a phone both budget
pages hide the subtitle under the title, and the month bar and tab bar sit
12 px apart as one block (sections below keep `space-6`), so the title,
month and tabs no longer take ~40% of the first screen. The floating "Add
transaction" (`PrimaryAction`) is clear of the end of the Transactions tab
once it's scrolled to the bottom, thanks to `main`'s extra bottom padding
when it holds a primary action (layout.tsx). Covered by
`e2e/budget-chrome.mobile.spec.ts`.

**Budget charts (UX-39).** Both budgets draw every chart from one small kit
in `src/components/charts/` (plain CSS bars and inline SVG, no chart
library), so household and personal never diverge:

- `BarChart` (client): `FixedBudgetSummary`'s trend ("Fixed income and
  costs by month"), `IncomeVsExpenses` and `CostAnalyzer`'s grocery spend. The fixed trend is
  `stacked`: one column per month, its income split into costs, savings and
  what was left over (from the baseline up), with "Income" named first in
  the readout (`totalLabel`, each group's `total`), so how much a month left
  is the height of its top part. A part at or below zero draws nothing, and
  the readout still prints it (a negative "Not spent or saved" when costs
  and savings ran past income). It counts only transactions logged against
  recurring items ("Logged against these items each month"), so it can
  differ from "at a glance", which counts everything logged; the Savings
  part and its key entry are left out when no month has any. Each month is one button the full height
  of the chart, at least 44 px wide and 8 px apart (M3); tapping selects it
  (`aria-pressed`) and a readout above the bars shows that month's value
  per series with its colour dot, which doubles as the legend. The readout
  follows hover and focus, so it isn't a live region; a visually hidden
  `role="status"` line announces a month only once it's picked (design
  review, Oct 2026: hover made screen readers chatter). The stacked parts'
  2 px gaps come out of the column's height, so a full column ends on the
  top line. A series can carry a fixed `fill`: the fixed trend's parts use
  the money-flow colours (costs `chart-1`, savings `chart-3`, left over
  `chart-5`), the same as Safe to spend's split bar.
  The latest month starts selected and scrolled into view, so nothing is
  hover-only. Each button's accessible name carries its values, and the
  whole series is also a visually hidden table (`sr-only`, captioned with
  the card title). Chart redesign (Oct 2026): a scale of solid hairlines at
  0, half and a clean top (`niceCeiling`: 30K, not the tallest bar),
  labelled in compact numbers in a gutter that stays put while the bars
  scroll; bars at most 24 px wide (10 px each when grouped), 2 px apart,
  with 4 px rounded tops; months before the first one with data are left
  out (`trimLeadingEmpty`); with a mouse, pointing at a month previews its
  values in the readout (tapping still selects). `aside` puts a card's own
  content beside the readout (under it below `lg`), told which month the
  readout shows and which is picked (GAP-98).
- **"Vs usual"** (chart redesign, Oct 2026): each expense row in
  `CategoryBreakdown` says how this month compares with the category's
  usual — "18% more than usual", "12% less than usual", or "About as usual"
  within ±10% — with a trend icon, in muted text (more isn't wrong by
  itself; the limit says when it is). "Usual" is the average of the earlier
  months in its six-month history that had any spending (`vsUsual` over
  `withSpendHistory` in `src/lib/chart-calc.ts`, from the household page's
  12-month lookback window or the personal page's whole history); a row
  with no earlier spending says nothing. While the viewed month is running
  the comparison is like for like (design review, Oct 2026): every earlier
  month is cut at the same day of its period (`historySoFar`, from
  `withSpendHistory`'s `today`), so twelve days of October aren't measured
  against whole Septembers; once the month is over, whole months compare.
  The breakdown rows, the donut's notes and "What stands out" all read it
  through `usualFor`, so they agree. It replaced a per-row sparkline,
  which showed a shape and left the meaning to the reader. The expenses
  card opens with one sentence on its point: "{name} is {percent}% of what
  went out."
- `DonutChart` (client, the owner's ask, Oct 2026): Insights' "Expenses
  by category" opens on a donut of where the month's spending went. Six
  slices at most: the five largest categories and the rest folded into
  "Other" (its notes list what it includes), with a gap of the card between
  slices. Colour is emphasis, not identity (design review, Oct 2026: by
  rank, a category changed colour when another overtook it, and teal meant
  Transport here and Saved on Safe to spend): every slice is one grey
  (`muted-foreground` at 40%, "Other" lighter at 20%) and only the picked
  slice, or with nothing picked the largest, is `chart-4`, which no money
  flow uses. Nothing picked, the hole shows "Spent this month" and the
  total (proportional figures, not tabular); picking a slice — on the
  chart, or its row in the key below, a 44 px button with swatch, name,
  share and amount (`aria-pressed`) — lifts it into the accent and puts its
  name, amount and share in the hole, with its notes (its limit and status,
  how it compares with usual) in a `role="status"` panel under the chart
  and "See transactions" (Activity filtered to it) and "Show all" beside
  it, outside the live region. A note near or over the limit is in
  `warning` / `destructive` with the warning icon, and that category's key
  row carries the icon too (with "Almost at limit" / "Over limit" for
  screen readers), so it shows before anything is picked. Key rows never
  dim. "Pick a slice or a name…" is the hint, not "Tap": it works with a
  mouse and keys too. Picking it again or "Show
  all" goes back. The SVG is `aria-hidden`; the key carries the same
  choices for touch, keyboard and screen readers. The rows with their limit
  meters fold under the donut behind "All categories, with limits"
  (`CategoryBreakdown`'s `figure` and `collapseLabel`), so the categories
  aren't listed twice.
- `Sparkline`: `CostAnalyzer`'s price trends. One quiet colour
  (`muted-foreground` at 45%), with only the latest point marked, in
  `primary` with a ring of the card's colour.
- `ProjectionChart`: Safe to spend's projected end-of-month line (see "Safe
  to spend"), in `primary`, with a 10% wash under the days so far, a
  hairline at today, a ringed dot on today's value and a hollow one on the
  projected month end.
- `CategoryBreakdown` rows are meters: name and amount on one line (the
  amount under the name where there's no room for both, UX-224), the bar
  (and sparkline) under them, and "Limit {limit}" with its status under that.
  The fill is neutral until near (`warning`) or over (`destructive`) the
  limit, each on a track tinted from its own colour, and status always
  carries the warning icon. Savings goals use the same meter in `chart-3`,
  the "saved" flow colour.
- `AnimatedNumber` (client): Safe to spend's number counts to a new value when it
  changes (600 ms, eased out), always in `tabular-nums`. The first render
  is the real value, as the server sent it, so a page load never flashes a
  wrong number; under `prefers-reduced-motion` the number just changes.
- Colours come from `chart-colors.ts`, for marks only (DESIGN.md, Colour),
  in three models. Money flows have one fixed colour each wherever they're
  drawn (`FLOW_FILL`: spent `chart-1`, saved `chart-3`, due `chart-2`,
  kept for limits `chart-2` at 45%, left over `chart-5`). A chart about one
  item against its context uses emphasis (`EMPHASIS_*` `chart-4`, the rest
  `CONTEXT_*` grey): the donut and "at a glance"; "Income vs expenses" uses
  the same grey for income, beside expenses in their flow colour. Anything else takes
  `chart-1` … `chart-5` in series order. They're checked with the
  dataviz palette validator: in light all five sit in its lightness band;
  in dark they were stepped down to OKLCH L 0.64–0.66 (chart redesign,
  Oct 2026) so no series outshines another, all still 3:1 on the card.
  `chart-2` (honey) is 2.9:1 on the light card, which the validator allows
  because every value also has a visible label (the readout) and a table.

Covered by `src/lib/chart-calc.test.ts` and `e2e/ux-39.spec.ts`.

## Data export (CSV)

Three "Export CSV" buttons — inventory, one shopping list, and budget
transactions — each a plain `<Link>` (styled as a `Button`,
`src/components/export/export-button.tsx`'s `ExportButton`, shared
across all three) pointing at a Route Handler that streams that household's
own scoped data as a `.csv` download. No client-side JS is involved in the
download itself: the browser's native handling of a
`Content-Disposition: attachment` response does the work, so the button
needs no loading state and degrades to a plain link with JS disabled.

`ExportButton` is a generic `{ href, label }` link-styled-as-button, not
CSV-specific despite this section's name — the Profile page also has its
own "export my data" button (`src/app/dashboard/profile/export-data/route.ts`)
that reuses the same component for a `.json` (not `.csv`) download of just
the signed-in user's own data, downloaded as `squirrel-my-data-<date>.json` (UX-77) (profile fields, household memberships, and
personal-budget data — deliberately excluding household-*shared* data like
`InventoryItem`/`Transaction`, which the three CSV exports below already
make reachable to anyone with household access).

**"Export my data" contents** (SEC-10). The JSON has these top-level keys,
pinned by a key-path inline snapshot in `route.test.ts` so any change to the
shape is deliberate:
- `profile` (email, display name, created/verified dates, Swish number) and
  `preferences` (`locale`, `theme`, `weeklyDigestEnabled`,
  `inventoryViewPrefs`). Never `passwordHash` or `passwordChangedAt`.
- `householdMemberships`: household name, role, joined date.
- `pushSubscriptions`: one per browser with the push service's origin
  (e.g. `https://fcm.googleapis.com`), created date, quiet hours and time
  zone. The full `endpoint` URL and the `p256dh`/`auth` keys are left out:
  together they let anyone push to that device, an export file tends to
  get emailed and synced, and they're random browser-minted values rather
  than information about the user.
- `personalBudgetCategories` (with `id`), `personalTransactions`,
  `personalRecurringTemplates` (with `id` and acknowledgements),
  `personalPlannedExpenses` (with `id`). The ids are there so `categoryId`,
  `recurringTemplateId` and `plannedExpenseId` references resolve.
- The user's own part of shared features, each with the household name and
  just enough of the parent row to be readable: `householdNotes` they
  wrote; `householdTasks` assigned to or last completed by them
  (`assignedToMe`/`completedByMe`, no rotation list, since a task keeps only
  its latest completion this is all the task history there is);
  `householdEvents` (GAP-35) that are for them or that they added
  (`forMe`/`addedByMe`, never another member's name);
  `transactionSplits`, `recurringTemplateSplits` and `plannedExpenseSplits`
  (their share of a split bill plus the bill's description/name, amount and
  date or due date);
  `memberSettlements` they paid or received (`direction`, the other
  member's display name, amount, date). Other members' shares and the
  household's full transaction list stay out.
- `invitationsSent`: the invite links the user made (household name,
  created, expiry and accepted dates), since UX-62 records who made each
  link. The `token` is left out: an unused one lets anyone join the
  household.
- `agentTokens` (MCP-8): the user's AI-assistant access tokens (name,
  display prefix, household name, created and last-used dates). The query
  `select`s only those columns, so `tokenHash` is never read, let alone
  exported.
- The response sends `Cache-Control: private, no-store`, so no shared or
  browser cache keeps a copy.

- **Route Handlers**: `src/app/dashboard/inventory/export/route.ts`,
  `src/app/dashboard/shopping-list/[id]/export/route.ts`, and
  `src/app/dashboard/budget/export/route.ts` each re-derive the household via
  `requireHousehold()` — never a client-supplied id — the same as every page
  and Server Action in the app. The shopping list export additionally
  re-looks-up the list scoped by `householdId` (mirroring the detail page's
  own query) and 404s via `notFound()` if the `[id]` doesn't belong to the
  caller's household.
- **What's exported**: inventory exports every `InventoryItem` (name,
  category, quantity, unit, location, low-stock threshold, last known
  price); a shopping list export is that list's items (name, quantity,
  unit, estimated price, purchased yes/no, and GAP-5's note — last, so a
  consumer of the older five-column file keeps its column positions); the
  budget export is every
  `Transaction` in the **current calendar month** — the same
  `[monthStart, monthEnd)` window `PeriodSummary` already computes on the
  budget page, not the household's full transaction history — with date,
  category, type, amount, description, and recurring (yes/no).
- **CSV building**: `src/lib/csv.ts` (`buildCsv`/`csvResponse`) is a small
  hand-rolled helper — no library needed for this shape of data, and none
  was already installed for CSV per ground rule 9. `buildCsv` quotes/escapes
  a field (doubling internal quotes) only when it contains a comma, quote,
  or newline, and joins rows with CRLF per RFC 4180. **Numeric fields are
  never run through `Intl.NumberFormat`/locale formatting** — unlike the
  rest of the app's on-screen `createMoneyFormat` convention (which adds
  GAP-13's currency symbol when one is set),
  several locales this app supports (Swedish) use a comma as the decimal
  separator, which would collide with CSV's own comma delimiter and corrupt
  the file; plain `.`-decimal numbers keep the export parseable by any
  spreadsheet tool regardless of the viewer's locale. `buildCsv`/
  `escapeCsvField` are pure and unit-tested in `src/lib/csv.test.ts`.
- **Filenames**: `Content-Disposition: attachment; filename="..."` uses a
  translated prefix (`dict.export.<area>.fileNamePrefix`) plus a date/list
  slug for uniqueness — e.g. `inventory-2026-09-05.csv`,
  `shopping-list-weekly-groceries.csv` (slugified from the list's name),
  `budget-transactions-2026-09.csv`.
- **Column headers and the "Export CSV" button label are translated**
  (`dict.export` in both `en.ts`/`sv.ts`) like all other user-facing text —
  even though a CSV's headers aren't rendered UI, they're still text a
  person reads when they open the file.
- **Out of scope** (per the roadmap item): no PDF export, and no CSV import
  back into the app — this is export-only, one direction.

## Dropped requests in Inventory (UX-231)

A request that never arrives (weak signal in a cellar or a shop) leaves the
inventory list, the item page and the item catalog on screen instead of
reaching the dashboard error boundary, with every button usable again and
what was typed still there (M8, M5).

- **What it says.** A lost request and a lost answer look the same in the
  browser. Where a retry would count twice, the message is therefore
  `inventory.saveUnconfirmed` ("We couldn't confirm that was saved. Check your
  inventory before trying again."), true either way: Add item, "Add to
  existing", the empty state's quick row, and in Scan the typed or scanned
  barcode, "Add as new item", linking and a scan's Undo. Everything else asks
  to check the connection (`inventory.saveFailedToast`, or
  `errors.requestFailed` on the item page and in the catalog).
- **Taps** go through `settleOptimisticAction`, an error toast: Mark as empty,
  Mark opened, Freeze, Add to shopping list, the bulk bar's Apply, the starter
  kits, the quick row, "Paste a list", "Scan multiple", the shelf scan's save,
  "Not duplicates" and removing a learned name. Deleting a conversion toasts
  from its confirm dialog, which stays open.
- **Undo on a toast** (`undoToastAction`): the tap closes the toast, so the
  error toast carries the same Undo. This covers the three above and the
  auto-add toast wherever it shows, the shopping list included.
- **Forms** (add and edit item, Change unit, the conversion dialog) use
  `useDialogFormAction`, which wraps the action in `guardFormAction` (UX-210)
  and shows an error line scrolled into view. A dialog closed before its save
  failed gets a toast instead, and one opened since shows no error. Add item
  also cancels React's form reset after a failure, which would untick "This
  item doesn't expire".
- **Dialogs with an error line of their own** (Check stock, the merge, "Add to
  existing", the shelf scan's photo) use `guardRequest`, which answers a
  fallback when the request is lost.
- **A failed save is always in view** (M5): a phone's sheet can be taller than
  the screen, with its button in a footer that sticks to the bottom, so an
  error line is a `DialogFormError`, which scrolls to itself after each failed
  attempt. The shelf scan's review can be 40 rows long, so it toasts instead,
  like "Paste a list". That line also takes focus, so an "Add to existing"
  error goes as soon as the name changes, and one that arrives after that is a
  toast.
- The merge preview shows Cancel while it loads and Try again when it's lost. A
  shelf restock saves in two requests, so if one is lost only its rows stay for
  the retry (`saveShelfRestock`).
- **Barcode lookups** (`lookupBarcode`, in Add item's scanner, the shopping
  list's item form and "Scan multiple") carry on as if no product was found.
  Remembering the filters fails quietly.

`e2e/ux-231.spec.ts` drops the request for each action that shows a message,
except the "Scan multiple" save, and the answer for Add item. The barcode
lookup and the restock save have unit tests.

## Barcode scanning

A "Scan barcode" button sits next to the **Name** field on both the
inventory add-item form (`AddItemDialog`,
`src/components/inventory/add-item-dialog.tsx`) and the shopping list
ad-hoc-add form (`AddItemForm` inside `ShoppingListClient`,
`src/components/shopping/shopping-list-client.tsx`) — the two places a
household member most often types a grocery item's name from scratch. Both
wire the same shared component
(`BarcodeScannerButton`/`ScannedBarcodeNote`,
`src/components/shared/barcode-scanner.tsx`), which opens the device
camera, decodes a barcode client-side, and looks up a product name — but
never blocks or breaks manual entry, at any failure point.

- **Library choice**: no barcode-decoding library was already installed
  (checked `package.json` per ground rule 9). Researched current options
  rather than assuming one from training data — `@zxing/library` and the
  once-popular `html5-qrcode` are both effectively unmaintained;
  **`barcode-detector`** (npm, the actively maintained continuation of
  `@sec-ant/barcode-detector`, v3.2.2 as of this writing) was picked
  instead: it's a ponyfill of the standard Barcode Detection API backed by
  `zxing-wasm`, has exactly one dependency, and needs no bundler/WASM
  config — the `.wasm` binary is fetched at runtime from a CDN by the
  library itself, not bundled. It's imported dynamically
  (`await import("barcode-detector/ponyfill")`) inside the scan button's
  click handler rather than as a static top-level import, per Next's own
  "Loading External Libraries" lazy-loading guide
  (`node_modules/next/dist/docs/01-app/02-guides/lazy-loading.md`) — this
  keeps the decoder's JS/WASM entirely out of the initial page bundle and
  guarantees none of it ever executes during SSR.
- **Scanning flow** (`BarcodeScannerButton`): clicking "Scan barcode" opens
  a dialog and requests `navigator.mediaDevices.getUserMedia({ video: {
  facingMode: { ideal: "environment" } } })`. Once the stream is live, a
  `setInterval` loop (~350ms) draws the current video frame onto an
  off-screen `<canvas>` and calls `BarcodeDetector.detect(canvas)`,
  restricted to `ean_13`/`ean_8`/`upc_a`/`upc_e` — the retail barcode
  formats groceries actually carry, not QR/2D codes. The first successful
  decode stops the camera immediately (all `MediaStreamTrack`s are
  `.stop()`ed) and triggers the product lookup below.
- **Product lookup** (`lookupBarcodeAction`, `src/lib/actions/barcode.ts`):
  a Server Action — not a client-side `fetch` — that validates the decoded
  string is barcode-shaped (`isValidBarcodeFormat`, pure and unit-tested in
  the colocated `src/lib/barcode.test.ts`, split out of the `"use server"`
  file the same way `recipe-import.ts`'s pure parsing was split from its
  action, since a `"use server"` file may only export async functions),
  then calls Open Food Facts's free public API
  (`https://world.openfoodfacts.org/api/v2/product/<barcode>.json`, no API
  key) with a short timeout (5s, via `AbortController`) and identifies the
  app via a `User-Agent` header, per Open Food Facts's own API etiquette.
  The raw response is cached in Next's data cache for 24 hours
  (`next: { revalidate: 86400 }`, keyed by the barcode in the URL), shared
  across households since it is public product data. The mapped result is
  not cached, because the category label comes from the caller's locale
  dictionary; a timeout or network error throws before any response exists,
  so failures are never cached.
  Any failure — invalid barcode shape, network error, timeout, a 4xx/5xx
  response, no matching product, a product with no `product_name`, or a
  request from the browser that never arrives (`lookupBarcode`, UX-231) — is
  swallowed and reported back as `{ name: null }` rather than an error;
  there's nothing actionable a user could do about an Open Food Facts miss
  besides typing the name themselves, which the flow already falls back to.
  On a hit, the product's `categories_tags` are mapped to an
  auto-category (`categoryKeyFromOpenFoodFactsTags`, most specific tag
  first, skipping the catch-all `plant-based-foods-and-beverages` family)
  and returned as a localized `category`. The add-item form uses it to fill
  a *blank* Category field, and the scan queue sends it per item to bulk
  add, where it's used only when no shared category is set.
  Still calls `requireHousehold()` first, matching every other action in
  this app's "never a reachable, unauthenticated Server Action" convention,
  even though the household id itself isn't used for anything here.
- **Privacy**: the camera stream and every captured frame stay entirely
  client-side — decoding happens locally via the WASM decoder, and no
  frame or image is ever sent anywhere. The only thing that reaches the
  network is the decoded barcode's digits, sent from the server to Open
  Food Facts's product endpoint — and, since AUTO-6, only for a code the
  household hasn't linked to an item yet: a remembered code resolves from
  the household's own inventory and nothing leaves the server. The code
  itself is now stored with the household's inventory
  (`InventoryItem.barcode`, below), visible only to that household, like
  any other item field. No new cookie or browser storage is involved (the
  scan mode's Put away/Used up choice is plain component state). The
  privacy page's "What we collect" and "Third parties" sections say both.
- **Fallback behavior — this is the important half of the feature**: the
  "Scan barcode" button is purely additive next to a form that already
  works without it.
  - No camera / `getUserMedia` unsupported, permission denied, or any
    other `getUserMedia`/decoder-setup error: the dialog shows a short
    translated message (distinguishing a permission denial from a
    generally unavailable camera) and a Cancel button; the underlying
    add-item form's Name field is completely unaffected and still works
    exactly as before.
  - A successful scan with no Open Food Facts match (or the API being
    unreachable): the Name field is left as-is (not overwritten with
    nothing) and a small reference line — "Scanned barcode: `<number>`"
    (`ScannedBarcodeNote`) plus a translated "no product found, enter the
    name manually" note — appears under the field, so the user can still
    search by that number or just type the name, without losing the fact
    that a barcode was scanned.
  - A successful scan **with** a match pre-fills the Name field (still a
    plain editable, controlled input — the user can freely change it
    before submitting) and shows the same reference line, without the "not
    found" note.
  - The scanned number pre-fills the name and shows the reference line
    exactly like the recipe-import feature's "pre-fill, then let the user
    review/submit normally" shape — and, since AUTO-6, it's also sent with
    the add-item form (a hidden `barcode` field) and the scan queue's rows,
    so the item that gets created remembers its code (see below). The
    shopping list's advanced add form (`ShoppingItemFormDialog`) still only
    pre-fills; nothing it scans is stored.
- **i18n**: all new strings live in a new shared `barcodeScanner` dictionary
  namespace (`en.ts`/`sv.ts`) rather than being duplicated into `inventory`
  and `shoppingList`, since the component and its copy are identical in
  both places.

### Remembered barcodes and Scan mode (AUTO-6)

A barcode the household has linked to one of its items is remembered, so
scanning it again is a one-step stock change instead of a name to type.

- **Storage**: `InventoryItem.barcode String?` with
  `@@unique([householdId, barcode])` — one product per code per household
  (Postgres treats NULLs as distinct, so any number of items have none).
  Codes are stored normalized (`normalizeBarcode`, `src/lib/barcode.ts`,
  unit-tested): a 12-digit UPC-A is padded to its 13-digit GTIN form, since
  the decoder can report the same package either way. **Linking a code
  that's already on another item moves it** (`releaseBarcode`,
  `src/lib/inventory/barcode-link.ts`, run in the same transaction as the
  write that sets it): the latest explicit link is the correction that
  sticks, and a wrong link is fixed by linking again. Every path that sets a
  code uses it — the scan mode's "Add as new item"/"This is…", the add-item
  form, and the scan queue's bulk add (which also keeps only the first row
  per code, since `createMany` would otherwise fail on the index).
- **Scan mode** (`StockScanDialog`, `src/components/inventory/
  stock-scan-dialog.tsx`, the "Scan" button on the inventory page): the
  camera stays open and each scan applies straight away, in one of two
  modes toggled at the top — **Put away** (+1) or **Used up** (−1). A
  remembered code goes through `scanStockChangeAction(barcode, delta)`
  (`src/lib/actions/barcode.ts`), which resolves it household-scoped
  (`requireHousehold()`; never a client-supplied household) and applies the
  same floor-at-zero/2-decimal rule as `adjustQuantityAction`'s +/- taps
  (`nextQuantityAfterDelta`, `src/lib/inventory/stock-change.ts`, shared by
  both) plus the same `recordOutOfStockTransition` side effect — no
  "restocked" notification, that kind stays retired. Per the Guardrails it
  is an explicit action applied immediately with Undo, not confirmed first:
  a short toast confirms it, and a log in the dialog lists this session's
  scans with **Undo** per row, plus **…and add to list** on a "Used up"
  row that reached 0 (that's `markItemEmptyAction`'s list half — same
  list choice and dedupe as "Mark empty"). Undo lives in the dialog rather
  than on the toast because tapping a toast counts as an outside press on a
  modal Base UI dialog and would close the camera.
  `undoScanStockChangeAction(itemId, appliedDelta)` reverses the change the
  scan *actually* made (a "Used up" scan of an item already at 0 applied 0,
  so has no Undo) as a relative change, so an Undo after someone else's
  +/- doesn't wipe theirs out; it never undoes a link or a created item.
- **Repeat guard**: a code held in front of the lens is decoded every
  ~350ms, so the dialog ignores the same code until it has been out of
  frame for `SAME_CODE_REPEAT_MS` (2s) — `acceptScan`, pure and
  unit-tested; every sighting refreshes the window. Two identical cans are
  counted by showing one, taking it away, then showing the other. (The
  scan queue keeps its own cooldown instead, where holding a second can up
  is how it counts ×2.)
- **Unknown code**: `scanStockChangeAction` returns Open Food Facts' name
  and AUTO-2 category instead of changing anything, and the dialog asks
  once: **Add as new item** (`createItemFromBarcodeAction` — the editable
  name, Open Food Facts' category or else the usual AUTO-2 guess, starting
  stock 1 for Put away or 0 for Used up) or **This is…** an existing item
  (`linkBarcodeAction`, an `ItemCombobox` over the household's items),
  which links the code and applies the scan's change in one step, with the
  same Undo. **Skip** drops it. New scans are ignored while the question is
  open, and a product still in frame after answering isn't counted twice.
- **Never blocks manual entry**: a "type the barcode number" field under the
  camera runs the exact same flow, for a device with no camera, a denied
  permission, or a code the decoder won't read. The camera loop itself is
  `useBarcodeCamera` (`src/components/shared/use-barcode-camera.ts`),
  shared with the scan queue; `BarcodeScannerButton` keeps its own
  single-shot copy because it stops on the first hit.
- **Shopping list**: the smart add line (`SmartAddBar`) has a scan button
  (`BarcodeScannerButton` with an `onDetected` override).
  `findItemByBarcodeAction` resolves a remembered code, household-scoped,
  and its item is added through `smartAddShoppingListItemsAction` — the
  same dedupe ("already on the list") and price default as a typed name —
  in one scan. An unknown code puts Open Food Facts' name (if any) into the
  input for the user to check and press Enter, or asks them to type it.
- **Out of scope**: codes on `ShoppingListItem` and a place to view or
  clear an item's code in the edit form — re-linking it from the scan mode
  is the correction path. Receipt lines that print an EAN match against the
  stored code (AUTO-11, see "Receipt scanning" below).

## Receipt scanning

A "Register receipt" button (named "Scan receipt" before UX-22, to match the index page) on an active shopping list's detail page
(`ReceiptScanDialog`, `src/components/shopping/receipt-scan-dialog.tsx`,
wired into `ShoppingListClient`) lets a household member photograph a paper
receipt after a shop and, in one step, mark every matched list item
purchased with its actual price — instead of pricing and checking off each
item by hand. This is what feeds `PriceHistory` (and therefore the budget's
Cost analyzer and Groceries expense on list completion) in the common case,
so it directly serves "keep track of household spending". `RegisterReceiptDialog`
(the "Register receipt" button on the shopping-list overview page) is the
same photo → reviewed line items pipeline, just landing in a freshly created,
already-completed list instead of matching against one you built by hand.

**AI-first, OCR fallback.** The original client-side OCR pipeline
(`Tesseract.js` + the regex heuristics below) turned out to be the weak
link: real receipts vary enough in layout — multi-line item names, a store
that prints both a unit price and a line total, a slightly crumpled
receipt — that the "one name, one trailing price per line" heuristic
regularly missed or garbled lines. `scanReceiptPhotoAction`
(`src/lib/actions/receipt-scan.ts`) instead uploads the photo to a vision
model (the same Gemini → Gemini fallback → Anthropic attempt chain as AI
shelf scan below, sharing its `GEMINI_API_KEY`/`ANTHROPIC_API_KEY` config)
and asks it to read the line items and currency directly — a vision model
reads a receipt the way a person would, rather than pattern-matching
printed columns, which is what actually fixes unreliable scans. When
neither key is configured, both dialogs fall back to the original fully
client-side OCR pipeline described below instead of losing the feature
outright — so receipt scanning still works with zero setup, just less
reliably than with a provider key set. Either path lands at the same
reviewable rows and the same `applyReceiptScanAction`/`registerReceiptAction`
below.

- **This was flagged as needing a paid vendor — it doesn't.** "Not yet
  built" previously bucketed receipt OCR with bank-sync and social login as
  needing a third-party account the product owner would have to provision.
  That assumption held for cloud OCR vendors (Google Vision, AWS Textract,
  ...), but **Tesseract.js** (npm, v7, MIT-derived/Apache-2.0, a WASM port
  of the Tesseract OCR engine) runs entirely client-side with no API key,
  no account, and no per-scan cost — so this shipped as a normal task
  instead of staying deferred.
- **OCR fallback flow**: the "Scan receipt" button is a plain `<Button>` that clicks
  a hidden `<input type="file" accept="image/*" capture="environment">` —
  `capture="environment"` opens the device's rear camera directly on
  mobile, and falls back to a normal file picker on desktop (no
  `getUserMedia`/live-video loop needed, unlike barcode scanning, since a
  single still photo of a receipt OCRs far better than a live camera
  frame). Once a file is chosen, `tesseract.js` is dynamically imported
  (`await import("tesseract.js")`, kept out of the initial bundle, same
  lazy-loading convention as `barcode-detector` above) and
  `createWorker(["eng", "swe"])` recognizes the `File` directly (a
  browser-supported input type — no canvas/base64 conversion needed) before
  being torn down with `worker.terminate()`.
- **Parsing** (`src/lib/receipt-parsing.ts`, pure and unit-tested,
  dependency-free like `item-matching.ts`): `parseReceiptText` splits the
  OCR'd text into lines and keeps only ones that look like a priced item —
  a trailing amount with exactly 2 decimal digits (what distinguishes a
  price from a bare quantity, weight, or barcode elsewhere on the line),
  with an optional leading "2 x " quantity prefix and an optional trailing
  currency token. A boilerplate stoplist (Swedish + English: "summa",
  "moms", "kort", "total", "vat", "kvitto", ...) drops non-item lines
  (subtotals, VAT, payment method, "thank you") even when they carry a
  trailing amount. `detectReceiptCurrency` separately scans the whole
  receipt for the most frequent currency symbol/code, since a single
  receipt is essentially always one currency.
- **Currency conversion**: every amount in this app is a plain `Float`, so
  `HOUSEHOLD_BASE_CURRENCY` (`src/lib/currency.ts`, currently `"SEK"`) is a
  single fixed constant. GAP-13's `Household.currencyCode` is a display
  label only and deliberately doesn't change what receipts convert to. If a receipt's detected
  (or user-corrected) currency differs, `applyReceiptScanAction`
  (`src/app/dashboard/shopping-list/receipt-actions.ts`) fetches a live rate from
  **Frankfurter** (`frankfurter.dev`, free ECB reference rates, no API key)
  via `fetchExchangeRate` (`src/lib/exchange-rate.ts`) and converts every
  matched line before saving; a failed fetch (offline, API down) reports an
  error and applies nothing, rather than silently recording an unconverted
  amount as if it were the base currency.
- **Review before anything is written**: OCR and matching are both
  heuristic, so nothing is auto-applied. `ReceiptScanDialog` shows every
  parsed line with an editable price (OCR misreads a digit occasionally)
  and a match dropdown pre-selected to the best fuzzy match against the
  list's *pending* items (reusing `findInventoryMatches` from
  `item-matching.ts` — generic enough to match against shopping-list items,
  not just inventory items) when its similarity score clears a threshold,
  else defaulting to "— Skip —" rather than guessing wrong. The user can
  fix any price, change any match, or skip any line before confirming.
- **Typing prices in by hand (UX-140)**: a scan that can't be read (no
  lines found, an OCR error, a provider error or rate limit) no longer
  dead-ends in "Try another photo". Both error states also offer a primary
  "Enter prices by hand" (`ReceiptScanDialog`) / "Enter receipt by hand"
  (`RegisterReceiptDialog`) button that opens the same review step without
  a photo. On a list, it has one row per receipt-matchable list item
  (`pendingItems`: unticked rows, plus ticked ones no receipt has priced in
  put-away mode), matched to itself with its quantity and an empty price;
  rows left empty are dropped on Apply. Register receipt starts with one
  blank line, and its review step has an "Add line" button (also on a
  scanned receipt, for a line the photo missed; tapping it focuses the new
  line's name). A typed price is what was paid for the line's whole
  quantity, which is what a receipt line's price already means, so typed
  rows go through `applyReceiptScanAction` / `registerReceiptAction`
  exactly like scanned ones: `estimatedPrice`, PriceHistory (with the
  quantity), `lastKnownPrice` (the price per one of the item's unit, 45 for
  3 is 15; see AUTO-4 and `recipe-cost.ts`) and `priceRecordedAt`. The hand-typed subtitle
  shows only when every row was typed, not when "Add line" joins a scanned
  receipt. Covered by `e2e/manual-receipt-prices.spec.ts`, with the vision
  call mocked to fail.
- **A dropped or cancelled scan (MAINT-142)**: both dialogs share one hook,
  `useReceiptScan` (`src/components/shopping/use-receipt-scan.ts`), for the
  phase, the error line, the scan and Apply. The photo → AI → OCR part is
  `readReceiptPhoto` beside it, unit-tested; each dialog builds and keeps its
  own review rows. A scan request that never arrives goes to the same error
  state as a failed one, with "by hand" and "Try another photo". Results are
  tied to their scan by a counter, so a cancelled photo's late lines are
  dropped instead of opening as the next photo's review. A dropped Apply
  returns to the review with every row kept and says "We couldn't confirm
  that was saved", because only the answer may have been lost, and asks for
  a reload before checking, since the page behind the dialog can't show what
  was saved: Register receipt points to the shopping lists (its action has no
  repeat check, so applying again after a lost answer registers the receipt
  twice), the list dialog to the list. A dropped "add as new item" keeps its
  draft and says the same inside it. Every failed Apply scrolls the review's
  error line into view and announces it, also when the reason is the same as
  last time. Covered by `e2e/receipt-scan-dropped.spec.ts`.
- **Confident matches start accepted (AUTO-11)**: reviewing every line of
  a long receipt when most matches are obvious was the slow part, so both
  dialogs sort lines by confidence with `matchReceiptLines`
  (`src/lib/shopping/receipt-match.ts`, pure and unit-tested). There are
  two thresholds: `RECEIPT_PRESELECT_MIN_SCORE` (0.35, the old single
  threshold) pre-selects a best guess on a line that stays open for
  review, and the much stricter `RECEIPT_AUTO_ACCEPT_MIN_SCORE` (0.9, in
  practice "the same name after normalization") *plus* a
  `RECEIPT_AUTO_ACCEPT_MIN_MARGIN` (0.15) lead over the runner-up
  pre-accepts it. Pre-accepted lines are collapsed into an expandable
  "N items matched" summary (`AutoMatchedSection`) above the lines that
  still need a look; expanding shows the same editable rows, so any
  auto-accepted match or price can still be corrected. There's still one
  Apply button and nothing is written before it — review is shorter, not
  gone, which is what keeps this inside the Guardrails' "suggest, don't
  silently mutate". A row never moves between the two sections while it's
  being edited. Three more rules keep auto-accept conservative:
  - **Barcode**: when a receipt line prints an EAN/UPC that equals exactly
    one candidate's `InventoryItem.barcode` (AUTO-6), that's an exact match
    whatever the receipt's abbreviated name says. The vision model reports
    a per-line `barcode` when one is printed, and the OCR parser keeps a
    leading/trailing digit run as `barcode` instead of only stripping it.
    Both go through `receiptLineBarcode` (`src/lib/barcode.ts`), which
    only accepts GTIN-8/12/13/14 with a valid GS1 check digit — receipt
    lines are full of article/PLU numbers, and an auto-accept can't afford
    to trust one. Codes are normalized the same way as stored ones (12-digit
    UPC-A → GTIN-13). For `ReceiptScanDialog`, a list row's code is its
    linked inventory item's. Two candidates sharing a code (the same item on
    a list twice) leaves the line open.
  - **Learned aliases (MATCH-5)**: after the barcode, a line whose name
    is one of the household's `ItemAlias` names ("ÄGG 12P" taught as Egg,
    in a recipe review or by linking a shopping-list row) counts as an
    exact name match for the alias's item, unless some candidate is named
    exactly like the line (that one wins, through the fuzzy step). It
    auto-accepts when exactly one candidate is that item (for
    `ReceiptScanDialog`, a list row is its linked item), and the
    exclusive rule below still applies; two rows for the item leave it
    open with the first pre-selected. Untracked aliases are ignored. Both
    list pages load the household's tracked aliases next to their
    inventory query and pass them to the dialogs as data.
  - **Exclusive on a list**: in `ReceiptScanDialog` each pending row is
    bought once per receipt, so if two lines would both auto-accept the
    same row, both stay open instead. `RegisterReceiptDialog` doesn't apply
    this, since the same product twice on one receipt is normal there.
  The thresholds were set conservatively without a corpus of real
  receipts; loosen them only after checking against some.
- **Applying a scan** (`applyReceiptScanAction`): for every confirmed line,
  sets the shopping-list item's `estimatedPrice` (converted) and marks it
  `purchased`, then follows the household's `inventorySyncMode` (see "Put
  away" under the data model). In `ON_CHECK` mode it's the arrival, as
  before — `applyStockArrival` bumps the linked item's quantity, applies
  AUTO-7/GAP-28 and records `PriceHistory` — and the row is put away. In
  `ON_PUT_AWAY` mode the receipt only proves what was paid: `PriceHistory`
  (with the store) and `lastKnownPrice` are written now and the row is
  stamped `priceRecordedAt`, but the stock waits for the put-away step,
  which then doesn't record the price a second time. `lastKnownPrice` is
  per one of the *item's* unit, converted exactly as `applyStockArrival`
  does (`itemUnitPrice` in `put-away.ts`: 30 kr for "500 g" of an item
  counted in kg is 60); the list page opens the put-away dialog straight
  after. A linked row whose unit doesn't convert ("1 pack" of an item
  counted in g), in either mode, still gets its `PriceHistory` row now
  (it's in the row's own unit, with the receipt's store and quantity) and
  `priceRecordedAt`, so applying the same receipt again can't claim it a
  second time; only `lastKnownPrice` waits. The put-away dialog asks how
  many of the item's unit one of the row's is, and once that answer is
  saved the put-away sets `lastKnownPrice` from that `PriceHistory` row
  (`refreshLastKnownPrice`, `put-away.ts`). In `ON_CHECK` mode no stock was
  counted for it either, so the row is left not put away and returned in
  `uncounted`, and the list shows the same "wasn't counted · Put away"
  toast a tick does. An unlinked row has no stock to wait
  for and no `PriceHistory` to write, so it's put away on the spot instead
  (otherwise it would stay matchable forever). Lines are applied one at a
  time, each claiming its row with a conditional `updateMany` (still
  unticked, or ticked with neither `putAwayAt` nor `priceRecordedAt`) and
  re-reading row and inventory item inside the transaction — so two lines
  for the same inventory item both land instead of one overwriting the
  other, and a line whose row a put-away or another receipt took first is
  skipped. This replaced SCALE-C's parallel per-line writes, which worked
  from one stale snapshot. A line can match any unticked row,
  or a ticked row with neither `putAwayAt` nor `priceRecordedAt`
  (`awaitsReceiptPrice` — the usual order in put-away mode is tick in the
  store, scan at home); a row whose stock or price is already recorded
  never matches, so nothing is counted twice. It's all batched across
  every scanned line in one transaction instead of one checkbox at a
  time, sequentially (see above; SCALE-C's concurrent `Promise.all` still
  applies to `resolveShoppingListMappingsAction`'s batch resolution, the
  `ResolveMappingsDialog` commit path, where each resolution only touches
  its own rows). De-dupes by `shoppingListItemId` server-side (in case two
  OCR'd lines were ever matched to the same item) so nothing is
  double-counted.
  **Quantity (BUG-3)**: a receipt line's quantity rides along in
  `ReceiptScanMatch.quantity` (the receipt may say 3 where the row says
  ×1; omitted or not positive falls back to the row's). The price is what
  was paid, so the row is booked at it (`estimatedPrice` 45), but
  `PriceHistory` records it with the line's quantity (45 for 3, so the
  price-spike check compares 15) and `lastKnownPrice` is the unit price
  (15). Stock still counts the row's own quantity. The review row shows
  "3 × 15.00" (quantity × unit price, from the editable price) under the
  name when the quantity isn't 1, so a misread count or price is visible
  before applying. `registerReceiptAction` stores `lastKnownPrice` the
  same way, per one of the item's unit (a line unit that doesn't convert
  leaves the item's old price). Covered by `e2e/manual-receipt-prices.spec.ts` (a ×3 line, then
  the next ×2 row estimating 30).
- **`RegisterReceiptDialog`'s own inventory match/create-new review**: since
  this flow has no existing shopping list to match against, each reviewed
  line instead gets matched against the household's *inventory* catalog —
  same `matchReceiptLines` call (non-exclusive), same pre-select and
  auto-accept thresholds as `ReceiptScanDialog` above, but a two-mode "Use existing"/"Create new"
  toggle (mirroring `ResolveMappingsDialog`'s row UI) instead of a
  skippable dropdown, since every line here always becomes a shopping-list
  item regardless of whether its inventory link resolves. A confident
  match pre-selects "Use existing" with that item chosen; anything else
  (including zero inventory items yet) defaults to "Create new" with an
  editable category, rather than silently leaving the line unlinked. The
  user's choice is sent explicitly to `registerReceiptAction`
  (`inventoryItemId` or `newItemCategory` per line) instead of the action
  re-guessing server-side — it only falls back to matching by name when
  neither is sent, kept for backward compatibility rather than as the
  primary path: the exact name, then the shared item resolver, linking
  only a confident hit (a learned alias) or a size fold ("Whole milk 1l"
  → "Whole milk") and leaving a plural fold or a fuzzy look-alike
  unlinked, since nobody would see the guess there. That fallback reads the household's inventory and aliases once
  per receipt (PERF-16), on the first line matched by name, and matches
  that line and every later one in memory, the exact name (case-insensitive)
  included (PERF-38), and also the items the same receipt just created, so
  an "add as new: Milk" line followed by an unlinked "milk" line lands on
  the one new item. The explicitly linked lines' items are read in one
  query scoped to the household (an id from elsewhere stays unlinked), and
  inside the transaction the list rows and the price rows are each written
  with one insert (`createMany` / `createManyAndReturn`), so a 300-line
  receipt doesn't make two or three round trips per line against
  `INTERACTIVE_TX_OPTIONS`' 15 s timeout. Still one per item: its stock
  update, plus a saved-conversion read when the line's unit doesn't
  convert generically. A registered receipt is
  after the shop by definition, so it updates inventory immediately in
  either `inventorySyncMode` and stamps every row `putAwayAt` (and
  `priceRecordedAt` when linked) — there's nothing left to put away.
- **Privacy**: when a vision provider is configured, the photo is uploaded
  to it for analysis — same tradeoff as AI shelf scan below, disclosed in
  this feature's comments the same way. In the OCR fallback path only
  (no provider configured), the photo is exactly the same stance as barcode
  scanning: read entirely client-side by the OCR worker and never uploaded
  anywhere. Either way, the server only ever receives the extracted item
  names, prices, and currency the user has already reviewed — never the
  photo itself.
- **No raw model output in logs (SEC-11)**: when a provider's reply isn't
  valid JSON, both this action and AI shelf scan log only its length and
  first 200 characters (`excerptForLog`, `src/lib/logger.ts`), never the
  whole reply — a receipt's payment block (masked card number, loyalty
  number) sits at the bottom, past what's kept. Regression tests in
  `receipt-scan.test.ts` and `inventory-scan.test.ts`.
- **i18n**: all new strings live under `shoppingList.receiptScan`/
  `shoppingList.registerReceipt` in `en.ts`/`sv.ts`.

## Stock check

A "Check stock" entry in the Inventory toolbar (the ⋯ menu's Manage group on
phones; hidden while the household has no items) opens `StockCheckDialog`
(`src/components/inventory/stock-check-dialog.tsx`), the manual counterpart
of the AI shelf scan's restock mode: no camera, no AI, no schema, no history.

- **Pick, walk, summary.** The first step lists "All locations" and each
  location with its item count (a location with none is disabled). The walk
  shows one item per step, sorted by name, every item in the place
  (including those at 0), with "Item 3 of 12", the amount the list says and
  an amount field pre-filled with it (`inputMode` numeric for whole piece
  counts, decimal otherwise, `inputModeForUnit`; `enterKeyHint` "done").
  A big "Correct, next" keeps or takes the typed amount and moves on;
  "Skip" moves on without counting. On phones "Correct, next" is full width
  and 48 px high, the larger of the two (UX-233); on wider screens both sit
  in one row. The last step leads to a summary, "12 checked, 3 corrected"
  (plus "N skipped" when any were).
- **Saving.** A changed amount is saved at once as a counted value through
  `bulkSetInventoryQuantitiesAction` (household from the session, the
  batched out-of-stock and low-stock side effects, auto-add toast), never as
  a delta; an unchanged amount sends nothing (`confirmStockCheckStep`,
  `src/lib/stock-check.ts`). Because each step saves, closing early
  (Escape, the back gesture, the X) keeps what was already checked and asks
  nothing. While a correction saves, "Correct, next" keeps its label and
  shows a spinner (`aria-busy`), and both buttons are disabled. A blank or
  negative amount shows an inline error and stays on the item.
- Not included: a history of corrections, scheduled reminders, a barcode
  step.
- Tests: `src/lib/stock-check.test.ts`, `e2e/inventory-stock-check.spec.ts`
  (desktop and mobile, `en` and `sv`, plus the 320 px layout, the walk's
  button sizes and the pending state).

## AI shelf scan (beta)

A "Scan a shelf" button (with a "Beta" badge, `AiShelfScanDialog`,
`src/components/inventory/ai-shelf-scan-dialog.tsx`) on the Inventory page
toolbar (`src/app/dashboard/inventory/page.tsx`) lets a household member
photograph a shelf, fridge, or cupboard and have AI guess the items on it
and how many — reviewed and corrected before anything is added, same
"AI/OCR suggests, human confirms" shape as barcode scanning and receipt
scanning above. Marked beta because vision-based counting is inherently
approximate (packaging occludes items, similar products get merged or
split) in a way this app's other scan features aren't; receipt scanning
above shares this feature's vision-provider chain but isn't itself beta,
since it has a fully client-side fallback for anyone without a key set,
where this feature has none.

- **Unlike barcode scanning (and receipt scanning's own OCR fallback) on
  privacy**: those never send the camera image anywhere — decoding/OCR both
  run entirely client-side. There's no equivalent client-side model for
  "what groceries are in this photo", so this feature's photo **is** uploaded to a
  third-party API for analysis. The dialog says so before the camera opens,
  and the photo itself is never persisted anywhere (not written to disk,
  not stored in the database) — only the reviewed name/quantity guesses
  are, exactly like the other two features' review step.
- **An ordered attempt chain, not a single provider pick**
  (`scanShelfPhotoAction`, `src/lib/actions/inventory-scan.ts`):
  `resolveAttempts()` (in `src/lib/ai/provider-chain.ts`, the one chain shared with receipt scan and the category fallback, unit-tested with mocked `fetch`) builds a chain of up to three attempts — Gemini's
  primary model (`GEMINI_MODEL`, default the auto-updating
  `gemini-flash-latest` alias), then Gemini's *fallback* model
  (`GEMINI_FALLBACK_MODEL`, default `gemini-flash-lite-latest` — a
  genuinely smaller/separate model, not just a rename, so it's its own
  capacity pool), then Anthropic (Claude) — each entry only included when
  its provider's key is set, and an empty chain means the feature reports
  itself unconfigured. Gemini goes first because its free tier
  (`generativelanguage.googleapis.com`, no card required) makes this
  feature genuinely free to run at a single-household scale, where
  Anthropic's is metered from the first request — see `.env.example` for
  all three env vars. A deployment with prepaid Anthropic credits sets
  `AI_PRIMARY_PROVIDER=anthropic` to flip that: Anthropic goes first, then
  both Gemini models (any other value keeps Gemini first, so a typo never
  starts spending). Once the credits run out, Anthropic's rejection (a 400
  whose message is about the credit balance or reached usage limits, or a
  402 `billing_error`) marks the attempt `exhausted`, and `runProviderChain`
  falls through to the next entry in either fallback mode, logging a
  warning rather than an error, since it's an account state and not a bad
  request. A plain 400 still stops the chain as `analysis_failed`. `runProviderChain` walks the chain in order and moves to
  the *next* entry only when the current one reports itself busy
  (`provider_busy` — see the retry section just below), trying a different
  Gemini model before ever spending real money falling through to
  Anthropic, since Google's own guidance for an overloaded model is to try
  a different one rather than hammer the same one again. A real analysis
  failure (bad response shape, non-JSON output, ...) does **not** advance
  the chain — that's worth surfacing, not papering over by trying
  something else. Both providers are called directly via `fetch` (no SDK
  dependency added, matching this app's existing fetch-a-JSON-API
  convention in `lookupBarcodeAction`/`fetchExchangeRate`), each
  constrained to the same `{ items: [{ name, quantity }] }` output shape —
  Anthropic via a forced `report_shelf_items` tool call, Gemini via
  `responseSchema`-constrained JSON output (Gemini has no
  forced-tool-choice equivalent) — and validated through the same Zod
  schema either way, so the rest of the action and the whole review UI stay
  provider-agnostic. Without any key set, the dialog explains the feature
  isn't configured instead of erroring after a photo is taken, same
  fails-gracefully pattern as `RESEND_API_KEY`/`VAPID_PRIVATE_KEY`.
  Rate-limited per household (`checkRateLimit`, 20/hour) since a scan that
  reaches Anthropic costs real money — on Gemini's free tier, Google's own
  per-minute cap binds first.
- **Transient-failure handling**: each attempt in the chain is a single
  fetch, not its own internal retry loop — a busy response (Gemini: `503
  UNAVAILABLE`, commonly hit on the free-tier Flash model under load;
  Anthropic: `529 overloaded_error`; either: plain rate limiting, `429`)
  throws `provider_busy` and lets `runProviderChain` move on to the next
  *different* model/provider rather than retrying the same one — that's
  both faster (no artificial backoff delay for a request that isn't being
  identically repeated) and, per Google's own guidance for the 503 case,
  more effective than hammering the same overloaded backend twice.
  `REQUEST_TIMEOUT_MS` is 50s (a live test measured ~40s for one
  successful Gemini free-tier call, comfortably past a shorter timeout)
  and is shared as one deadline across the *entire chain* — before
  actually starting the next attempt, `runProviderChain` checks
  `deadlineAt - Date.now()` against `MIN_ATTEMPT_BUDGET_MS` (15s) and
  returns `provider_busy` immediately if another attempt couldn't
  realistically finish in what's left, rather than starting one doomed to
  be aborted mid-flight. That shared deadline firing itself (an attempt
  slow enough to eat the whole remaining budget) is caught by `runProviderChain` (not
  `scanShelfPhotoAction`) as a plain `AbortError` and mapped to the same
  `provider_busy` message, not the generic failure — the raw
  `{name: "AbortError", message: "This operation was aborted"}` this
  produces if left unmapped is exactly what surfaced in testing before
  this handling existed. On Vercel, a Server Action's own runtime is
  capped well below a Route Handler's regardless of plan, and since a
  `"use server"` file can only export async functions,
  `src/app/dashboard/inventory/page.tsx` (the route invoking this action)
  exports `maxDuration = 60` instead — Next.js/Vercel honor that as the
  invoked action's own ceiling, kept comfortably above
  `REQUEST_TIMEOUT_MS` so this action's own graceful handling always wins
  the race against Vercel's harder kill. No effect on a self-hosted
  deployment, which has no such ceiling to begin with.
- **Client-side downscale**: the captured/chosen photo is drawn onto an
  off-screen `<canvas>` and re-encoded as JPEG capped at 1568px on its
  longest edge before being sent, both to keep the Server Action's request
  body small (Next's default 1MB body limit is raised to 6MB for this one
  action in `next.config.ts`) and because that's roughly the resolution
  past which either provider's vision models stop gaining any accuracy.
- **Review before anything is written**: identical shape to the other bulk
  inventory flows — a shared category/location applies to the whole batch
  (`ComboField`, matching `BulkScanDialog`/`BulkPasteDialog`'s existing "one
  shelf/drawer per session" assumption rather than per-item category,
  which isn't something `bulkCreateInventoryItemsAction` supports today),
  each guessed row's name/quantity is freely editable, rows can be removed,
  and nothing reaches the database until "Add N items" is pressed —
  reusing `bulkCreateInventoryItemsAction` unchanged, including its
  existing case-insensitive dedupe against what the household already has.
- **i18n**: all new strings live under `inventory.aiShelfScan` in
  `en.ts`/`sv.ts`; the shared category/location/remove/add-all copy is
  reused from `inventory.bulkScan` rather than duplicated, since it's the
  same UI pattern with identical wording.

## Meal planning

`/dashboard/meal-planning` (`MealPlanningView`, a client-side tab switch
between four tabs, "Planner", "Recipes", "Cook now" and "Meal prep" — no
new route needed for the split) covers
the `Recipe` / `RecipeIngredient` / `MealPlan` / `MealPlanEntry` models.
Names and lists in its rows wrap in full rather than clamping behind a
`title` tooltip, which touch can't open (UX-214, M9): a Cook now row's
name and "N ingredients needed: …" list, a meal-prep batch's name and a
plan template's name. `e2e/ux-214.spec.ts` covers Cook now and the
place-a-pick sheet.

- **Recipes**: full CRUD (`createRecipeAction` / `updateRecipeAction` /
  `deleteRecipeAction` in `src/app/dashboard/meal-planning/actions.ts`) — a
  name, optional freeform instructions, and any number of ingredient rows
  (name + quantity + unit) added/removed client-side in
  `RecipeFormDialog` before submit. Editing replaces every ingredient row in
  a `$transaction` (delete-all then recreate) rather than diffing, which is
  simpler and fine at this scale (a handful of ingredients per recipe).
- **Ingredient → inventory linking (MATCH-1, MATCH-2, MATCH-3, MATCH-5)**: saving a recipe never
  creates an inventory item on its own; design in
  `docs/archive/RECIPE_INGREDIENT_MATCHING.md` §3.
  - **Matcher** (`src/lib/recipes/ingredient-match.ts`, pure): per row, in
    order: the row's existing link or Don't-track state (edit only, name
    unchanged), then the shared item resolver (see "One item resolver"
    below) mapped onto the review's statuses: an exact `normalizeItemName`
    match (two items with that name: suggested), a learned alias
    (confident; see "Don't track and learned aliases" below), the
    built-in staples (only `water`/`vatten`/`ice`/`is` as the whole
    normalized name: Don't track pre-selected, but the row stays open), a
    size or plural/singular fold (English -s/-es, Swedish
    -ar/-or/-er/-na on the last word, both sides; in the review only ever
    a suggestion, since "creamer" also folds to "cream"), then a fuzzy
    match, which is never confident however high it scores: the resolver's
    ≥ 0.8 hit, or else the best `findInventoryMatches` candidate at
    ≥ 0.35 (`MATCH_PRESELECT_MIN_SCORE`), is a suggestion (offered, not
    pre-selected: see "Dialog"), otherwise none. A trailing parenthesized part of the name
    ("gul lök (finhackad)") is ignored for matching and for the default
    "Create new" name. Each match also carries a unit class from
    `classifyUnits` (`src/lib/units.ts`): `same` after `canonicalUnit`
    (st/pcs, msk/tbsp, tsk/tsp, liter/l, …), `convertible` by the generic
    table, `known` when only the item's saved conversions reach it (see
    "Unit conversions" below), or `unknown`.
  - **Preview**: `previewIngredientMatchesAction` (read-only,
    `requireHousehold`, one inventory `findMany`) returns the matches, the
    household's items (with their saved unit conversions) and categories,
    and a guessed category for each row without a confident match.
  - **Ingredient name Enter (UX-93)**: Enter in an ingredient name never
    submits the recipe. `ComboField`'s optional `onEnter` swallows an
    Enter with no suggestion highlighted and the dialog moves focus to
    that row's quantity (Enter on a highlighted suggestion still picks
    it). The popup's `Use "X"` row is a real button: tapping it keeps the
    typed value, closes the popup and moves on the same way. Inventory
    dialogs don't pass `onEnter`, so their Enter behaviour is unchanged.
  - **Fast ingredient entry**: typing a recipe's ingredients never needs
    the mouse or a scroll back up, in create and edit alike.
    - **Paste ingredients**: a button in the Ingredients header opens an
      inline box (not another dialog) for a copied list. On "Add to
      recipe", `rowsFromPastedText()`
      (`src/components/meal-planning/recipe-ingredient-rows.ts`, pure)
      strips list bullets (`-`, `•`, `*`, …) from each non-empty line and
      runs it through the importers' `parseIngredientLine` ("salt och
      peppar" is two rows). Rows get the name, the quantity rounded to two
      decimals (as the importers' `toFormRow`), the unit, the prep note
      and the original line, clamped to the save's caps.
      `appendIngredientRows()` appends them after the rows already there
      and drops empty placeholder rows (no name), so the blank row a new
      recipe starts with is replaced. Nothing is saved: the rows go
      through the normal Save → match/review flow, and focus lands on the
      first pasted row.
    - **Unit field**: the shared unit `ComboField` with `browseOnTap`
      (UX-127). Its suggestions are `withCommonUnits()` over the units of
      the household's items (from the dialog's `ingredientUnits`). On a
      phone the quantity is 6rem and the unit takes the rest of its line
      (M1; `e2e/form-field-room.mobile.spec.ts`).
    - **Adding rows**: "Add ingredient" sits under the last row, and a
      new row's name is focused. Enter walks name → quantity → unit;
      Enter in a unit moves to the next row's name, or adds a row after
      the last one. Enter inside an ingredient row never submits the
      form. `e2e/recipe-ingredients.spec.ts` covers paste → rows → save
      and the keyboard walk.
  - **Recipe form order and wording (UX-98)**: the form runs in the order
    a recipe is written: Name and Portions, Ingredients, Sub-recipes,
    Instructions, Tags, then optional nutrition. The Instructions field
    says "One step per line — each becomes a step in Cook mode" (linked
    with `aria-describedby`). Tag chips are 14 px text and 44 px tall on
    phones and touch screens, 8 px apart. Quantity and Unit (and a
    sub-recipe's Batches) carry accessible names, not just placeholders.
    The sub-recipe hint is plain language. A recipe's ingredient quantity
    pluralises its unit ("3 cloves", "2 klyftor") in the recipe sheet and
    Cook mode via `unitLabelForQuantity()` and the dictionary's
    `unitsPlural` map; one and fractions of one stay singular.
  - **Combo button names (UX-129)**: every `ComboField` (category,
    location, unit, name) names its × "Clear {field}" (the field's own
    label, lower-cased, via the required `label` prop) and its chevron
    "Show suggestions", in English and Swedish (`comboboxClear`,
    `comboboxShowSuggestions` beside the other combobox strings), so a
    screen reader no longer announces two bare "button"s per field.
    `e2e/combo-button-names.spec.ts` finds them by role and name.
  - **Units in one tap (UX-127)**: the unit `ComboField`s (add item, quick
    add, shopping item form, receipt dialogs) take `browseOnTap`: tapping
    the field, or its chevron, lists every suggestion even while it holds
    "pcs" (unfiltered until the user types), so no erasing first. The
    server pages build the unit suggestions with `withCommonUnits()`
    (`src/lib/units.ts`): pcs, g, kg, dl, l, förp, then the household's own
    units, so a new household needn't type "dl". `e2e/unit-one-tap.spec.ts`.
  - **Dialog**: pressing Save in `RecipeFormDialog` previews first. When
    every row is confident and its unit is `same`/`convertible`/`known`
    (or the row was already linked when the recipe was opened), the recipe saves
    straight away and a toast says "Saved · N ingredients linked to your
    pantry". Otherwise the dialog swaps to a "Match ingredients" step
    (`ingredient-review-step.tsx`, a content swap with a Back button, not
    a nested dialog): confident rows are collapsed in an
    `AutoMatchedSection`, the rest listed under "Needs a look" with
    "Use existing" (an `ItemCombobox`, best candidates first) or "Create
    new" (name, category, unit). Only a confident match (or a name that
    exactly equals several items) starts on "Use existing"; a weaker
    suggestion (a loose fuzzy hit or a plural fold) starts on "Create new"
    and needs a tap to accept, so one tap on "Create recipe" never links
    Rice to Ricotta (`defaultReviewChoice`, UX-90). The suggestion is
    already chosen in the picker, so that tap lands on the guessed item. The new item's unit defaults per kind:
    count units stay (canonicalized), other volumes → `l`, weights → `g`,
    spoon measures, pinches and unknown units → `pcs`. Each open row says
    why it's open ("Closest match: X. Tap Use existing if it's right." or
    "Nothing close…") and whether the pantry unit reconciles; one that doesn't gets
    the three unit choices (see "Unit conversions" below). An untouched
    default unit gets a neutral note, not the mismatch warning. Saving with an incomplete row shows a count at the top
    (`role="alert"`), marks the field `aria-invalid` with its error in
    `aria-describedby`, and focuses it. Switching steps scrolls the form to
    the top and focuses the step's title. A server error is focused from an
    effect on the action's result, once it has rendered. Only while the
    preview runs does the button read "Checking ingredients…"; during the
    save itself it reads "Creating…"/"Saving…". Step 2 has
    a text Back button in the footer as well as the header
    arrow.
    "Create all new" flips every unconfident row to "Create new". Back
    keeps decisions for rows whose name and unit didn't change, and the
    step-1 button then reads "Next: match ingredients". A saved row's
    `inventoryItemId` rides along in the dialog, so editing a recipe keeps
    its links unless a row is renamed.
  - **Save** (`resolveIngredientDecisions` in `recipe-actions.ts`): each
    row posts `ingredientDecision` (`existing` | `new` | `untracked`) with
    `ingredientItemId` or `ingredientNewName`/`NewCategory`/`NewUnit`, as
    parallel FormData arrays. Every chosen item id is checked in one
    household-scoped `findMany`; an unknown or foreign id rejects the
    save. `new` rows are deduped by normalized name and created in one
    `createManyAndReturn` (quantity 0, threshold 0, the chosen unit); a
    `new` name that already exists exactly links to that item instead. A
    row with no decision (older client, direct POST) links only on an
    exact name and otherwise stays unlinked. New items and the recipe are
    written in one interactive `$transaction`. Rows are capped at 100
    (the recipe part of SEC-7).
  - **Don't track and learned aliases (MATCH-2)**: a third review choice,
    "Don't track", saves the row with `RecipeIngredient.untracked = true`
    and no link, and never creates anything. The row stays on the recipe
    card, but `expandFromGraph` (so the shopping-list bridge, "Mark as
    cooked" and the Cook tab), the cost estimate and "use it up" skip it.
    A row with no link that isn't untracked (its item was deleted) keeps
    the old match-by-name fallback. "Don't track the rest" flips every
    unconfident row; "Create all new" leaves Don't-track rows alone. The
    save learns into `ItemAlias` (`householdId`, `normalizedName` of the
    name without a trailing "(…)", nullable `inventoryItemId`), upserted
    per name in the same transaction (so two saves teaching the same name
    at once can't collide on the unique index; the last one wins, and an
    alias whose new item somehow wasn't created is skipped rather than
    written as Don't track): linking a name to an item whose
    normalized name differs ("eggs" → Egg, including a new item created
    under another name) aliases it to that item, and Don't track aliases
    it to null. `previewIngredientMatchesAction` loads the household's
    aliases alongside its items: an item alias is a confident match and an
    untracked alias a confident Don't track, so neither is asked again.
    Deleting an item cascades its aliases. An imported row's prep note
    (the parser's `note`, passed straight through to the form row) and
    original line are saved in `RecipeIngredient.note` and
    `rawText` (capped at 200/300 characters); the note shows under the
    row in the dialog and after the name in the recipe's sheet, and the
    original line is dropped once the row is edited. A name typed by hand
    keeps its "(…)", which matching still ignores.
  - **One item resolver (kitchen loop)**: which `InventoryItem` a typed
    or imported name means is decided in one place,
    `createItemResolver(items, aliases)` (`src/lib/item-resolve.ts`, pure,
    table-tested in `item-resolve.test.ts`), built from the recipe
    matcher's steps. It returns `{ item, confidence, score, alternatives }`
    or null, surest first: `exact` (normalized name), `alias` (tracked
    learned alias), `fold` (the same words give or take size/strength
    tokens on one side, "mjölk" → "Mjölk 3%", "Milk 1L" → "Milk"; checked
    before any score because bigram overlap ranks "Mjöl" above "Mjölk 3%"
    for "mjölk"; then a plural/singular fold, "eggs" → "Egg"), then
    `fuzzy` (one fuzzy bar for every path, `RESOLVE_FUZZY_MIN_SCORE` =
    0.8). Exact and alias are confident (`isConfidentResolution`) and
    link silently. A fold or a fuzzy hit is only ever a suggestion
    (`isSuggestedResolution`): the plural fold over-generates ("cream" →
    "Creamer", "butt" → "Butter", "rices" → "Rice"), similarity can't tell
    "mjöl" (flour) from "Mjölk" (milk, 0.86), and a wrong link moves stock
    on the wrong item. A size fold (`isSizeFold`, `fold: "size"`) doesn't
    over-generate, so the two paths that linked it silently before this
    resolver (the smart add line and the receipt register fallback) still
    do.
    Exact twins ("Milk" and "milk.") aren't a tie: they are the same
    name, so the oldest (smallest cuid, which starts with its creation
    time) is picked, confidently, every time; treating them as a tie made
    smart add create yet another duplicate on every add and left pasted
    rows unlinked. Two equally plausible items at any later step
    (`alternatives`: two size variants, two fold or fuzzy hits) is a tie,
    neither confident nor a suggestion. Each entry point keeps its own
    create/no-create rule; only the matching is shared:
    - smart add line: confident links and size folds; a suggestion links
      with a "Linked mjöl to Mjölk, a best guess · Change" toast; a tie or nothing
      creates (see "Smart add");
    - "+" dialog and Home's "Add to list" (`addAdHocItemAction` →
      `resolveInventoryItem`, `inventory-lookup.ts`, one items + aliases
      read): confident links with the "Linked to X" toast; a suggestion
      links and the toast adds "A best guess for {name}" with **Change**
      (`autoLinkedGuess`/`autoLinkedChange`), which unlinks the row
      (`unlinkShoppingListItemAction`) and shows the needs-mapping toast;
      a tie or nothing leaves it unlinked. The receipt dialog's
      `quickAddShoppingListItemAction` links confident hits only (with
      `newItemDetails`, the exact name only, as before);
    - paste/CSV import, templates and the recipe → list bridge
      (`createInventoryLinker`), recipe file import, and the planner's
      "Add missing" and "Mark as cooked" fallbacks for an unlinked
      ingredient or custom-meal line (`missing-for-range.ts`,
      `cook-inventory.ts`, one items + aliases read per request, only when
      something is unlinked; a trailing "(…)" prep note is ignored): no UI
      to show a guess, so confident hits only: a fold stays unlinked like
      a fuzzy hit, so "cream" never silently counts against "Creamer" (a
      recipe file import would save that link for good). "eggs" counts
      against the pantry's "Egg" once the household has linked it anywhere
      (the alias). Mark as cooked then lists what's left as "Not counted",
      with a fold or fuzzy guess only pre-picked in its "Same as…" picker
      (see "Mark meal as cooked");
    - recipe save: the review step (see "Matcher" above).
    - the receipt register path's server fallback (a line sent with
      neither a picked item nor "Create new"): exact name, then the
      resolver over one items + aliases read, confident hits and size
      folds only. Its old
      silent 0.6 fuzzy link is gone; a guess belongs in the review step,
      which shows one.
    The receipt matcher keeps its AUTO-11 thresholds.
  - **Aliases outside recipes (MATCH-5)**: the same `ItemAlias` rows link
    shopping lists and receipts, so fixing "eggs → Egg" once fixes it
    everywhere. `src/lib/item-alias.ts` holds the pure lookup
    (`createAliasLookup`, keyed by `normalizeItemName` of the whole name,
    tracked aliases only) and `learnItemAlias`. Every caller loads the
    household's aliases once per request next to the inventory query it
    already runs and passes them in as data: every path through the shared
    resolver above (smart add, the "+" dialog, `createInventoryLinker`,
    file import and the planner fallbacks) checks the alias right after
    the exact name; the receipt matcher treats an
    alias as an exact match (see "Receipt scanning"); and
    `ResolveMappingsDialog` pre-selects the alias's item and lists it first
    (`mappingSuggestions`, `src/lib/shopping/mapping-suggestions.ts`),
    else the best fuzzy match as before. An **untracked** alias (Don't
    track) is a recipe answer, not a shopping link: it links nothing, the
    row stays unlinked for "Resolve mappings", and it doesn't block the
    resolver's later steps either, so a row gets exactly what it got
    before aliases. An alias whose item isn't in the household's inventory
    is skipped.
    Learning also runs the other way: linking an **unlinked** shopping-list
    row to an existing item whose normalized name differs, through
    `resolveShoppingListMappingsAction` (the batch dialog) or
    `linkShoppingListItemAction` (the row's edit dialog), upserts an alias
    in the same transaction with `learnItemAlias` (household-scoped, the
    item already checked against the household, INSERT … ON CONFLICT so
    concurrent teaches don't collide; the latest answer wins). Re-pointing
    an already linked row to a different item through the edit dialog's
    "Change" teaches one too (kitchen loop): the old link was a guess or
    an earlier answer, and the correction replaces it, so "mjöl" fixed
    once from Mjölk to Vetemjöl links right next time. "Create new"
    teaches nothing.
  - **Review ingredient matches (MATCH-5)**: a button in each recipe's sheet
    (hidden for a recipe with no ingredients) opens `RecipeFormDialog`
    (`startAtReview`) straight at the "Match ingredients" step for that
    recipe, with the matched rows expanded. It runs the same read-only
    `previewIngredientMatchesAction` over the rows as saved, sending each
    row's link and Don't-track state, so a linked row comes back as "Use
    existing" with its item, an untracked one as "Don't track", and only a
    row with neither (its item was deleted) goes through the matcher.
    Save is disabled until the preview has loaded. Saving is the normal
    `updateRecipeAction` with a decision for every row, so a moved link is
    saved and learned as an alias exactly as in an edit, and a row the
    user didn't touch is saved with the link it had. Back leads to the
    recipe's fields.
  - **Unit conversions (MATCH-3)**: `ItemUnitConversion`
    (`inventoryItemId`, `fromUnit` stored as `canonicalUnit`, `factor` > 0,
    unique per item and unit, cascade on item delete) means "1 `fromUnit`
    = `factor` × the item's unit". `convertForItem(qty, fromUnit, item,
    conversions)` in `src/lib/units.ts` tries the same unit, the generic
    table, then one of the item's conversions for exactly that unit, then
    one reached through the generic table ("1 kg" → g → pcs); a factor
    that isn't a positive number is ignored. In the review, a row whose
    unit is `unknown` for the chosen (or new) item offers "Remember for
    this item" ("1 pcs = [2000] g", written the way people know it: the
    item's unit first when it's a count, or a volume against a recipe
    weight, and the recipe's unit first otherwise), "In this recipe only"
    ("[0.15] pcs") and "Decide when cooking". Remember is pre-selected and
    pre-filled, marked "≈", when `unitConversionHint`
    (`src/lib/recipes/unit-hints.ts`: about 20 staples with a typical
    density or piece weight, e.g. flour ≈ 0.6 g/ml, egg ≈ 55 g) covers the
    item and both units; otherwise Decide when cooking is the default, and
    it's always the default for a row that wasn't up for review. An empty
    or non-positive amount blocks the save like any incomplete row. The
    save posts `ingredientUnitAction` (`none` | `remember` | `override` |
    `defer`) with `ingredientUnitFactor` (per recipe unit, 1e-6–1e6) or
    `ingredientOverrideQuantity`; the server ignores them for a unit the
    generic table already reconciles, and for a Create new row that ends
    up on an item counted in another unit than the one the user answered
    for (its name already exists, or an earlier row made the item in
    another unit), where the choice is dropped and the row is left to be
    decided when cooking. The review applies the same factor bounds, so
    an out-of-range factor is flagged on the row. `remember` upserts the conversion
    in the recipe's transaction, only for an item checked against the
    household or created by this save; `override` stores the row in the
    item's unit and amount, keeping the original line in `rawText`
    (built from the row when it had none). An item's conversions are
    listed, added, edited and deleted on its item page, where "Change
    unit…" re-expresses them; the item form can't change the unit of an
    item that has any (see "Item page (MATCH-6)" under Inventory). `parseComponentRows`
  in the same file batches its sub-recipe existence check the same way — one
  `recipe.findMany` across every candidate id instead of a `findFirst` per
  row — while `wouldCreateCycle`'s per-candidate graph walk stays as-is
  (it's not a flat lookup).
- **Weekly planner**: a Monday-start week grid (one card per day, one slot
  per `MealType`) addressed by a `?week=yyyy-mm-dd` search param on
  `/dashboard/meal-planning` (default: the Monday of the current week).
  **Code layout (MAINT-109).** `WeekPlanner` (`week-planner.tsx`) wires
  the planner together and owns the week bar, its ⋯ menu and the dialogs
  that menu opens. Beside it in `src/components/meal-planning/`:
  `week-planner-helpers.ts` (the week's days, what's planned on them,
  empty days, free dinners, a day's open slot, the week range label and
  `copyLastWeek`, unit tested in `week-planner-helpers.test.ts`),
  `use-week-picks.ts` (the tray's state and its place, spread, remove,
  cook, back-to-picks, move and drag actions) with `week-picks-dialogs.tsx`,
  `use-meal-selection.ts` (Select mode), `use-pending-removals.ts` (the
  deletes waiting out an Undo window), `week-day-card.tsx` (one day),
  `meal-entry-row.tsx` (a planned meal and its sheet) and
  `add-meal-slot.tsx` (a day's "+ Add meal").
  Every date — the param, `MealPlan.weekStartDate`, and `MealPlanEntry.date`
  — is normalized to UTC midnight (`src/app/dashboard/meal-planning/date-utils.ts`)
  so it round-trips through the URL and Postgres without local-timezone
  drift shifting it to a neighboring day. A `MealPlan` row is created lazily
  (`prisma.mealPlan.upsert` on the `[householdId, weekStartDate]` unique
  constraint) the first time a meal is actually added to that week, not on
  page view, so browsing to an empty future/past week doesn't write rows.
- **Days and controls (UX-5, UX-21)**: a day card lists only what's
  planned, in slot order, then one "+ Add meal" button, and the dialog asks
  for the slot (a "Meal" select: Dinner preselected, or the first empty
  slot once dinner is planned). Empty slots get no rows of their own, so
  an empty week is 7 buttons and a week of dinners isn't 21 "Add meal"
  rows on a phone (DESIGN.md M6). The controls are one row: the shared
  `PeriodSwitcher` (UX-53, as the budgets' month switcher: `‹  Oct 19 – 25  ›`
  with "This week" under the range only when another week is shown; see
  "Choose week" below) and a ⋯ menu ("More
  planner actions") holding "Copy last week" (empty week only), "Fill
  empty days" and "Add missing ingredients to shopping list" (the week's
  main shopping-list action is the bottom "Add N missing" button, UX-91,
  see "Meal-plan → shopping-list bridge"). On phones
  that row is sticky at the top of the scrolling page (solid, like the
  shopping list's add bar, so it joins the opaque compact title bar
  rather than showing a blurred strip of the page under it), so the week and its arrows stay in view. On
  load, the current week scrolls today's card into view, below the sticky
  row, when it isn't already fully visible (the old "Jump to today" button
  is gone). The jump happens in the commit that hydrates the planner (a
  layout effect), not a moment after it, so a tap aimed at the tabs above
  as the planner comes alive can't land on what the jump moved under it
  (MAINT-126). Today's card says so in words (UX-99): a "Today" badge
  beside the day number and `aria-current="date"`, besides the ring (never
  colour alone). Each day's button is named by its day ("Add meal, Mon 12"),
  and a recipe's star by the recipe ("Favorite Greek salad"), so a screen
  reader's button list isn't seven identical "Add meal"s. The two recaps (variety and nutrition) sit under the week,
  inside the Planner tab's Suspense boundary, so they appear together with
  the planner and an empty or dismissed one never collapses a slot after
  the first paint (that kept /meal-planning over the UX-42 CLS budget).
  `e2e/meal-planner-empty-slots.spec.ts` and
  `e2e/meal-planner-rows.spec.ts` cover it.
- **Choose week (GAP-85)**: the week range in the switcher is a button
  ("Choose week: Nov 16 – 22, 2026" to a screen reader, the range alone
  as its visible text, with a calendar icon), so a far-off week is one
  pick rather than a page load per arrow tap. It opens a labelled native
  date field ("Show the week of", starting on the week shown) under the
  range; on a touch screen the platform's picker opens straight away
  (`showPicker`). Picking any date navigates to `?week=<its Monday>`
  (`weekKeyForPickedDate` in `date-utils.ts`), with a spinner on the
  button until the week renders, and closes the field. A date typed or
  arrowed in with the keyboard waits for Enter (or for focus leaving the
  field): the field starts on a whole date, so desktop Chrome fires
  `change` on every segment edit, and going on the first would jump to
  January on the "1" of "12". A `change` with no editing key before it
  (the picker, Alt+↓'s popup) still goes at once. A year under 1000 is
  ignored too (2 → year 0002). Escape or the button again closes the
  field without moving; "This week" stays the way back. Planner only
  (`PeriodSwitcher`'s optional `labelControl`): the budgets' month
  label stays plain text. The button is at least 44 px tall on phones
  and the field 16 px (DESIGN.md M3, M4).
  `e2e/meal-planner-choose-week.spec.ts` covers it.
- **Meal rows and their sheet**: each planned meal is one tappable row
  (`MealEntryRow`): the slot, the name and portions, a "Prepped" badge
  (GAP-49) and a "Cooked" tick with the word, and a chevron. Tapping it
  opens a sheet titled with the meal ("Dinner · Thu 15 · 4 portions")
  holding labelled actions: "Mark as cooked" (or "Mark as eaten" for a
  prepped meal) as the one primary, then Cook, Edit meal, Move meal and
  "Don't use prep", each only when it applies; a custom meal says why it
  has no "Mark as cooked". "Remove meal" sits last, under a rule, apart
  from the rest (M2). It replaced five unlabelled icon buttons on every
  row. The sheet hands off through dialog handles (`createDialogHandle`,
  the shopping list's ⋯-menu pattern): it closes as the chosen dialog
  opens, so closing that one, or the phone's back, lands on the planner.
- **Assigning a meal**: `addMealEntryAction` assigns either an existing
  `Recipe` (picked from a searchable list, UX-96) or a freeform meal name
  (`MealPlanEntry.freeformName`, when the special "Custom meal…" option is
  chosen) to a date + `MealType` slot. When the household has a recipe or
  a meal-prep batch to pick, the add dialog opens on that picker with
  nothing chosen (an empty "Search recipes" field over the list) rather than on
  "Custom meal…" and an empty name field (M4: pick, don't type); adding
  without a choice gets "Choose a recipe or enter a meal name". With
  nothing to pick it opens on the name field as before. There's no uniqueness constraint on
  `(date, mealType)` — multiple entries can stack in one slot (e.g. two
  snacks), matching the schema.
- **Copy last week** (BACKLOG GAP-23): an empty week's planner ⋯ menu
  shows a "Copy last week" item (`copyLastWeek` in
  `week-planner-helpers.ts`) that calls `copyWeekAction(fromWeekStart,
  toWeekStart)` in `planner-actions.ts` as a click action. Both keys are
  Zod-validated as `yyyy-mm-dd` Mondays and must differ; the household
  comes from `requireHousehold()` as always. The action reads the source
  week's entries and moves each one by the whole-week day offset (Tuesday
  stays Tuesday), keeping `mealType`, `recipeId`/`freeformName` and
  `portions`. `consumedAt` is never copied. Recipe ids are re-checked
  against the household in one `recipe.findMany`, and an entry that ends up
  with neither a recipe nor a name is dropped. Any target slot
  (date + `mealType`) that already has an entry is skipped, not overwritten.
  The target `MealPlan` is upserted lazily, like `addMealEntryAction`
  does, and only if there's at least one row to write. Rows are inserted
  with one `createManyAndReturn`. The toast shows how many meals were
  copied, with an Undo that calls `undoCopyWeekAction(entryIds)`. That
  deletes exactly those ids, scoped to the household and to entries not
  marked cooked, or linked to a prepared batch (GAP-49), since: either
  makes the entry real, and deleting a linked one would lose the batch's
  portions. When last week has nothing to copy, the toast says
  so and nothing is written. The button is only offered on an empty week:
  the action would handle a partly filled one, but a copy that silently
  works around existing meals is harder to predict.
- **Progress on the whole-week actions** (BACKLOG UX-213): Copy last week,
  Fill empty days and a template's "Plan this week" each write up to a week
  of meals, so each shows it is running (M5) and says when the server
  can't be reached (M8). Copy last week's menu item closes on tap, so the
  ⋯ trigger ("More planner actions") swaps its icon for a spinning
  `Loader2`, is disabled and `aria-busy` until the result toast. Fill empty
  days' submit reads "Adding dinners…" and the template row's button
  "Planning…" (`PendingLabel`, so neither button changes width). A
  template row's Use and Delete have their own transitions, so only the
  one tapped shows busy, and both stay disabled while either runs. Each
  call is wrapped in a try/catch with `unstable_rethrow`: a rejected call
  (a dropped connection) shows the `prepConnectionError` toast and leaves
  the planner, or the open dialog, in place to try again, instead of the
  error boundary. `e2e/planner-week-progress.spec.ts` holds the Server
  Action to assert the busy trigger and label, and drops it to assert the
  toast.
- **Fill empty days** (BACKLOG GAP-45): a "Fill empty days" item in the
  planner header's ⋯ menu, which keeps the controls one row on a phone
  (`FillEmptyDaysDialog`,
  `src/components/meal-planning/fill-empty-days-dialog.tsx`), shown while at
  least one day has no entries and hasn't passed yet. It opens a preview with
  one proposed dinner per such day, taken from favorites first
  (`Recipe.isFavorite`) and then the household's other recipes once
  favorites run out (UX-97), skipping recipes already on the week's plan and
  never the same recipe twice (`proposeDinners` in `fill-empty-days.ts`,
  each group in name order). GAP-94: a recipe whose course
  (`Recipe.mealTypes`, GAP-72) is set and lacks Dinner is never proposed or
  swapped to, and within favorites and within the rest the recipes that meet
  every one of the household's required diet tags (`Household.requiredTags`,
  GAP-71; `missingRequiredTags` empty) come before those that don't. The
  others stay in the pool, since the required diet is a warning, never a
  block; untagged and course-less recipes stay eligible, so nothing changes
  for a household that set neither (`e2e/meal-planner-fill-diet.spec.ts`).
  GAP-95, weekday themes ("Meatless Monday", quick Fridays, after Mealie's
  planner rules): `Household.weekdayTags String[] @default([])` (migration
  `household_weekday_tags`) holds seven entries, Monday first, each a key
  from the closed `RECIPE_TAGS` set or `""` for no theme, always read through
  `parseWeekdayTags` (`recipe-tags.ts`), so the empty default, a short list or
  a since-removed key reads as no theme. Household > Settings has a "Weekday
  themes" card under "Household diet" (`WeekdayThemesSetting`): one
  disclosure row per day, a full-width 44 px summary showing the day and its
  theme ("No theme"), so seven days don't bury the rest of Settings on a
  phone (M6), and inside it the diet card's toggle chips (`aria-pressed`) as
  a single choice: tapping another chip moves the theme, tapping the chosen
  one clears it. Each tap saves that one day through
  `setWeekdayTagAction(day, tag)`, open to every member, household from
  `requireHousehold()`: the tag must pass `parseRecipeTags` (null clears; an
  unknown key or a day outside 0-6 is rejected), and the other days are kept
  as the database holds them, written with an `updateMany` conditional on
  the array just read and retried if another member's write landed in
  between, so two members setting different days don't undo each other. The
  chips flip at once (`useOptimistic`) and snap back if the save fails. In `proposeDinners`, a themed day takes the first unused
  recipe carrying the tag (`recipeMatchesTag`, so a vegan recipe counts for a
  vegetarian day), ahead of favorites, the diet ranking and name order, which
  then apply within that group and to the fallback: once no unused recipe
  with the tag is left the day gets the normal order. The pick runs in two
  passes: first every themed day takes a recipe carrying its tag if one is
  left, and only then do the themed days without a match and the plain days
  fill from the normal order. So a plain earlier day can't take the only
  vegetarian recipe, and a Vegetarian Monday that has run out can't take a
  Quick Tuesday's only quick recipe; with too few recipes the days left out
  are the last plain ones. A themed
  row swaps through the tagged recipes first (`nextSwap`'s `theme`), and the
  no-repeat rule holds across all of it. A row whose recipe follows its
  day's theme says so under the name ("Theme: Vegetarian" / "Tema:
  Vegetariskt"); a fallback pick doesn't. Without themes nothing changes
  (`fill-empty-days.test.ts`, "weekday themes";
  `e2e/weekday-themes.mobile.spec.ts`, en and sv).
  With fewer unplanned recipes than empty days
  the later days are simply left out, and the dialog says so; with no
  recipes at all it says to add some.
  The proposal is computed on the client from data the page already has and
  **nothing is written** until "Add dinners"; Cancel or closing discards it,
  and reopening re-proposes. Each row has a swap button that moves to the
  next unused recipe (`nextSwap`, in the same order), so the no-repeat rule holds without a
  free picker. Accepting calls `fillEmptyDaysAction(weekStart, picks)` in
  `planner-actions.ts`: the week must be a Monday, picks are at most seven
  with unique in-week dates and unique recipes, the recipes are re-checked
  against the household in one `findMany`, a day that gained an entry since
  the preview opened is skipped, and the DINNER rows get the recipe's own
  `servings` as portions. The `MealPlan` is upserted lazily and only if
  there's a row to write. The toast ("Planned N dinners") has an Undo that
  reuses `undoCopyWeekAction` with the written ids. The fill itself writes no new columns.
  `e2e/meal-planner-fill-empty-days.spec.ts` covers cancel, swap, accept
  (entries present after reload) and undo.
- **Meal-plan templates** (BACKLOG GAP-52): a week of meals saved under a
  name ("School-week basics") and stamped onto any other week, so a
  household's favourite rotations survive the week being edited.
  *Schema*: `MealPlanTemplate` (`householdId`, `name`, `createdAt`;
  `@@unique([householdId, name])`, cascade with the household) and
  `MealPlanTemplateEntry` (`dayOffset` 0-6 from Monday, `mealType`,
  `recipeId` or `freeformName`, `portions`, and since GAP-99 `note` and a
  custom meal's `freeformIngredients`, saved, applied and kept by a
  delete's Undo). Deleting a recipe cascades its
  template entries away. Cooked state and prepared batches are never saved.
  *Save*: a "Save week as template" item in the planner's ⋯ menu (shown
  when the week has entries) opens a name dialog (`SaveWeekTemplateDialog`,
  `src/components/meal-planning/plan-template-dialogs.tsx`).
  `saveWeekAsTemplateAction` (`template-actions.ts`) reads the household's
  week, turns each date into its offset (`buildTemplateEntries` in
  `plan-template-calc.ts`, which drops nameless and out-of-week rows),
  and refuses an empty week or a name already used (case-insensitive,
  never an overwrite).
  *Apply*: a "Plan from template" item (shown when any template exists)
  opens a picker listing each template with its meal count. Suggest, don't
  mutate: nothing is written until the row's "Plan this week" is pressed.
  `applyMealPlanTemplateAction(templateId, weekStart)` checks the template
  belongs to the household, requires a Monday, re-checks recipe ownership,
  and skips every slot (date + meal type) that already has an entry
  (`planTemplateRows`); the `MealPlan` is upserted only if there is a row
  to write. It returns `{ copied, entryIds }` like `copyWeekAction`, so the
  "Planned N meals from the template" toast's Undo reuses
  `undoCopyWeekAction`.
  *Delete*: the trash button removes a template at once with an Undo toast
  (`deleteMealPlanTemplateAction` returns a snapshot that
  `restoreMealPlanTemplateAction` re-validates and recreates, dropping
  entries whose recipe isn't the household's). Unit tests:
  `plan-template-calc.test.ts`, `template-actions.test.ts`;
  `e2e/meal-plan-templates.spec.ts` saves a week and applies it to an empty
  one.
- **Editing a meal entry**: an entry that hasn't been cooked yet has a
  pencil button. It opens the same `MealEntryDialog` in `mode="edit"`,
  backed by `updateMealEntryAction`, which changes the entry's recipe or
  freeform name and its portions. Each recipe entry in the planner shows
  its portion count next to the name ("Lasagna · 2 portions").
- **Moving a meal entry (GAP-30)**: next to the pencil, an uncooked entry
  has a move button (`MoveMealDialog`,
  `src/components/meal-planning/move-meal-dialog.tsx`) with a date picker
  and a meal-type select, the same picker "Add to plan" uses. No
  drag-and-drop: the picker works the same on a phone, where the planner
  stacks into one column, and can reach any week. It's backed by
  `moveMealEntryAction`, a sibling of `updateMealEntryAction` that only
  changes `date`, `mealType` and `mealPlanId`, so the recipe, freeform name
  and portions carry over untouched.
  - The target week is derived on the server from the picked date
    (`getWeekStart`). The client sends no week key, so an entry can't be
    filed under a `MealPlan` whose week doesn't contain its date. A date in
    another week find-or-creates that week's `MealPlan` the way
    `addMealEntryAction` does. The source week's plan row stays even if the
    move empties it.
  - Slots stack like they do for add: moving into a slot that already has a
    meal puts both there. There's no uniqueness constraint on
    (date, meal type).
  - **Cooked meals can't be moved.** The button is hidden once an entry has
    `consumedAt` (like the pencil), and the action refuses with "A cooked
    meal can't be moved". A cooked entry's day and slot record when the meal
    was eaten and its ingredients left inventory, so moving it would rewrite
    history rather than change a plan.
  - Moving an entry dismisses any open "Meal not logged" reminder for it in
    the same transaction. Rescheduling a meal answers that nudge. The
    reminder is dismissed, not deleted, so the "at most once per entry,
    ever" rule still holds.
  - The success toast names the meal. When the new date is in a different
    week than the one on screen, the meal disappears from view, so the toast
    says so and offers "View that week", the same as "Add to plan".
- **Editing several meals at once (GAP-56)**: the planner's ⋯ menu has
  "Select meals" (shown when the week has an uncooked meal). In Select mode
  each uncooked row becomes a checkbox row (the whole row is the 44 px
  target), the "+ Add meal" buttons and the shopping-list primary action are
  hidden, and a bar (`BulkMealBar`, `src/components/meal-planning/bulk-meal-bar.tsx`)
  shows the count with **Mark eaten**, **Move to…**, **Portions…**,
  **Remove** and **Done**. On a phone the bar is `fixed`, docked on top of
  the bottom nav, with its four actions two by two (Remove in the corner
  away from Mark eaten), and `data-bulk-bar="meals"` makes `<main>` reserve
  its 11rem (globals.css) so the last day scrolls out from under it. It
  used to be `sticky`, which iOS Safari left floating mid-screen; the
  inventory bar moved to the same footing in UX-123. From `sm` it sticks to
  the bottom of the planner in one row. Cooked rows stay visible but have
  no checkbox and say "Cooked, can't be changed" ("Eaten, can't be changed"
  for a meal from meal prep), the same rule as single move and edit.
  - **Mark eaten** marks every selected meal eating from a prep batch eaten
    (`canMarkEaten`): those were cooked at prep time, so it only sets
    `consumedAt` (guarded on `consumedAt: null` and a batch still linked;
    a meal changed since the read fails the lot) and clears Cook soon, as a
    single "Mark as eaten" does. Meals that cook fresh are skipped, since
    their ingredients come off inventory through the per-meal review, and
    the toast says so ("1 isn't from meal prep: mark it cooked on its
    own"). The button is disabled until a prepped meal is ticked. Its Undo,
    `undoBulkMarkEatenAction`, clears `consumedAt` again on those ids
    (household-checked, all or nothing, and only on entries still linked to
    a batch).
  - **Move to…** asks for a date and a slot ("Keep each meal's slot" by
    default, or one meal type for all). The earliest selected meal lands on
    that date and every other one keeps its distance from it
    (`mapBulkMove`, `bulk-meal-calc.ts`: a day offset, so Mon/Tue/Thu moved to
    start Wed becomes Wed/Thu/Sat). Target weeks are derived on the server
    and their `MealPlan` rows upserted; open "Meal not logged" reminders for
    the moved entries are dismissed, as in `moveMealEntryAction`.
  - **Portions…** uses `PortionStepper` and sets the count on every selected
    meal that has a recipe and isn't eating from a prep batch. Custom meals
    and batch meals are left alone and counted as skipped.
  - **Remove** hides the rows at once and sends the delete when its Undo
    toast closes (like a single Remove, UX-49); a meal eating from a batch
    gives its portions back, in the same transaction.
  - All four are one Server Action, `bulkEditMealEntriesAction`
    (`bulk-meal-actions.ts`), taking entry ids and the edit (never a
    household id). It is all-or-nothing: an id that isn't in the session's
    household rejects the whole batch with "Meal not found" before anything
    is written, and the writes share one transaction. Cooked entries
    selected before they were cooked are skipped (reported in the toast), and
    if nothing is left the action answers "None of the selected meals can be
    changed".
  - Move and Portions toast "Moved N meals" / "Changed portions for N meals"
    with **Undo**, backed by `undoBulkMealEditAction`, which restores the
    previous date, slot, week or portions the action returned (also
    household-scoped and all-or-nothing; a meal cooked since is left alone).
    No schema change. Covered by `bulk-meal-calc.test.ts`,
    `bulk-meal-actions.test.ts` and `e2e/meal-planner-bulk.spec.ts`.
- **Scaling a recipe to how many it's feeding (GAP-11)**: every recipe
  entry carries `MealPlanEntry.portions`, the number of people that slot
  is cooking for. The meal entry dialog's "Portions" field sets it. Picking
  a recipe pre-fills it with that recipe's own `Recipe.servings` ("one
  full recipe"), and the user can change it to any whole number from 1 to
  1,000. The add and update actions validate it with Zod
  (`z.coerce.number().int().min(1).max(1_000)`), and when it's left out
  they fall back to the recipe's `servings`. A freeform entry has no
  recipe, so its portions are never used. Ingredient quantities are scaled
  by `portionsMultiplier(portions, servings)` =
  `portions / servings` (`src/app/dashboard/meal-planning/recipe-expansion.ts`,
  tested in `recipe-expansion.test.ts`). That value is the `multiplier`
  passed to `expandRecipeIngredients`, which carries it down through
  every sub-recipe. A recipe for 4 planned for 2 therefore puts half of
  every ingredient (sub-recipes included) on the shopping list. The same
  helper feeds both the shopping-list bridge and "Mark as cooked" below,
  so what a meal is predicted to need and what cooking it takes out of
  inventory always agree. When the ratio can't be computed (`servings` or
  `portions` missing, 0 or less, or not finite), the multiplier is 1 and
  the recipe counts as written. A 0 would drop every ingredient, and an
  Infinity would propose buying an impossible amount. "What can I cook
  right now?" (`getCookableRecipes`) isn't tied to a plan entry, so it
  always checks one full batch (multiplier 1). There's no separate
  "servings override" column. An earlier proposal for one would have
  duplicated `portions`, which already has this job.
  - **One graph fetch per request, not per recipe (PERF-1)**: expanding a
    recipe (including its sub-recipes) walks an in-memory
    `Map<recipeId, RecipeGraphNode>` built by `loadRecipeGraph`
    (`recipe-expansion.ts`) — one `recipe.findMany` for the whole
    household. `expandRecipeIngredients` is the one-shot convenience for a
    caller expanding a single recipe (`previewCookedIngredientsAction`,
    `markMealEntryCookedAction`): it loads the graph itself, then walks it.
    A caller expanding *several* recipes in one request —
    `getCookableRecipes` (every recipe in the Cook tab, against full
    household inventory) and `previewMissingIngredientsAction` (every
    planned entry in the chosen date range) — instead calls
    `loadRecipeGraph` once and calls the pure, non-DB-touching
    `expandFromGraph` per recipe/entry against that shared result. Before
    this, both call sites called `expandRecipeIngredients` in a loop, so
    each recipe/entry re-ran the whole-household query on its own: a
    50-recipe household loading the Cook tab (server-rendered even when
    that tab is hidden) issued 50 queries fetching O(R²) rows total, each
    competing for a pg pool connection. Cycle handling, scaling and
    component-recipe resolution are unchanged — only how many times the
    graph is fetched.
- Weekday header labels (Mon–Sun) come from the `mealPlanning` dictionary
  namespace rather than `Intl`/the browser's locale, so they follow the
  app's own language toggle instead of the visitor's OS/browser language.

### Recipe nutrition info

`Recipe` carries four optional fields — `caloriesPerServing Int?`,
`proteinGramsPerServing Float?`, `carbsGramsPerServing Float?`,
`fatGramsPerServing Float?` — for a household to note a recipe's nutrition
by hand. All four are **manual-entry only**: there is no lookup against a
nutrition API (USDA, Edamam, or similar) anywhere in this feature, and
adding one is explicitly out of scope — it would need its own SSRF-safe-fetch
review, the same as the recipe-URL-import feature below, and is a separate,
larger effort. Every field is nullable and independent of the others (a
recipe can have calories set with the rest left blank).

- **Per serving, not totals**: `Recipe.servings` already exists (how many
  portions the ingredient list makes), so these four track the same
  per-serving framing rather than adding a totals-vs-per-serving toggle —
  the per-serving number is what's actually useful when reading a recipe
  card, and keeping a single unit avoids a second field/conversion per
  nutrient.
- **Form**: `RecipeFormDialog` keeps the four inputs collapsed behind a
  plain "Add nutrition info" toggle button (uncontrolled `useState<boolean>`,
  defaulting open only when editing a recipe that already has at least one
  value set) rather than always-visible fields — no collapsible/disclosure
  primitive existed in `src/components/ui/` and this is a secondary,
  rarely-filled part of the form. None of the four inputs are `required`,
  matching how `instructions` is already optional here.
- **Persistence**: `createRecipeAction`/`updateRecipeAction`
  (`src/app/dashboard/meal-planning/recipe-actions.ts`) parse each field as
  an optional Zod string, transforming a blank/omitted value to `null`
  (never `undefined`) — the same optional-string-to-nullable convention
  `InventoryItem.expiresAt` uses in `src/app/dashboard/inventory/actions.ts`
  — so editing a recipe to clear a previously-set nutrition value actually
  writes `null` on save rather than leaving the old value untouched.
  `caloriesPerServing` is additionally rounded to the nearest whole number
  (matching its `Int` column) since the input allows only whole calories.
- **Display**: `RecipeManager` renders a nutrition summary line
  (`"320 kcal · 20g protein · 30g carbs · 10g fat"`, only the fields that
  are actually set) under a recipe's ingredient/sub-recipe summary — never
  shown at all for a recipe with all four fields null, which is expected to
  be the common case.

### Recipe cost estimate (GAP-15)

Each recipe on the Recipes tab shows a rough cost to make it, e.g.
`"~45.00 total · ~11.25/portion"`, on its own line under the nutrition
summary. No schema change: it joins data that already exists —
`RecipeIngredient` → its linked `InventoryItem.lastKnownPrice` (kept current
by AUTO-4, above) and the purchased shopping-list line that set it — through
the same unit table (`src/lib/units.ts`) the
meal-plan → shopping-list bridge uses.

- **Per-unit price** (BUG-3: `lastKnownPrice` is now per one of the item's
  own unit, so the line that set it has `price = lastKnownPrice × (its
  quantity in the item's unit)` and the price is used as is; lines saved
  before arrivals converted units have `price = lastKnownPrice × quantity`
  in the line's own unit, and `unitPriceFromLastPurchase` reads both
  of those and the oldest form below): `lastKnownPrice` was the price of one purchased
  shopping-list *line*, whatever quantity that line was for (a 500 g pack
  of flour for 24 records 24), not the price of one of the item's unit. So
  `unitPriceFromLastPurchase` recovers the line that set it — the newest
  purchased `ShoppingListItem` linked to the item whose `estimatedPrice`
  equals `lastKnownPrice` (every writer of `lastKnownPrice` leaves one) —
  converts that line's `quantity`/`unit` into the item's unit, and divides:
  24 ÷ 500 g = 0.048 per g. Matching on the price, not just taking the
  newest row, matters because `ShoppingListItem` only has `createdAt`, not a
  purchase time.
- **Calculation**: `computeRecipeCost(ingredients, servings)`
  (`src/app/dashboard/meal-planning/recipe-cost.ts`, pure, unit-tested in
  `recipe-cost.test.ts`) converts each ingredient's quantity into its linked
  item's own unit — `convertForItem`: the same unit, the generic table,
  then the item's saved conversions (MATCH-3; `page.tsx` loads them for
  the priced items in one query alongside the purchase lines) — and
  multiplies by that per-unit price (200 g of the
  flour above is 9.60). `total` and `perServing` (`total / servings`) are
  rounded to 2 decimals.
- **Skipped, not guessed**: an ingredient with no linked inventory item, a
  linked item that has never been priced, a price whose purchase line can't
  be found (its list was deleted, or the price was corrected afterwards), a
  purchase line in a unit that can't be converted into the item's (the
  typical "1 pcs" receipt line for an item kept in grams, unless the item
  has a saved conversion for pcs), or a recipe unit that can't be
  converted into the item's (volume vs. weight, or an unrecognized unit
  like "clove" against "pcs", with no saved conversion) is left out and counted in
  `skippedCount`. The card then appends "N ingredients not priced" so the
  total reads as a partial estimate. A price of 0 counts as priced. A
  multi-pack entered as "1 pcs" of an item counted in pcs still reads as one
  piece — the same way inventory stock counted it.
- **Hidden when unknown**: if no ingredient at all could be priced the
  function returns `null` and no line is shown, same as the nutrition line.
- **Own ingredients only**: a sub-recipe's (`RecipeComponent`) ingredients
  aren't added in, matching how the nutrition line is per recipe.
- **Data flow**: `RecipesTabSection` (`meal-planning/page.tsx`) computes a
  `recipeCosts` map keyed by recipe id from the already-cached core fetch
  (`lastKnownPrice` was added to its inventory `select`) plus, on this tab
  only, the household's purchased, priced shopping-list lines for the
  inventory items some recipe links to, newest first
  (`getRecipeCostPurchases` in `recipe-cost-purchases.ts`). PERF-43: that is
  a `groupBy` returning each distinct quantity, unit and price once per item,
  placed by its newest line, so the rows grow with the different prices paid
  rather than with every shop. The match reads only those three fields, so
  the repeats never change a cost. It isn't capped by count or date, since
  that could drop the line that set the price. The section
  passes the map with the `locale` to `RecipeManager`. Amounts use the app's
  `createMoneyFormat` convention (locale-aware, 2 decimals, with the
  household's GAP-13 currency symbol when one is set), prefixed with "~" to mark them as estimates; the line's tooltip
  explains they come from what was last paid.

### Weekly nutrition recap

A dismissible summary card on the Planner tab (BACKLOG GAP-2) that sums the
*currently-displayed week's* planned entries' per-serving nutrition fields
(above) into one line — e.g. `"This week's planned meals: 1000 kcal · 70g
protein · 80g carbs · 30g fat"`. It sits directly under the existing
`MealVarietyRecap` card and mirrors its shape exactly (dashed-border row,
leading icon, one-line text, trailing dismiss button), but is a separate
component and computation, since the two summarize different things: variety
counts distinct recipes over a trailing 30-day window regardless of which
week is on screen, while the nutrition recap totals nutrition for just the
one week currently shown.

- **Computation**: `computeNutritionRecap`
  (`src/app/dashboard/meal-planning/nutrition-recap-calc.ts`) is a pure
  function over the week's `MealPlanEntry` rows (already loaded with their
  `Recipe` joined in for the planner grid, so this adds no extra query). Each
  of the four nutrition fields is summed **independently** — a recipe with
  calories but no protein entered still contributes its calories — by
  multiplying the recipe's per-serving figure by that entry's `portions`
  (already a serving count, not a multiplier on `Recipe.servings`, so no
  further scaling is needed). A freeform entry (`recipeId: null`) and a
  recipe with all four fields null never contribute. A total stays `null`
  (not `0`) when nothing in the week set that field, so the summary line
  only lists fields the household actually entered, same "quiet week
  produces nothing, not a zero" framing as the variety recap.
- **Not a goal tracker**: there is no macro target anywhere in this feature —
  no "goal" field, no over/under coloring, no progress bar. It only ever
  states what was planned. A goal-setting layer on top of this is explicitly
  out of scope; it would be a much bigger, opt-in feature worth considering
  later only if this recap turns out to get used.
- **Display**: `MealNutritionRecap`
  (`src/components/meal-planning/meal-nutrition-recap.tsx`) renders only
  when `contributingEntryCount > 0`, reusing the same
  `nutritionCaloriesValue`/`nutritionProteinValue`/`nutritionCarbsValue`/`nutritionFatValue`
  dictionary templates `RecipeManager`'s per-recipe nutrition line uses, so
  the units read identically in both places.
- **Dismissal**: persists in `localStorage` under
  `mealPlanning.nutritionRecapDismissedWeek` (listed in
  `src/lib/cookie-inventory.ts`), keyed by the planner's own `weekStartKey` —
  unlike `MealVarietyRecap`'s dismissed-*count* key, this recap is
  inherently tied to one specific week, so it uses the same per-week-key
  approach as `TasksWeeklyRecap` (`src/components/tasks/tasks-weekly-recap.tsx`)
  instead: dismissing this week's recap doesn't hide a different week's, and
  navigating back to an already-dismissed week keeps it hidden.

### Recipe import from URL

`RecipeFormDialog` (`src/components/meal-planning/recipe-form-dialog.tsx`,
used for both create and edit) has an "Import from a URL" input + button
above the manual fields, in its own sibling `<form>` (an HTML form can't
nest inside the create/edit form) bound to `importRecipeFromUrlAction`
(`src/app/dashboard/meal-planning/actions.ts`). Importing never saves
anything by itself — it only pre-fills the name/instructions/ingredient-row
state (which had to move from uncontrolled `defaultValue`s to controlled
React state to support this) so the user can review and edit before
submitting the normal create/save action, per the "never auto-save an
imported recipe" requirement.

- **Module layout** (MAINT-65): `src/lib/recipe-import.ts` only re-exports;
  the code is in `src/lib/recipe-import/` (`parse-ingredient.ts`,
  `parse-jsonld.ts`, `parse-microdata.ts`, `parse-heuristic.ts`, shared
  `html.ts`, the tier order in `parse.ts`, and the SSRF-guarded network
  code in `fetch.ts`), with a colocated `*.test.ts` per module.
- **Parsing** (`src/lib/recipe-import/parse-*.ts`, pure functions, no network,
  unit-tested with inline HTML/JSON fixtures in
  `src/lib/recipe-import/parse*.test.ts`): a regex extracts every `<script
  type="application/ld+json">` block's contents (`extractJsonLdBlocks`);
  each is `JSON.parse`d (retrying after a light HTML-entity decode for sites
  that escape their own JSON-LD) and scanned for an object whose `@type`
  includes `"Recipe"` (also `schema:Recipe` / `http://schema.org/Recipe`),
  at the top level, in an array, in an `@graph`, or nested deeper such as
  a WebPage's `mainEntity` (`findRecipeNode`, walking at most 8 levels).
  When a page has several Recipe nodes (its recipe plus "more recipes"
  teasers with only a name and image, which often come first), the first
  one with ingredients wins, else the first one found. No DOM parser (`cheerio`/`jsdom`) was added — neither
  was already installed (checked `package.json` per the ground rules) and
  the regex approach worked against real recipe sites tried during
  development.
  - `name` maps directly. `recipeInstructions` (a string, an array of
    strings, or an array of `HowToStep`/`HowToSection` objects) is flattened
    to plain text, one step per line (`flattenInstructions`).
  - `recipeIngredient` (or the older `ingredients` field some sites still
    emit, used when `recipeIngredient` yields no lines, both when choosing
    among several Recipe nodes and when mapping the chosen one) is normally a flat
    array of strings like `"2 cups flour"`. Sites also send one newline- or
    `<br>`-joined string (split into one line each), groups as
    `HowToSection`s with the lines in `itemListElement` (the group heading
    is dropped), or objects with the line in `name`/`text`. Each line, and
    the recipe `name`, has markup stripped and HTML entities decoded
    (`htmlToText`), since some sites leave `&amp;` or `<b>` in their JSON-LD;
    `parseIngredientString` best-effort-splits each with the quantity/unit
    tokenizer it shares with the shopping list's smart add and paste
    dialogs (`src/lib/quantity-parse.ts`, one English + Swedish unit
    vocabulary), so a line reads the same in both places, except that
    recipe lines also read the recipe-only unit words the shopping list
    keeps in the name (`2 cups flour`, `a pinch of salt`, `1 tin tomatoes`). It handles plain
    integers/decimals, simple fractions and mixed numbers like `"1 1/2"`,
    and an amount at the end when none leads (`milk 2l`, `mjölk 2 l`). When
    no amount can be read confidently the whole string goes into `name`
    with quantity `1` rather than guessing wrong — e.g. `"2 cups flour"` →
    `{quantity: 2, unit: "cups", name: "flour"}`, `"2 eggs"` → `{quantity:
    2, unit: "pcs", name: "eggs"}` (no recognized unit word, but a
    confident leading number), `"7up"` stays whole (a number glued to a
    word that isn't a unit is part of the name).
  - **Garbled lines (shop → cook → stock review)**: the vocabulary covers
    `tärning(ar)`, `paket`, `nypa`/`nypor`, `knippe`, `kruka`, `kvist`,
    `stick`, `tin(s)`, `sprig(s)`, `handful` and the rest of both earlier
    lists. `1 x 400g tin chopped tomatoes` is 1 tin with `400g` in the
    note; `1 msk + 1 tsk socker` keeps the first measure and puts `+ 1 tsk`
    in the note; an article before a unit word is 1 (`a pinch of salt`,
    `en nypa salt`, with the `of` dropped, as in `2 cups of flour`);
    `Juice of 1 lemon` / `saften av 1 citron` / `rivet skal av ½ apelsin`
    is the fruit, with the part used (`juice`) in the note. Size words in
    front of the name (`large`, `small`, `medium`, `big`, `stor(a)`,
    `liten`/`litet`, `små`, `medelstor(a)`) go to the note like a prep word,
    so `1 large onion, diced` is `onion` with note `large, diced` and
    links to the pantry's Onion. `parseIngredientLine` returns no row for a
    section header: a line with nothing after its `:` and no leading
    amount (`Sås:`, `Till servering:`, `For the dressing:`), or a `For` /
    `Till` with one word (`Till servering`, `For serving`) or `For the`
    with one or two (`For the sauce`, `For the chocolate glaze`); every
    caller flatMaps, so the header just drops out. A longer line keeps the
    ingredient after the purpose, which goes to the note: `Till servering:
    ris` and `For serving: rice` (up to four words before the colon), or
    one purpose word then the ingredient (`For frying oil`, `Till stekning
    smör`, `for garnish parsley`) is `ris`/`oil`/`smör`/`parsley` with note
    `till servering`/`for frying`/….
  - **Richer ingredient lines (MATCH-4)**: the leading number may also be a
    unicode fraction (`½ ¼ ¾ ⅓ ⅔ …`, `1½`, `1 ½`, and `1⁄2` with a fraction
    slash), a comma decimal (`1,5`), an English thousands separator
    (`1,000`, read as 1000; only a non-zero lead of 1–3 digits followed by
    groups of exactly three, so `0,125` and `1,25` stay decimals, and a
    single group before `kg`/`hg`/`l`/`dl`/`cl` is a decimal comma, so
    `1,500 kg potatis` is 1.5 kg; `quantityForUnit`), or a range (`2-3`, `2–3`, `½-1`),
    which takes the upper bound and keeps `2–3` in the note. A leading
    `ca`/`ca.`/`c:a`/`cirka`/`ungefär`/`about`/`approx.`/`approximately` is
    dropped. A unit glued to the number (`500g`, `2dl`) is read like a
    spaced one, and a parenthesized pack size between number and unit
    (`1 (400 g) burk tomater`) doesn't hide the unit. The name is then
    split into the thing itself and an optional `note`: text inside
    parentheses, text after the first comma, and a leading preparation word
    go to the note, joined with `, ` and led by the range. The leading list
    is kept to words that never name a packaged product (`finhackad`,
    `grovhackad`, `pressade`, and adverb forms like `fint hackad` /
    `finely chopped`), so `krossade tomater`, `riven ost`, `skivad mandel`,
    `crushed red pepper`, `minced garlic`, `chopped tomatoes`, `kokta
    linser` and `ground beef` stay whole; after a comma any word is a note
    (`parmesan, riven`). `"1 gul lök,
    finhackad"` → `{quantity: 1, unit: "pcs", name: "gul lök", note:
    "finhackad"}`. The note never empties the name; if it would, the text
    stays whole. Every parsed row also keeps `rawText`, the line as written
    (whitespace collapsed). `parseIngredientLine` wraps
    `parseIngredientString` and splits the fixed pair "salt och peppar" /
    "salt and pepper" / "salt & pepper" / "salt, peppar" (and
    `svartpeppar`, `black pepper`, …) into two rows that share quantity, unit, note and `rawText`; no
    other "X and Y" is split, so "sweet and sour sauce" stays one row. All
    three extraction tiers use `parseIngredientLine`. Units are passed
    through as written (`st` stays `st`); canonicalizing them is the
    matcher's job. Until recipe ingredients have a note column,
    `parseRecipeFromHtml` hands the form each row with the note appended to
    the name in parentheses (`"gul lök (finhackad)"`), so the user still
    sees it, and rounds each quantity to two decimals (`⅓` → `0.33`); the
    tier parsers keep `name` and `note` apart and the exact quantity. This relies on
    MATCH-1's matcher ignoring a trailing parenthesized part when it links
    rows to inventory items.
  - **Fallbacks for non-JSON-LD pages (GAP-31)**: if no usable Recipe
    JSON-LD is found, `parseRecipeFromHtml` tries two best-effort tiers, in
    order, stopping at the first that yields something. JSON-LD always wins
    when present, and its output is unchanged apart from the new `source`
    field. Both fallbacks first strip `<script>`/`<style>`/`<noscript>`/
    `<template>`/`<svg>` and HTML comments so markup inside them can't be
    mistaken for content, and both stay regex/string-based (a small
    same-tag depth counter, `sliceElement`, finds an element's matching
    close tag, with a 200k-char scan cap so malformed markup can't make it
    quadratic on a multi-megabyte page).
    1. **schema.org Microdata** (`parseMicrodataRecipe`): the first element
       with `itemscope` and an `itemtype` of `http(s)://schema.org/Recipe`.
       Only the Recipe's *own* `itemprop`s count — one inside a nested
       `itemscope` (the author's `Person`, a review) is skipped, so the
       author's `name` never becomes the recipe name, while a nested
       `HowToStep` that is itself `itemprop="recipeInstructions"` still
       counts, as its full text. Reads `name` (falling back to the page's
       `<h1>`/`<title>`), `recipeIngredient` (or legacy `ingredients`, each
       run through `parseIngredientString`), and `recipeInstructions` (one
       line per block element). A `content` attribute overrides visible
       text, on `<meta>` and elsewhere. `recipeYield` isn't mapped, same as
       the JSON-LD tier, which doesn't map it to servings either.
    2. **Heading heuristic** (`parseHeuristicRecipe`): name from the first
       `<h1>`, else `<title>` minus a ` | Site name`/` - Site name` suffix;
       ingredients from the `<ul>`/`<ol>` items after an `<h1>`–`<h6>`
       whose whole text is "Ingredients"/"Ingredienser" (plus a few other
       languages, an optional trailing colon, and "… till 4 portioner"/"…
       for 4 servings"), continuing past sub-headings ("For the glaze")
       until a heading at the same or a higher level or a method heading;
       instructions the same way after "Instructions"/"Method"/"Gör så
       här"/…. A section with no list falls back to its `<p>`s (where an
       unclosed `<p>` ends at the next block element). No ingredients means
       no result — a page title alone would "succeed" on every blog post.
  - The result carries `source: "jsonld" | "microdata" | "heuristic"`
    (`ImportedRecipe`), passed through `ImportRecipeState.recipe.source` to
    the form. If all three tiers find nothing, `parseRecipeFromHtml`
    returns `null` and the action surfaces
    `dict.mealPlanning.importErrorNoRecipeFound`. That's still expected on
    some real-world pages and isn't treated as a bug.
- **SSRF guard**: this is a server-side fetch of a user-supplied URL, so
  `validateRecipeUrl` (pure) rejects anything that isn't `http:`/`https:`,
  `localhost`/`*.localhost`, and an IP-literal hostname in a
  private/loopback/link-local/reserved range (checked via small CIDR-range
  helpers for both IPv4 and IPv6). The IPv6 check parses the address to its
  16 bytes rather than matching strings (SEC-15), because the WHATWG URL
  parser rewrites `[::ffff:169.254.169.254]` to `[::ffff:a9fe:a9fe]` and a
  dotted-only pattern let that through; and for every range that wraps an
  IPv4 address — IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96`,
  NAT64 `64:ff9b::/96` and 6to4 `2002::/16` — it runs the embedded IPv4
  through the IPv4 check (local-use NAT64 `64:ff9b:1::/48` is refused
  outright). This literal check is the only guard for an IP-literal host,
  since Node never calls `lookup` for one, and it's the same function
  `createPinnedPublicLookup` uses on resolved addresses and every redirect
  hop is re-validated with.
  `fetchRecipeHtml` is built on `node:http`/`node:https` rather than
  `fetch`, specifically so DNS resolution can be pinned: `createPinnedPublicLookup`
  is passed as the `lookup` option on every request, so the *same* `dns.lookup`
  call that gets checked against the private/reserved ranges is the one Node
  connects to — there's no separate "validate, then let fetch resolve again
  to connect" step for a TTL-0/hostile DNS server to answer differently the
  second time (SEC-2; that gap used to exist between a pre-flight
  `assertResolvesToPublicAddress` check and `fetch`'s own resolution).
  Redirects are followed manually specifically so each hop gets its own
  fresh, pinned resolution before being followed, rather than trusting
  automatic redirect handling. The whole import (every redirect hop,
  connect, headers and the full body read) shares one 12s deadline via a
  single `AbortController`, armed until the body finishes reading, not just
  until headers arrive.
  - **Looking like a browser**: bot protection on big recipe publishers
    answered the old `HouseholdHubRecipeImporter/1.0` agent with a 403, so
    each request sends a current desktop Chrome `User-Agent`, a browser
    `Accept` (`text/html,application/xhtml+xml,…`) and `Accept-Language:
    sv-SE,sv;q=0.9,en;q=0.8`.
  - **Compression**: not using `fetch` means negotiating it by hand.
    `Accept-Encoding: gzip, deflate, br` is sent and the body is
    decompressed with `node:zlib` streams (gzip/x-gzip, br, and deflate
    whether zlib-wrapped or raw; a stream the server cut short yields what
    it has). An encoding it can't read (`zstd`, or a multi-value `gzip,
    br`) fails as `fetchFailed` with code `EUNSUPPORTEDENCODING` rather
    than handing compressed bytes to the parser. The size cap (5MB, up from 3MB:
    some real recipe pages are 3–4MB of HTML once unzipped) counts both the
    bytes on the wire and the decompressed bytes while streaming, and tears
    both streams down the moment either passes it, so a zip bomb stops at
    5MB of output.
  - **Charset**: the body is decoded by its byte-order mark, then the
    `Content-Type` charset, then a `<meta charset>` or `<meta http-equiv=
    "Content-Type">` in the first 4KB (a `<meta>` claiming UTF-16 reads as
    UTF-8, as the HTML spec says), then UTF-8 (`TextDecoder`, so
    ISO-8859-1/windows-1252 pages keep their å/ä/ö; an unknown label falls
    back to UTF-8).
  - **Errors**: HTTP 401/403/429 come back as `siteBlocked` (shown as
    `importErrorSiteBlocked`, which points to "Paste a recipe", "Import from
    a photo" or typing the recipe in), any other non-2xx as `fetchFailed`. A failed
    result also carries the HTTP `status` or the connection's error `code`
    (`"timeout"` when the deadline hit) for the log below; neither is shown
    to the user. A body that isn't read (a redirect's, a non-2xx's, or one
    whose `Content-Length` is over the cap) is destroyed, not drained, so
    nothing keeps downloading after the deadline is cleared.
  `recipe-import/fetch.test.ts`
  exercises this network-dependent path by mocking `node:dns`/`node:http`/
  `node:https` (never a real connection) — covering the DNS-rebinding guard,
  the deadline staying armed through the body read and spanning every hop,
  the request headers, each encoding, the zip-bomb cap, charset decoding
  and the status mapping — while the pure
  parsing and pure URL-scheme/IP-literal validation stay unit-tested as
  before. A faked `node:http`/`node:https` can only prove
  `createPinnedPublicLookup` satisfies whatever contract the fake itself
  expects, not Node's real one — `net`'s `autoSelectFamily` (on by default
  since Node 20) makes `http(s).request` always call `lookup` with
  `{ all: true, ... }`, and a `lookup` that ignores `options.all` breaks
  every real request with `ERR_INVALID_IP_ADDRESS`. `recipe-import.real-http.test.ts`
  (deliberately a separate file, so it can leave `node:http`/`node:https`
  unmocked) proves the real contract end-to-end: it spins up a real
  `http.createServer` on loopback and runs `fetchRecipeHtml` against it for
  real, mocking only `node:dns` (so a made-up hostname resolves to that
  server) and, for the one case that needs a real connection to succeed,
  swapping in a different private-address check via the test-only
  `_setPrivateAddressCheckForTests` seam — loopback is genuinely private,
  so that override is what lets the "succeeds end-to-end" case connect at
  all; the "refuses and never connects" case in the same file uses the
  real, unmodified guard; a third case there proves a real gzip,
  ISO-8859-1 response is decompressed and decoded. `importRecipeFromUrlAction` (`recipe-actions.ts`)
  also rate-limits this per household
  (`checkRateLimit("recipe-import:<householdId>", 20/hour)`,
  `dict.mealPlanning.importErrorRateLimited` on refusal) — this action
  makes the server fetch an arbitrary URL, so without a limit a household
  could use it to hammer a third-party host, or repeatedly probe internal
  addresses past the guard above.
- **Feedback**: `importRecipeFromUrlAction` returns `ImportRecipeState`
  (`ActionState & { recipe?: {...} }`, following the same
  `(prevState, formData) => Promise<State>` shape as every other
  `useActionState`-bound action in this file) with a translated `error`
  string on failure or the parsed `recipe` on success; `RecipeFormDialog`
  shows a translated success line ("Imported — review the fields below,
  then save.") rather than closing the dialog, since the point is manual
  review before saving. For a `microdata` or `heuristic` result it shows a
  warning-styled "Review before saving" notice (`importLowConfidence`, in
  both dictionaries) instead, saying the fields were guessed from the
  page's layout and may be incomplete or wrong.
- **Failure reporting**: every failed import except an address that isn't
  a URL (`invalidUrl`) writes one `logger.warn("Recipe import failed")`
  line and a warning-level `Sentry.captureMessage` with the same message,
  tagged `recipeImportHost` (the hostname only, never the path or query,
  which can carry a share token, and nothing about the household or user)
  and `recipeImportReason` (the fetch error, `noRecipeFound`, or
  `parseError`). Fetch failures add the HTTP `status` / error `code`;
  `noRecipeFound` adds the tiers that ran, the page's length and its
  JSON-LD block count, which tell a bot wall or consent page apart from
  markup the parsers misread. A parser that throws (it shouldn't: the
  JSON-LD walks, ingredient lines included, stop eight levels deep) is
  caught and shown as "no recipe found", reported as `parseError` with the
  error's name and the page's length. A spike for one host means that
  site's protection or markup changed.
- **Import from a photo (GAP-54)**: an "Import from a photo" button in the
  same box as the URL input (create and edit) reads a cookbook page, recipe
  card or screenshot. The client resizes the image (`fileToResizedDataUrl`)
  and calls `importRecipeFromPhotoAction`
  (`src/app/dashboard/meal-planning/recipe-photo-actions.ts`), which uses
  the receipt scan's vision provider chain (`resolveAttempts` /
  `runProviderChain`, Gemini then Anthropic; no new third party, the photo
  is never stored, 20 calls/hour per household under
  `recipe-photo-import:<householdId>`). The model returns the title, the
  ingredient lines as printed and the method steps
  (`src/lib/recipe-import/photo.ts`); each line then goes through
  `parseIngredientLine`, so units and quantities match a URL import. It
  never saves: success pre-fills the same form state and shows a "check
  every field against the original" toast; a failed or empty read shows an
  error toast and leaves the form untouched. There is no OCR fallback (the
  Tesseract one is receipt-specific), so with neither `GEMINI_API_KEY` nor
  `ANTHROPIC_API_KEY` set the button is hidden. Unit tests:
  `photo.test.ts`, `recipe-photo-actions.test.ts`; e2e:
  `e2e/recipe-photo-import.spec.ts` (the action is mocked; Playwright's
  webServer sets a placeholder `GEMINI_API_KEY` so the button shows).
  The button and "Paste a recipe" share a row where both labels fit and
  stack where they don't (most phones); a label too long for
  the row at 200% text wraps inside its button (UX-238,
  `e2e/ux-238.mobile.spec.ts`).
- **Paste a recipe (GAP-100)**: a "Paste a recipe" button beside "Import
  from a photo" (create and edit, always shown) opens a text box in the
  same import section for a recipe from a message, an email, a PDF or a
  site that blocks the URL import. "Fill in recipe" runs `parseRecipeText`
  (`src/lib/recipe-import/parse-text.ts`, pure) in the browser: no request,
  no AI, and nothing saved until Save.
  - **Sections**: the first line is the name (chat and Markdown marks
    removed), then each section under the headings the page heuristic knows
    (`INGREDIENTS_HEADING_RE` / `INSTRUCTIONS_HEADING_RE`), plus "Notes" /
    "Anteckningar" / "Tips". Bullets and one step number per line are
    stripped. Servings are read from a line of their own or from the
    ingredients heading ("4 portions", "Serves 4", "Ingredienser (4
    portioner)"), and the source from a "Source:" / "Källa:" line or an
    address above the ingredients. Other text above the first heading is
    left out. "Copy as text" (GAP-43) can be pasted back, in both
    languages; an ingredient with no amount comes back as 1 pcs and a name
    with a comma is split into name and note, as in the other imports.
  - **Amounts**: each line goes through `parseIngredientLine`, after the
    module has rewritten grouped thousands: "1 500 g" (plain or no-break
    space), "1 250,5 g" and "1,250.5 g". A container after the measure
    ("2 400 g tins") keeps the first number as a count, and a number grouped
    with plain spaces needs a unit after it. It also reads the display units
    the shared tokenizer lacks (kopp, fl oz, pint, quart, gallon). This stays
    in the module, so smart add, "Paste ingredients" and the other imports
    read amounts as before.
  - **Errors**: shown under the box, which keeps its text while the form
    stays as it was. `noIngredients` when nothing is found under an
    ingredients heading; `tooLong` past 20,000 characters or more than a
    recipe can hold (method 4000, notes 2000, 100 ingredients), refused
    rather than cut short.
  - **Tests**: `recipe-import/parse-text.test.ts` (round trip of
    `formatRecipeText` in both locales, thousands and pack counts, caps);
    `e2e/recipe-paste-text.spec.ts` (fill in, save, reload, and the error,
    in `en` and `sv`).

### Import recipes from a file (GAP-67)

Switching from another recipe app used to mean re-entering every recipe.
The Recipes tab has an "Import from a file" button (outline, beside "New
recipe"; under the empty-state text when there are no recipes yet) that
opens `RecipeFileImportDialog`
(`src/components/meal-planning/recipe-file-import-dialog.tsx`, lazy-loaded).

- **Formats**: a Paprika export (`.paprikarecipes`: a zip with one gzipped
  JSON entry per recipe; plain-JSON entries are accepted too) and plain
  schema.org Recipe JSON-LD / `.json` (one object, an array, or a
  `@graph`). The kind is detected from the first bytes, not the file name.
  Not supported: photos inside the archive (ignored), Plan to Eat, Mealime,
  Mela and Crouton files.
- **Parser**: `parseRecipeFile` in `src/lib/recipe-import/parse-file.ts`
  (pure; re-exported from `recipe-import.ts`). It reads the zip's central
  directory with `node:zlib` (no new dependency; no zip64 or encryption),
  maps Paprika's `ingredients` lines through `parseIngredientLine`, JSON-LD
  through `mapJsonLdToRecipe` / `flattenInstructions`, and takes servings
  from the first number in Paprika's `servings` or the JSON-LD
  `recipeYield` (default 4). Paprika's `notes` and `source_url` and a JSON-LD
  `url` go to the recipe's own notes and source link (GAP-70), not the method.
  Every field is clamped to the bounds a hand-typed recipe has (name 120,
  method 4000, 100 ingredients, servings 1-1000). An entry that is corrupt,
  unreadable or has no name is skipped and counted (`skipped`), never
  failing the file.
- **Caps**: 5 MB per file (`RECIPE_FILE_MAX_BYTES`, checked on the upload's
  size before it is read, under the 6 MB Server Action body limit) and 200
  recipes (`RECIPE_FILE_MAX_RECIPES`, checked on the entry count before
  anything is inflated). Each entry may inflate to 8 MB and all together to
  64 MB, so a zip bomb stops early (the entry is skipped, or the file
  refused as too large). Errors are `empty`, `tooLarge`, `tooMany`,
  `unsupported`, `noRecipes`, each with its own message in both languages.
- **Two steps, nothing saved before review**
  (`src/app/dashboard/meal-planning/recipe-file-actions.ts`, both under
  `requireHousehold()`, rate limit 30/hour per household under
  `recipe-file-import:<householdId>`): `previewRecipeFileAction` returns
  the list ("38 recipes found", ingredient counts, and an "Already in your
  recipes" badge when the normalized name matches an existing recipe, which
  starts unticked) plus the skipped count. `importRecipesFromFileAction`
  receives the file again with the ticked indexes, re-parses it and saves
  them in one batched transaction; the client never sends recipe content
  back. Out-of-range, non-numeric and repeated indexes are ignored; none
  selected is an error.
- **Ingredients**: saved with their quantity, unit, prep note and original
  line. Each row goes through the shared item resolver (see "One item
  resolver" under "Ingredient → inventory linking") against the
  household's items and learned aliases, read once per file. An import has
  no review step, so a row links only on a confident hit (exact name,
  alias); a size/plural fold (which would also link "cream" to Creamer), a
  fuzzy guess or a tie stays
  unlinked. There is no per-recipe "needs review" flag to set: every
  recipe with ingredients already offers "Review ingredient matches" in
  its sheet, which is where an unlinked row is matched. No inventory item
  is created by an import (an unlinked row is otherwise matched by name
  when cooking or shopping, as for any unlinked row).
- No schema change, no new browser storage.
- **Tests**: `recipe-import/parse-file.test.ts` (gzipped and deflated
  entries, ingredient lines, steps, a corrupt entry skipped with a count,
  JSON-LD forms, size and count caps, an inflate bomb, clamping);
  `recipe-file-actions.test.ts` (tenancy, rate limit, review flags, only
  ticked saved, pantry linking, index validation);
  `e2e/recipe-file-import.spec.ts` uploads a three-recipe archive, imports
  two and finds them after a reload, in `en` and `sv`, on desktop and
  mobile.

### Meal-plan → shopping-list bridge

A planned week's primary action (UX-91) is "Add N missing to shopping list",
where N is the number of ingredients the visible week still needs (counted
on the server by `loadMissingIngredients`, `missing-for-range.ts`, the same
diff the dialog previews). It is a `PrimaryAction` button at the bottom of
the planner, floating above the bottom bar on phones (M2), and it is hidden
on an empty week or when nothing is missing. It opens the review dialog
below; the ⋯ menu keeps "Add missing ingredients to shopping list" for
other date ranges. After adding, the toast says how many items landed and
how many pending rows were topped up ("Added 2 items to "Weekly shop"",
"Topped up 1 item on …", "Added 2, topped up 1 on …", or "Everything was
already on …" when the list already covered everything) and has an "Open
list" action that goes to that list
(`addMissingIngredientsToShoppingListAction` returns `{ listId, addedCount,
toppedUpCount }`). Home's one-tap "add missing" button and the recipe
sheet's say it the same way: the wording lives in one helper,
`addMissingToastText` (`src/components/meal-planning/add-missing-toast.ts`).

**From one recipe (kitchen loop).** A household that cooks without
planning gets the same bridge from the recipe's sheet: "Add missing to list"
(see "Recipe sheet" below) opens this review dialog scoped to that one
recipe instead of a date range. The "Plan period" picker becomes a
"Portions" −/+ stepper (`PortionStepper`, 1–99, starting at the recipe's
servings), and each change re-previews. The title names the recipe ("Add
missing for Lentil soup"), and nothing missing reads "You already have
everything this recipe needs." Everything else is the planner's: the same
target-list picker, editable amounts, top-up rule and toast with "Open
list". The preview is not a second computation: `previewMissingIngredientsAction`
takes a date range **or** `{ recipeId, portions }` (Zod-validated, portions
1–1,000 like a planned meal's), looks the recipe up in the caller's
household for its servings ("Recipe not found" otherwise), and
`loadMissingIngredients` (`missing-for-range.ts`) takes the matching scope.
A recipe scope reads as one unplanned meal of that recipe and goes through
the same expansion, unlinked-name fallback and diff as the planned meals of
a range; week picks and the plan are not read.
The review dialog (`MissingIngredientsDialog`,
`src/components/meal-planning/missing-ingredients-dialog.tsx`) opens from
that button or the ⋯ menu in the weekly planner (`WeekPlanner`). By default it's scoped to the whole visible week — the
pattern every competitor researched (Mealime, Paprika, Plan to Eat, Whisk)
uses — but it can cover any date range up to 31 days (GAP-32):

- **Date range (GAP-32)**: a "Plan period" `<Select>` at the top of the
  dialog offers "This week" (the visible planner week, `[Monday, next
  Monday)`; always selected when the dialog opens, so the default is
  unchanged), "This week and next" (the visible week plus the following one,
  anchored on the planner's week rather than today, same as "This week"),
  and "Custom dates…", which shows From/Through date inputs (Through is
  inclusive in the UI and shifted one day to an exclusive end before
  calling). Changing the period re-runs the preview; a stale response from a
  slower earlier request is ignored. The action takes a half-open
  `{ from, to }` pair of `yyyy-mm-dd` keys, validated with Zod by
  `parseMissingIngredientsRange` in `missing-ingredients.ts` — both must be
  real calendar days, `to` after `from`, and the span at most
  `MAX_MISSING_INGREDIENTS_RANGE_DAYS` (31), enough for "the next two weeks
  before a big trip" or a whole month without letting one preview fan out
  into hundreds of recipe expansions. The dialog runs the same check and
  shows an inline error instead of calling; the server rejects anything
  else with "Invalid date range" without querying. No schema change: the
  range filters `MealPlanEntry.date` directly (scoped through
  `mealPlan: { householdId }` from the session), so it spans however many
  weekly `MealPlan` rows fall inside it, or starts mid-week. For "This week"
  that selects the same entries the old single-`weekStartDate` lookup did,
  since the planner only dates an entry on its own plan's seven days.
  `addMissingIngredientsToShoppingListAction` takes no range: it commits
  exactly the reviewed rows the preview returned, so preview and apply can't
  disagree about which days were included.
- **Ingredient notes (GAP-62)**: a `RecipeIngredient.note` ("ripe",
  "unsalted") rides along. `expandFromGraph` carries it, and
  `computeMissingIngredients` gives each row the first non-blank note among
  the needs that merged into it (a second recipe's note is skipped, never
  concatenated, matching how the list keeps the first row on a duplicate).
  The review dialog shows it as a muted line under the row and posts it as
  `itemNote`; the add action trims it, cuts it to 200 characters (the
  `ShoppingListItem.note` cap from GAP-5) and stores `null` when blank, so the
  shopper sees it under the item on the list and the share page. No schema
  change. The low-stock auto-add (`default-list.ts`) doesn't build rows from
  recipe ingredients, so it has nothing to carry.
- **Custom meal ingredients (GAP-58)**: the "Custom meal…" form has an
  optional multi-line "Ingredients" field, one per line (`maxLength` 1000,
  shown again on Edit), stored as the typed text in the nullable
  `MealPlanEntry.freeformIngredients` (`normalizeFreeformIngredients`,
  `custom-meal-ingredients.ts`: lines trimmed, blanks dropped, `null` when
  nothing is left). Choosing a recipe instead clears it. "Copy last week"
  carries it. The bridge reads the text with the smart add line parser
  (`parseFreeformIngredients`: "2 tortillas" is 2 pcs, "salsa" 1 pcs) for
  recipe-less entries only, matches each line to inventory by the same
  case-insensitive name rule as an unlinked recipe ingredient, and scales
  nothing (a custom meal has no portions). Rows only custom meals need come
  back `fromCustomOnly` and the review dialog lists them last under "From
  custom meals". Marking a custom meal cooked still decrements nothing.
  Week picks and plan templates carry the lines (GAP-99, migration
  `keep_meal_text_in_picks_and_templates`: `freeformIngredients` and `note`
  on `MealPlanPick` and `MealPlanTemplateEntry`): "Back to picks", placing a
  pick, Place all and each one's Undo, and saving, applying or restoring a
  template all keep them. A custom pick's lines count in the review and in
  the "Add N missing" button like a recipe pick's, under "Not on a day yet"
  rather than "From custom meals" (a row carries at most one of the two
  markers).
- **Diffing**: opening the dialog calls `previewMissingIngredientsAction`
  (`src/app/dashboard/meal-planning/cooking-actions.ts`), a read-only preview — no
  rows are written until the user commits. It collects every
  `MealPlanEntry` with a `recipeId` dated inside the chosen range (a
  freeform entry counts only when it lists ingredients, see "Custom meal
  ingredients (GAP-58)" below; one with neither is skipped),
  gathers each recipe's `RecipeIngredient` rows, and resolves each to its
  linked `InventoryItem`. `RecipeIngredient.inventoryItemId` can be null —
  a row saved without a match (see "Ingredient → inventory linking"
  above), or one whose item was since deleted (`onDelete: SetNull`); that
  case, and every custom-meal line, goes through the shared item resolver
  (see "One item resolver" under "Ingredient → inventory linking") against
  one query each of the household's current inventory and learned
  aliases (only when something is unlinked), and counts against an item
  only on a confident hit (exact name or alias); a fold or a fuzzy
  look-alike stays a name.
- **Aggregation/diff**: the pure "sum required quantity per resolved item
  across every recipe/day, subtract what's on hand once (not per
  occurrence), keep only the positive shortfall" step is
  `computeMissingIngredients` (`src/app/dashboard/meal-planning/missing-ingredients.ts`,
  colocated `missing-ingredients.test.ts`) — split out from `actions.ts`
  (a `"use server"` file, which may only export async functions) so it's
  unit-testable without mocking Prisma, the same reasoning the recipe-import
  task's parsing logic uses. Only ingredients whose required quantity
  exceeds current stock are proposed; an item the household already has
  enough of is never suggested. A recipe ingredient's unit and its linked
  inventory item's unit are reconciled via a small fixed conversion table
  (`src/lib/units.ts`, covering the metric/US volume and weight units
  the shared unit vocabulary in `src/lib/quantity-parse.ts` recognizes) — e.g. 1
  liter of olive oil on hand correctly covers a recipe that calls for 3
  tablespoons. **Known simplification**: this table only converts within
  the same dimension (volume↔volume, weight↔weight); it can't cross
  dimensions (cups of flour vs grams of flour needs ingredient-specific
  density we don't have) or convert an unrecognized/count-style unit
  ("clove", "can", "pcs", ...), matching this app's existing preference for
  simple, hand-rolled logic over precision it wasn't asked for. Requirements
  for the same ingredient in mutually convertible units are merged into one
  line (converted into whichever unit was seen first) so the review list —
  and the shopping-list item it produces — never splits one ingredient
  across rows just because two recipes phrased the amount differently;
  requirements in an unconvertible unit still get their own line, as
  before. **Per-item conversions (MATCH-3)**: a requirement only the
  item's saved `ItemUnitConversion`s reconcile (`convertForItem`, see
  "Ingredient → inventory linking") is restated in the item's own unit
  first, so it joins that unit's line and on-hand stock covers it; only a
  unit with no conversion at all is flagged `unitMismatch`. The
  conversions come in with the recipe graph's one query (and the loose
  name-match fallback's inventory query), never a query per recipe
  (PERF-1); the Cook tab uses the same path.
- **Review before committing**: the dialog lists each proposed ingredient
  (name, an editable amount starting at the shortfall, and the unit) behind
  a checkbox (all checked by default, individually deselectable). The
  amount is a `DecimalInput` (decimal keypad, a decimal comma accepted,
  named "Amount of <name>"), outside the checkbox's label so tapping it
  never toggles the row, and disabled with an unchecked row. The server
  reads it with `normalizeDecimal` and Zod (above 0, at most
  `MAX_INGREDIENT_QUANTITY`) and fails naming the row
  ("Check the amount for …") rather than dropping it; a name or unit out
  of bounds (they come from recipes) is still dropped. Home's one-tap
  "add missing" button posts the plan's own amounts, which can't be
  edited there, so it sends `quantitiesSuggested`: a too-large amount is
  capped at `MAX_INGREDIENT_QUANTITY` and an unusable one dropped, rather
  than failing the whole batch with an error nobody could fix. A linked row the
  picked list already has pending shows "On the list: 1 l → 2 l" (what
  adding raises it to) or "Already on the list: 2 l", following the
  amount as it's edited: the preview returns each linked row's pending
  rows on every `ACTIVE` list (`onLists`, one household-scoped query) so
  switching lists needs no round trip. Generic unit conversions only in
  the hint; an unlinked row gets none. There is also a target-list `<Select>` (any
  `ACTIVE` shopping list, or a "New shopping list…" sentinel — same sentinel
  pattern as `CUSTOM_RECIPE_SENTINEL`, here `NEW_SHOPPING_LIST_SENTINEL` in
  `meal-types.ts`) with an optional name field when creating new, and a
  submit button disabled until at least one item is checked. Nothing is
  written until the user confirms.
- **Committing**: `addMissingIngredientsToShoppingListAction` (same file)
  creates the new list if requested (defaulting its name the same way
  `createShoppingListAction` does), then links every checked ingredient
  with `createInventoryLinker` (the shared resolver's confident hits only:
  exact name, the household's learned alias (MATCH-5), or a size/plural
  fold — the same rule as a pasted list or template) over one inventory
  and one alias fetch,
  and writes every row in a single `shoppingListItem.createMany`. A row
  with no match is added **unlinked** for "Resolve mappings" on the list;
  it never creates an inventory item (MATCH-1). An item (or unlinked name)
  already pending (unpurchased) on the target list never gets a second
  row: its oldest pending row is **raised** to the amount asked for,
  converted into the row's unit (`convertForItem`, with the item's saved
  conversions when the row is in its own unit), when that's more, and left
  alone when it already covers it or the units don't convert. Raised, not
  summed: the preview diffs the plan against the pantry, not the list, so
  a second "Add missing" for the same week (after planning one more meal)
  asks again for everything the first one added, and summing would double
  it. Wanting more than the plan needs is one edit of the amount. New rows
  and raises are written in one transaction; a raise is scoped to the
  list and to still-pending rows, and an estimate already on the row
  scales with the amount. On success the dialog closes and a `sonner`
  toast confirms which list the items were added to.
- **Substitution hints (GAP-25)**: a missing ingredient with a common,
  reliable swap gets a muted "Try instead: …" line under it in the review
  list ("no buttermilk? milk with 1 tbsp lemon juice per cup…"), the next
  step Paprika and Plan to Eat offer besides "buy it". The table is
  `src/lib/inventory/substitutions.ts` (colocated
  `substitutions.test.ts`): a static list of about two dozen staples
  (dairy, eggs, leaveners, starches, sugars, wine, vinegar, alliums), each
  listed under its English and Swedish names, stored normalized with the
  shared `normalizeItemName` and mapped to a stable key, the same approach
  as AUTO-2's category dictionary. The hint text is per locale in
  `mealPlanning.substitutions.<key>` (en.ts/sv.ts), so Swedish users get
  Swedish products and measures (filmjölk, msk, dl) rather than a
  translated US tip. A test checks that both dictionaries cover exactly the
  table's keys. Matching is deliberately stricter than auto-categorization:
  the whole ingredient name must be a listed name, allowing only case,
  punctuation and an English plural `-s` on the last word. "Chocolate
  milk" or "egg noodles" therefore get no hint, because a wrong cooking
  instruction is worse than none. The lookup runs in the client dialog
  (the table is static and dependency-free), and the hint is advisory
  only: it never changes what gets added to the shopping list. No AI, no
  schema change.

**Week picks** count too (see "Week picks" below): `loadMissingIngredients`
also reads the picks of every `MealPlan` whose week overlaps the range
(`weekStartDate` after `from − 7 days` and before `to`), scaled by their
portions exactly like entries, so the planner's "Add N missing" button and
the review dialog include meals that aren't on a day yet. A row only picks
need comes back `fromPicksOnly` and the dialog lists those last, under "Not
on a day yet", with a line saying picked meals count for their whole week
whichever dates are chosen. A question about one meal of the day (Home's tonight's dinner,
`mealType`) leaves picks out, since a pick has no slot. The button shows when
the week has meals on days or picks.

### Mark meal as cooked → inventory decrement

A "Mark as cooked" button (`MarkCookedDialog`,
`src/components/meal-planning/mark-cooked-dialog.tsx`, the primary action
in a planned meal's sheet in `WeekPlanner`) lets a
household decrement inventory for the ingredients a specific `MealPlanEntry`
actually used, once they've cooked it.

- **Competitor research**: checked how Grocy, Paprika, AnyList, and Mealime
  handle this. Paprika/AnyList only use pantry state to pre-check items off
  a *generated shopping list*; Mealime has no pantry awareness at all.
  Grocy is the one competitor that decrements stock for a cooked recipe —
  via a manual "consume" action with a fulfillment/preview step first, not
  an automatic decrement tied to the calendar. That manual-trigger-with-
  preview pattern is what's copied here, for the same reason Grocy uses
  it: a meal plan diverges from what's actually cooked (skipped, doubled,
  an ingredient swapped out), and even with the small unit-conversion table
  described above (`src/lib/units.ts`) there are still unconvertible cases
  (an unrecognized unit, or one from a different dimension) — a silent
  automatic decrement could drift inventory numbers wrong with no easy fix.
- **Idempotency**: `MealPlanEntry.consumedAt` (null until cooked) makes
  `markMealEntryCookedAction` a no-op on a repeat/stale submit, mirroring
  `RecurringTemplateAck`'s idempotent-acknowledgement pattern elsewhere in
  this app. The cook's transaction claims the entry first
  (`updateMany` where `consumedAt` is still null) and deducts only if
  that claim won, so two cooks in flight at once (a double tap, an
  assistant's retry) take the ingredients off once; the loser rolls back
  and gets the same `alreadyCooked: true` as an already-cooked entry. The
  dialog then says the meal was already marked as cooked and offers no Undo
  (UX-237): this call doesn't know what the first one took, so undoing it
  would credit nothing back. Both answers revalidate the planner, so a page
  that still offered the button shows the meal as cooked. Once set,
  `MealEntryRow` swaps the button for a static "Cooked" checkmark. Only entries with a linked `recipeId` get the
  button — a freeform entry has no ingredients to decrement.
- **Preview**: opening the dialog calls `previewCookedIngredientsAction`
  (`src/app/dashboard/meal-planning/actions.ts`), which reuses the exact
  same `expandRecipeIngredients` call and `portionsMultiplier` scaling
  as the shopping-list bridge above, plus its same fallback for an
  unlinked ingredient (the shared item resolver, confident hits only, so
  "eggs" deducts from "Egg" but "mjöl" never from "Mjölk";
  `cook-inventory.test.ts`). An ingredient that still doesn't resolve to
  an existing `InventoryItem` comes back in `notCounted`
  (`previewCookForRecipe` in `cook-inventory.ts`; one row per
  `RecipeIngredient`, a sub-recipe used twice summed), with the resolver's
  one clear guess (`guessItemId`: a fuzzy hit with no equal second) and,
  only then, the household's items as `pickerItems`. Record prep reads
  just the counted rows (`previewCookedIngredientsForRecipe`).
- **Not counted, fixed in place**: the dialog lists those ingredients
  under "Not counted" (`NotCountedIngredients`,
  `src/components/meal-planning/not-counted-ingredients.tsx`), each with
  Skip (the default: nothing comes off, as before) / Same as… / Don't
  track. Same as… opens an item picker with the guess pre-picked (never
  applied without the tap) and, once an item is picked, the same amount
  line as a checklist row (suggested by `computeCookedIngredients`, so it
  converts the same way and can offer "Remember"). There's no "Add to
  pantry": a new item has nothing to take off. On submit the fixes post
  next to the rows (`linkIngredientId`/`linkItemId`,
  `untrackIngredientId`) and `applyCookFixes` saves them in the cook's
  transaction, every id checked against the household: Same as… sets the
  `RecipeIngredient`'s item (and learns the ingredient's base name as an
  alias, as the recipe review does), Don't track sets
  `RecipeIngredient.untracked` and remembers the name as untracked, so
  neither comes up again. A linked ingredient posts the same
  `itemId`/`itemQuantity` pair as a checklist row, so it comes off in this
  cook and Undo credits it back like any other. Undo reverses every fix
  the cook saved too: `applyCookFixes` returns what it changed with the
  values from before (`CookFixesUndo`: each ingredient's earlier
  `untracked`/item, each alias's earlier target or that there was none,
  each conversion's earlier factor or that there was none), the cook
  returns it in `undo.fixes`, and the toast's Undo posts it back to
  `revertCookFixes`, which checks every id against the household again. So
  a "Don't track" tapped by mistake and undone doesn't keep the ingredient
  out of every later missing list, auto-add and cook, and an alias it
  overwrote gets its old target back.
  Two rows for the same item (an ingredient linked to an item the checklist
  already had) take off one after the other. The "No inventory items are
  linked" line shows only when there is neither a counted nor a not-counted
  row.
- **Aggregation**: `computeCookedIngredients`
  (`src/app/dashboard/meal-planning/cooked-ingredients.ts`, colocated
  `cooked-ingredients.test.ts`) sums each resolved `InventoryItem`'s
  required quantity across ingredient rows. Decrementing is always
  denominated in the inventory item's own unit (never the recipe
  ingredient's); the same `src/lib/units.ts` table used by the shopping-list
  bridge converts a recipe row's unit into it where the two are recognized
  and in the same dimension, and otherwise the item's saved conversions do
  (`convertForItem`, MATCH-3: "300 g" of flour counted in 2 kg bags
  suggests 0.15). A row that still doesn't reconcile (an unrecognized
  unit, or a different dimension with no saved conversion) is flagged
  (`unitMismatch`) and suggests `0` rather than a guessed conversion —
  the household sees the recipe's own required quantity/unit alongside it
  and enters the equivalent themselves. When none of the row's recipe
  amounts converted and they share one unit a conversion can be saved for
  (`rememberUnit`), typing an amount offers a "Remember: 1 clove = 2 pcs"
  checkbox (the factor is the typed amount over the recipe's amount,
  `rememberedFactor`, within the conversion bounds). Ticked, the cook saves
  it as the item's `ItemUnitConversion` (`rememberItemUnitConversion`, the
  helper put away's unit question uses), so the next cook suggests the
  converted amount. Record prep doesn't offer it.
- **Review before committing**: every row is checked by default with an
  **editable** quantity input (unlike the shopping-list bridge's read-only
  suggested quantity — this is a real mutation, so the default must be
  correctable before it's applied), plus on-hand quantity for context.
  Nothing is written until the user submits.
- **Committing**: `markMealEntryCookedAction` re-verifies each submitted
  item belongs to the household, clamps each decrement at 0 (same as
  `adjustQuantityAction` in `src/app/dashboard/inventory/actions.ts`), and
  sets `consumedAt`, all inside one `$transaction`.
- **Short-lived undo only**: once marked cooked, it's final — consistent
  with "no in-place edit for meal entries" above, and for the same inventory-
  drift reason a meal plan can diverge from what was actually cooked. The one
  exception is `undoMarkMealEntryCookedAction`
  (`src/app/dashboard/meal-planning/cooking-actions.ts`), fired from an
  "Undo" action on the confirmation toast (`MarkCookedDialog`) that's visible
  for a few seconds after submitting — it targets the fat-finger case (an
  accidental tap on the wrong entry), not a considered correction made later.
  It credits back what the cook actually took off each item (`undo.taken`:
  the decrement stops at 0, so with 1 in stock two rows of 1 take off 1
  and Undo credits 1, not the 2 posted), re-verified against the
  household, same as the commit path, puts back the cook's fixes (above),
  and clears `consumedAt`, inside its own
  `$transaction`; it's idempotent like the commit action (a no-op once
  `consumedAt` is already null, so a stale/double-clicked toast can't credit
  inventory back twice). Once that window closes there's no further undo — a
  wrong decrement discovered later is corrected the same way any inventory
  number is corrected: the existing +/- adjuster on the inventory page.
  When the cook pushed ingredients into low stock (AUTO-8), the toast says
  how many were added to "Next shop", and the same Undo also removes those
  rows via `undoAutoAddedItemsAction` — undoing the cook undoes everything
  it caused.
  Deleting the meal-plan entry afterward doesn't reverse the decrement
  either, for the same reason.
- **"I cooked this" without a plan (kitchen loop)**: the recipe sheet's "I
  cooked this", and Cook mode's "Done — mark as cooked" when Cook mode was
  opened from the Recipes tab, open the same `MarkCookedDialog` for a recipe
  instead of an entry (title "I cooked Lentil soup"). It adds a "Portions"
  −/+ stepper (1–99, starting at the recipe's servings) above the checklist;
  each change re-previews through `previewCookedRecipeAction`, which is
  `previewCookedIngredientsForRecipe` with the recipe looked up in the
  caller's household. The hint says where the meal goes ("Will be saved
  on today's plan as dinner", the meal in lower case mid-sentence in both
  languages): today on the browser's own calendar (`toLocalDateKey`) in the
  recipe's own meal type when it's tagged with exactly one (`mealTypeForCook`:
  a breakfast porridge cooked at 17:00 is still breakfast), else the slot
  for the time of day (`mealTypeForHour`, `meal-types.ts`: breakfast before
  11, lunch before 16, dinner after, never a snack). The meal is created only on confirm, never when the dialog
  opens, so closing it leaves nothing behind. `markRecipeCookedTodayAction`
  validates the recipe, portions, date and slot (Zod). When the same
  recipe is already planned for that day and not cooked yet (and not eaten
  from a prep batch), that's the meal being cooked, so it's the one marked;
  otherwise it upserts that week's `MealPlan` and creates the
  `MealPlanEntry`. A second entry would leave the planned one to be cooked
  again later, taking the ingredients off twice and counting the cook
  twice. It then hands the same form to `markMealEntryCookedAction` with
  that entry's id, so the decrement,
  idempotency, leftovers, low-stock auto-add and Cook soon clearing are the
  planner's own code, not a copy. If that rejects the cook (a bad leftovers
  count, a failed write), a new entry is deleted again (a planned one
  stays planned). The dialog cooks at most once per opening, so a double
  tap or a second Enter queued behind the first doesn't create a second
  meal. The meal stays on
  today's plan as cooked, so it counts toward the recipe's "Cooked N
  times". The toast is the planner's, with one difference: when the cook
  created the meal (`entryCreated`), its Undo calls
  `undoMarkRecipeCookedTodayAction`, which runs
  `undoMarkMealEntryCookedAction` and then deletes the entry it created
  (only while uncooked, household-scoped), so an undone "I cooked this"
  leaves nothing on the plan or in the cooked count; when it cooked a meal
  that was already planned, Undo is the planner's own and the meal goes
  back to planned, uncooked. A second tap on a
  stale toast finds no entry and does nothing. There is no "Plan
  leftovers" button here, since the Recipes tab has no planner to host it;
  recorded leftovers still land in Meal prep.
- **One word for portions (UX-95)**: English says "portions" everywhere a
  recipe's yield shows (recipe list and form, per-portion nutrition and
  cost, planner, Mark as cooked, Meal prep); the Prisma column stays
  `servings`.
- **The add-meal sheet names the day and searches recipes (UX-96)**: the
  title reads "Add dinner · Mon 12" (the slot currently picked, then the
  day), so the sheet says what it adds and where. The "Recipe" field is a
  search input (`role=combobox`) with its list rendered inline in the sheet
  (`ComboboxInlineList`, `<Combobox inline open>`), not a popup that only
  got the sliver above the sheet's edge: it filters as you type, shows
  about five 44 px rows before scrolling, and says "No recipe matches"
  when empty. Order is "Custom meal…", "From meal prep" (when a batch has
  portions left), then favourites, then recently cooked recipes
  (`orderRecipesForPicker`, from `getRecipeCookedStats`, passed down by
  `PlannerTabSection`), then the rest alphabetically. The typed text is
  only a filter; the chosen row keeps its check mark. Pinned by
  `e2e/meal-planner-rows.spec.ts`. The blurred page behind is every
  sheet's shared backdrop and is unchanged.
- **Leftovers (GAP-8)**: the dialog has an optional "Portions left over"
  number input, blank by default. Blank or 0 means no leftovers, and
  nothing is ever inferred from `servings` vs `portions` (Guardrails:
  suggest, don't silently mutate). The value is validated by
  `leftoverServingsSchema` (`src/app/dashboard/meal-planning/leftovers.ts`,
  colocated `leftovers.test.ts`): a whole number from 0 to 100, where 100 is
  a typo guard rather than a real limit. An invalid value rejects the whole
  cook before anything is written. When it's above 0,
  `markMealEntryCookedAction` records the leftovers **in the same
  `$transaction`** as the decrement, so a cook that rolls back never leaves
  a stray batch behind:
  - **Since GAP-49 the leftovers are a `PreparedBatch`** of the cooked
    recipe (see "Meal prep (GAP-49)" below), the same thing a prep session
    records: `totalPortions` = `remainingPortions` = the servings typed,
    `cookedByMemberId` the session member (`findSessionMemberId` in
    `prep-assign.ts`), and the default eat-by date
    (`defaultBatchExpiry`, cooked time + `LEFTOVERS_SHELF_LIFE_DAYS`, 3
    days; see "The day it was cooked" below). Three days is the conservative end of the usual 3–4 day
    guidance for cooked food, and the same value
    `SHELF_LIFE_CATEGORY_DEFAULTS` uses for meat. A batch can be planned
    portion by portion and shows on the Meal prep tab and the dashboard
    card; the old inventory row could only sit in the inventory list with
    an expiry badge, and nothing could plan from it. Every cook of the
    same dish makes its own batch with its own eat-by date, rather than
    merging into one row that can only carry one date.
  - **The day it was cooked (GAP-114)**: a planned meal from before today
    (the user's own day) can be logged late, or really be cooked late, and
    only the cook knows which. So once such a meal has a leftovers count
    above 0, "Cooked on" ("Lagad") appears under the field with the planned
    day ("Mon, Dec 28") and "Today" ("Idag"). It starts on the planned day,
    or on today when Cook mode's "Done — mark as cooked" opened the dialog.
    It isn't asked without leftovers (nothing else keeps the day), for a
    meal dated today or later, one eaten from a batch, a week pick's "Mark
    as cooked today" or "I cooked this". The dialog posts `cookDay`
    (`planned` or `today`), never a date, and any other value rejects the
    cook before anything is written. With `planned` on an entry dated before
    today (`todayKey`, from the browser's time zone cookie), the batch's
    `cookedAt` is the entry's `date` and its eat-by date follows from that;
    otherwise both follow from the tap. `consumedAt` is always the tap, so
    "Last cooked" still shows the day the meal was logged.
    `markRecipeCookedTodayAction` always passes `planned`: its `date` is the
    day it was cooked. `e2e/leftovers-cook-day.spec.ts` covers the dialog
    and the eat-by date on the Prep tab.
  - **The old "Leftovers: …" inventory rows are no longer created**, but
    the ones that already exist are left alone (no data migration). They
    are ordinary inventory items now: edited, used up or deleted from the
    inventory page like any other.
  - A meal that is itself eaten from a batch has no leftovers field (see
    "Mark as eaten" below), and the action ignores one a stale dialog
    still posts.
  - **Undo**: the action returns a `LeftoversChange` (`{ batchId }`).
    `MarkCookedDialog` passes it to `undoMarkMealEntryCookedAction`, which
    validates it with `leftoversChangeSchema` and deletes the batch inside
    the undo's own transaction, behind the same `consumedAt` idempotency
    guard. The delete is a `deleteMany` with `householdId` in the filter,
    so a `batchId` from another household matches nothing. Once "Plan
    leftovers" (below) has put a portion of it on the plan the batch is
    real, so, like `undoRecordPrepAction`, the undo keeps it and only skips
    that part; the ingredients are still credited back. A malformed
    payload also skips only the leftovers part.
  - When both happen, the confirmation toast shows the AUTO-8 "added to
    Next shop" message instead of the leftovers one ("saved 2 portions to
    Meal prep"), so there's only one toast. A single Undo still reverses
    both.
- **Plan leftovers (GAP-39)**: when a cook recorded leftovers of a recipe,
  the confirmation toast also has a "Plan leftovers" button next to Undo.
  Tapping it calls `suggestLeftoversDayAction` (`planner-actions.ts`,
  read-only): the first day after the later of today and the cooked meal's
  date with no `DINNER` entry, found by `nextFreeDinnerDay` in `leftovers.ts`
  over the next 60 days of the household's plan (colocated tests). It then
  opens the existing `AddToPlanDialog` (now also usable controlled, without
  its own trigger, with a prefilled date and a hint line) with that recipe,
  the leftover servings as portions and the suggested day. It stays a
  suggestion: nothing is added until the household presses "Add to plan";
  closing the dialog adds nothing. On confirm the dialog posts the
  leftovers batch's id as `preparedBatchId`, so `addMealEntryAction` plans
  the slot through `assignInTx` and it eats from the batch (it gets the
  Prepped badge, and the portions come off the batch) instead of being a
  fresh cook of the same recipe. The day can be changed, and assigning
  never replaces another meal: a slot with something else planned fails
  with "That meal slot already has something planned", so a day that
  already has a dinner is never overwritten. The portions field isn't
  capped at the batch's remaining portions in the dialog; asking for more
  fails on the server with "Not enough portions left in this batch". No
  schema change, setting or automatic scheduling. `e2e/plan-leftovers.spec.ts`
  covers confirming (including the Prepped badge on the new slot) and
  dismissing.

### Meal prep (GAP-49)

A household that batch-cooks ("Sunday: 8 portions of chili, 6 of curry")
records each dish as a `PreparedBatch` and spends its portions across the
planner, so the plan and the fridge agree on how much is left. Design:
`docs/archive/MEAL_PREP_DESIGN.md`. It lives on a
fourth meal-planning tab, **Meal prep** (`?tab=prep`, `PrepTab` in
`src/components/meal-planning/prep-tab.tsx`), plus a "From meal prep"
source in the add-meal dialog and a card on the home dashboard. No schema
change: the `PreparedBatch` model and the two `MealPlanEntry` fields
landed earlier (PR #179, see the data model above). No browser storage.

- **One render per action (PERF-19).** Every meal-prep and fill-week action
  that succeeds calls `revalidatePath(MEAL_PLANNING_PATH)`, so its response
  already carries the re-rendered page and the client does not call
  `router.refresh()` after it (that rendered the page and ran its queries a
  second time). That covers unassigning a portion, Plan portions (success),
  and the Undo toasts for record prep, discard and fill empty days; the
  toasts run outside a transition and still update the page. The one
  deliberate refresh left is Plan portions' error path, where nothing was
  revalidated and the dialog must show the plan as it is now. The
  cookie-driven refreshes (release notes seen, preferences) stay: no action
  revalidates there.

- **Data rules.** `remainingPortions` is the portions not yet handed to a
  planner slot, and the invariant is `0 ≤ remainingPortions ≤
  totalPortions`. A slot eating from a batch has `preparedBatchId` set,
  `preparedPortionsUsed = portions = n` (n ≥ 1), and `recipeId` equal to
  the batch's recipe. Every write path below keeps those in step, which is
  why an edit that changes the dish or the portions unlinks the entry
  rather than leaving it half-linked. A prep is 1–5 dishes
  (`MAX_PREP_DISHES`), each 1–100 portions (`MAX_LEFTOVER_SERVINGS`). The
  default eat-by date is `defaultBatchExpiry` (cooked time + 3 days, the
  leftovers shelf life), overridable per dish. The schemas and arithmetic
  are pure, in `prepared-batch-calc.ts` (`recordPrepSchema`,
  `assignPortionsSchema`, `portionsAfterReturn`, `isActiveBatch`, …,
  colocated tests). A batch is **active** while it has portions left or any
  uneaten entry still links to it (once every linked meal is eaten, an
  emptied batch is done); `getActiveBatches`
  (`prepared-batches.ts`, `cache()`-wrapped) loads only those, soonest
  eat-by first, then oldest cook. Inactive batches aren't shown anywhere
  and aren't cleaned up in the background; they go when discarded or with
  their recipe.
- **Assigning: a conditional decrement.** Every path that hands portions
  to slots (Plan portions, "From meal prep", Plan leftovers) goes through
  `assignInTx` (`src/app/dashboard/meal-planning/prep-assign.ts`, a plain
  server module rather than a `"use server"` file, so it can run inside
  another action's transaction without becoming an endpoint of its own).
  It takes the total in one `updateMany` whose filter includes
  `remainingPortions >= n` and the household, so two concurrent assigns can
  never drive the count negative: the second matches no row and throws
  `PrepAssignError("prepNotEnoughPortions")`, which rolls the whole
  transaction back. Then per slot it finds or creates that week's
  `MealPlan`. If the slot plans this dish fresh (unlinked, not yet
  cooked), it links that entry ("lasagna on Thursday" becomes "lasagna
  from the batch"). Otherwise it creates a linked entry. Another dish, a freeform meal, another batch's slot or a cooked meal is
  the household's plan and stays, and the portion is added beside it as
  a new linked entry (owner feedback: prepped food goes wherever it is
  eaten, next to another dish or a meal already planned). The link to a
  fresh entry is guarded (`preparedBatchId: null, consumedAt: null` in the
  filter); if that entry changed since the read, the portion gets its own
  entry instead. All slots land or none do.
- **Returning: an optimistic write.** Unplanning, deleting or editing a
  linked entry gives its portions back through `returnEntryPortionsInTx`,
  after the caller has reset or deleted the entry with a filter on the
  values it read (so a double click returns the portions once). The batch
  update is optimistic: it only writes if `remainingPortions` still has the
  value just read, capped at `totalPortions` by `portionsAfterReturn`. A
  concurrent assign in between would otherwise be overwritten and its
  portions handed out twice. On a miss it throws `BatchChangedError`, the
  whole transaction (the entry write too) rolls back, and the action
  returns the translated generic error, "Something went wrong. Please try
  again.", without reporting it to Sentry: it's an expected race, and the
  household just retries. A batch already gone has nothing to take
  portions back.
- **Deleting the recipe.** `deleteRecipeAction` deletes the recipe's
  batches with it (cascade), but first, in the same transaction, unlinks
  every entry eating from them (`preparedBatchId` null and
  `preparedPortionsUsed` 0), since the FK's `SetNull` alone would clear
  only the id and leave the pair out of step. The meals stay planned and
  cook fresh.
- **Record prep.** The tab's full-width "Record prep" button
  (`RecordPrepDialog`, `record-prep-dialog.tsx`) opens a two-step dialog:
  dish rows (recipe select, a `PortionStepper` defaulting to the recipe's
  servings, an optional eat-by date, "Add another dish" up to 5), then the
  same ingredient review checklist "Mark as cooked" uses
  (`CookedIngredientsChecklist`), over every dish's ingredients scaled to
  `portions / recipe.servings`. `previewPrepIngredientsAction` merges the
  dishes into one row per inventory item, since the checklist submits one
  decrement per item (rice under both the curry and the chili). The
  suggested amounts are in the item's own unit, so they always add up. The
  recipe's own required amounts only add up while the dishes agree on the
  unit: 1125 g of flour plus 3 dl isn't "1128" of anything, so a row whose
  dishes use different units states the need in the item's unit instead,
  from the summed suggestion. `recordPrepAction` checks every recipe id
  against the household before writing anything, then in one transaction
  deducts the reviewed rows and runs the AUTO-8 low-stock "Next shop"
  auto-add (`deductCookedIngredients` in `cook-inventory.ts`, shared with
  `markMealEntryCookedAction`, so a prep and a cook never disagree on how
  stock moves) and creates one batch per dish, all with one `cookedAt`.
  The toast ("Recorded 2 dishes · 14 portions") has Undo and, for a
  one-dish prep, a "Plan portions" shortcut. **Undo**
  (`undoRecordPrepAction`) deletes the batches and credits the rows back
  (`creditCookedIngredients`), and the client takes the auto-added rows
  off "Next shop" with `undoAutoAddedItemsAction`, as mark-cooked does,
  but only after the prep undo has succeeded: the two run in sequence, so
  a refused undo leaves the prep and its "Next shop" rows in place and
  toasts the refusal. It
  is idempotent (batches already gone credit nothing) and **refuses** with
  "Some of these portions are already planned. Unplan them first." once
  any portion is on the plan: by then the prep is real, and undoing it
  would silently unplan meals. Like mark-cooked's undo, a deduction that
  was clamped at 0 is credited back in full.
- **Plan portions.** Each batch card's primary action (disabled while the
  batch has no portions left) opens
  `PlanPortionsDialog` (`plan-portions-dialog.tsx`), starting on the week
  of the later of today and the cook date. It reads weeks itself with
  `loadPlanSlotsAction` rather than the page's `?week=`, so paging weeks
  never moves the Planner tab, and selections are kept across weeks so
  one save can plan this week's dinners and next Monday's lunch. Each day
  lists its four meal slots, grouped by day on phones. Every slot is
  selectable; one that already plans something shows the dishes' names
  under the slot, and the portion is planned beside it (see Assigning).
  That line wraps in full, however many dishes or however long their
  names (UX-185, DESIGN.md M9), rather than truncating behind a hover
  title a phone can't reach.
  **Days before today are hidden** (UX-100): prepped food can't be
  eaten in the past, so the first week lists today onward, Previous week
  is disabled there (the server would still accept a past slot,
  harmlessly). A selected slot gets a portions stepper
  (default 1), and a live "3 of 5 left after this" counter turns into
  "2 portions too many — only 5 left" and disables save when over. Each
  save is capped at 28 selected slots in total, however many weeks they
  span (`assignPortionsSchema`; 28 is one week of four meals a day). The
  dialog doesn't guard the cap, so a save with a 29th slot is rejected by
  the server as invalid input. When a save fails (out of portions,
  say), nothing was written, so the dialog reloads the week and keeps the
  selection. When the
  request never arrives (offline, weak signal), loading and saving both
  catch the rejection and show "Couldn't reach the server. Check your
  connection and try again." with a retry, in the dialog rather than the
  page's error boundary (DESIGN.md M8).
- **"From meal prep" in the add-meal dialog.** When any batch has
  portions left, `MealEntryDialog`'s recipe select gains a "From meal
  prep" option: pick the batch ("Chili · 5 left") and a portions stepper
  capped at what's left. It posts `preparedBatchId`, and
  `addMealEntryAction` re-checks the batch belongs to the household and
  routes it through `assignInTx` (one portion unless the form says
  otherwise), ignoring any recipe or freeform name. Only when adding:
  editing a meal into a batch slot isn't offered.
- **On the planner.** A linked entry's row shows a "Prepped" badge and,
  while uneaten, its sheet has a "Don't use prep" button
  (`unassignBatchPortionAction`): the meal stays planned, cooks fresh, and
  its portions go back to the batch. Its cook button reads "Mark as eaten"
  with a fork-and-knife icon, and once eaten the row says "Eaten" ("Äten")
  rather than the "Cooked" a fresh meal shows: it was cooked at prep time.
  The "Mark as eaten" dialog has no ingredient checklist and no leftovers field, since
  the ingredients came off at prep time and the portions off the batch
  when the slot was planned. It posts no item rows, and its undo passes
  none, so even an entry edited while the dialog was open can't credit
  undeducted rows back. `markMealEntryCookedAction` and its undo, for a
  linked entry, only set and clear `consumedAt` whatever a stale dialog
  posts. An eaten meal keeps its portions eaten: unplanning isn't offered,
  and deleting it doesn't return them.
- **Delete and edit return portions.** `deleteMealEntryAction` (now
  returning `ActionState`) deletes an uneaten linked entry and returns its
  portions in one transaction; on a `BatchChangedError` the confirm dialog
  toasts the error and the meal stays planned. `updateMealEntryAction`
  keeps the link while the recipe and the portions stay the same, but
  when either changes it unlinks the entry first in the same transaction
  (guarded on the values it read), returning the portions (unless it was eaten), and the
  meal cooks fresh. Moving a linked entry keeps the link, since its
  portions don't change.
- **Copy week doesn't carry links.** `copyWeekAction` and
  `fillEmptyDaysAction` copy recipe, freeform name and portions only; a
  copied slot cooks fresh. Copying the link would spend portions the
  batch never handed out (a unit test pins it).
- **Discard and its undo.** "Discard" on a card (confirm, then an undo
  toast) runs `discardBatchAction`: in one transaction it resets every
  linked entry to `null`/0 (the FK's `SetNull` would clear only the id),
  deletes the batch, and returns a `DiscardSnapshot` of the batch and the
  entries that drew portions. The meals stay planned and cook fresh.
  `undoDiscardBatchAction` re-validates the snapshot (`discardSnapshotSchema`,
  which also rejects `remainingPortions` above `totalPortions`), re-checks
  the recipe and the cook against the household (a cook who left since is
  dropped, unattributed), and recreates the batch under its old id; a
  repeated Undo finds it back and does nothing. The snapshot records
  whether each entry was already eaten at the discard. It re-links only
  entries that are still the household's, still unlinked, still the
  batch's dish and portion count, and still eaten or uneaten as they were,
  so an entry edited after the discard keeps its new state rather than
  breaking the linked-entry invariant, and an uneaten one cooked fresh
  since isn't claimed by the batch. An entry that can't be re-linked has
  its portions returned to the batch instead of vanishing, unless it was
  eaten at the discard: those portions were spent then. A malformed or no-longer-fitting snapshot is a silent no-op.
- **Home dashboard card.** `src/app/dashboard/page.tsx` shows a "Meal
  prep" card only when some active batch has portions left: up to three,
  soonest eat-by first, each with "5 of 8 portions left · Eat by <day>"
  and a "View meal prep" link to `?tab=prep`. A batch whose last
  portions are only planned stays on the Prep tab but not on the card,
  where there's nothing left to eat. Dates are formatted in UTC, like the
  Prep tab, so the server and every browser name the same day.
- **Tenancy.** Every action calls `requireHousehold()`, re-checks every
  batch, entry and recipe id from the client against the household, and
  writes in one `$transaction`. Batches are found with `householdId` in the
  filter, entries through `mealPlan: { householdId }`.
- **Tests.** `prepared-batch-calc.test.ts`, `prepared-batches.test.ts`,
  `prep-actions.test.ts` (tenancy with foreign ids, validation, over-assign
  and partial assign rolled back, return on unassign and delete, the
  optimistic race, undo refused once planned, discard and re-link guards),
  plus `planner-actions.test.ts` and `cooking-actions.test.ts` (a linked
  entry eaten without deduction, leftovers creating a batch, copy week
  without links). `e2e/meal-prep.spec.ts` runs on desktop and mobile. The
  first test records a batch (ingredients off inventory), opens Plan
  portions from the toast, checks past days are hidden (Previous week disabled) and that a slot
  with another dish names it and can still be picked, plans a lunch and that dinner, steps portions to the cap,
  sees the overdraw message, saves, reloads for the count, the Prepped
  badges and the other dish still planned, deletes one slot to get its portion back, marks the other eaten
  with inventory unchanged (its row now says "Eaten"), and discards. The second checks the dashboard
  card and its link, adds a planner meal "From meal prep", and gives it
  back with "Don't use prep".

### "Use it up" recipe suggestions

BACKLOG GAP-1, from the 2026-09-23 competitive gap scan: Grocy's headline
feature is surfacing recipes whose ingredients overlap with what's expiring
soon or already running low, instead of only listing every recipe flat. The
Recipes tab (`RecipeManager`) renders a dismissible chip row
(`UseItUpSuggestions`, `src/components/meal-planning/use-it-up-suggestions.tsx`)
above the recipe list — e.g. "Chicken stir-fry uses 2 things expiring soon" —
computed by `computeUseItUpSuggestions`
(`src/lib/inventory/use-it-up-calc.ts`, colocated `use-it-up-calc.test.ts`).

- **Read-only, and deliberately a *partial*-overlap ranking**: unlike
  `getCookableRecipes` ("Cook now," full-match — at most a couple of
  ingredients missing, see cookable-recipes.ts), a recipe can rank here even
  with plenty of *other* missing ingredients, as long as it uses at least one
  item worth working into tonight's cooking. It never creates a `MealPlan`
  entry or writes to `InventoryItem` — a suggestion only ever links out to
  the recipe already sitting in the same tab (BACKLOG.md's Guardrails).
- **What counts as "worth using up"**: an `InventoryItem` with `quantity > 0`
  (see below) whose `getExpiryStatus` (`src/lib/inventory/expiry.ts`) is
  `"expired"` or `"soon"`, or whose `getStockStatus`
  (`src/lib/stock-status.ts`) is `"low"` — the same two predicates the
  inventory table and notification center already use, computed once in
  `page.tsx` from the same `inventoryItem.findMany` already fetched for the
  ingredient-name autocomplete rather than a second query. An item that's
  both expiring and low is reported as `"expiring"` — the more urgent
  framing.
- **Zero-quantity gate**: `reasonFor` (`use-it-up-calc.ts`) excludes any item
  at `quantity <= 0` from *both* reasons — you can't "use up" something you
  already have none of; that gap belongs to the shopping-list bridge, not
  this feature. This matters in practice, not just in theory: every
  ingredient created from a recipe's "Create new" row starts at
  `quantity: 0, lowStockThreshold: 0` (see "Ingredient → inventory linking" above), which
  makes `getStockStatus` report it as `"out"` from the moment it's created.
  Without this gate almost any recipe with a freshly-added ingredient would
  misleadingly surface a suggestion (caught in PR #24 review before merge).
- **Matching ingredients to inventory**: prefers each `RecipeIngredient`'s
  linked `inventoryItemId`, falling back to a case-insensitive name match —
  the same loose-match fallback `getCookableRecipes` uses for an ingredient
  whose link was cleared by a since-deleted inventory item (`onDelete:
  SetNull`). A recipe's match count is deduplicated by matched item id, so
  the same ingredient listed twice doesn't inflate it.
- **Ranking**: sorted by match count descending, then — on a tie — a
  suggestion with an expiring-reason match ahead of one that's low-stock-only
  (using up something already low makes it run out even sooner, so it's the
  less urgent of the two on equal footing), then a starred recipe ahead of
  an un-starred one (see "Recipe favorites" below), then recipe name, capped at 5
  suggestions — the same "keep it short and actionable" reasoning as
  `MAX_MISSING_TO_SURFACE` in cookable-recipes.ts. **Product call (PR #24
  review)**: low-stock stays as a first-class reason rather than being
  dropped — a slowly-dwindling item is a legitimate signal, not just noise —
  but this expiring-first tie-break keeps the more urgent framing on top
  when both apply.
- **Chip wording**: reason-specific ("uses N things expiring soon" / "…
  running low") when every match in a suggestion agrees, a neutral "expiring
  soon or running low" phrasing when a suggestion mixes both.
- **Dismissal**: per-recipe, persisted in `localStorage`
  (`mealPlanning.useItUpDismissed`, listed in `src/lib/cookie-inventory.ts`)
  keyed by recipe id → a signature of the matched ingredient names, mirroring
  `MealVarietyRecap`'s count-keyed dismissal: a dismissed "uses milk, eggs"
  chip stays hidden, but a since-changed "uses flour, sugar" nudge for the
  same recipe isn't suppressed by yesterday's dismissal. Dismissal is
  per-device only, same as `MealVarietyRecap`.

### Recipe discovery (catalog)

A direct user request (no BACKLOG item): the Recipes tab only knew what the
household typed or imported, so a new household started from a blank list.
"Discover" (`DiscoverSheet`, `src/components/meal-planning/discover-sheet.tsx`,
opened from `RecipeManager`'s toolbar and, on an empty recipe list, as the
empty state's secondary action beside New recipe, which stays the one
primary (DESIGN.md M2)) offers a built-in
catalog of recipes, ranked by how much of each the household already has in
its pantry. Design: `docs/archive/RECIPE_DISCOVERY_DESIGN.md`.

- **The catalog** lives in `src/lib/recipe-catalog/data.ts`: 120 recipes, each
  written for Squirrel and bilingual (`Localized<T>` = `{ en, sv }`, see
  `types.ts`), with metric units `src/lib/units.ts` recognises. Ingredient
  names are the plain word people use for a pantry item ("milk", "yellow
  onion"); anything that isn't part of that word (chopped, for serving) goes
  in `note`. This matters because ranking matches those names against
  inventory item names. `tags` must be truthful (a vegan recipe contains no
  egg, shrimp paste or egg noodles); the diet filter would otherwise be
  wrong exactly where it is relied on. The first `FEATURED_COUNT` (12)
  entries are a curated, varied featured set, so reordering the file changes
  what an empty pantry sees.
- **Server-only.** `data.ts` is a few hundred KB of text, so it is imported
  only by the discover actions and never by a `"use client"` module;
  `src/components/client-bundle-guard.test.ts` ("keeps the recipe catalog out
  of every client component's imports") fails `npm test` if that changes. The
  client gets only ranked `CatalogResult`s (id, name, tags, servings, counts).
  Client-safe code (`rank.ts`, `types.ts`) stays free of zod and prisma.
- **Ranking** (`rankCatalogRecipes`, `src/lib/recipe-catalog/rank.ts`,
  colocated test): score = `haveCount / totalCount` plus `EXPIRING_BOOST`
  (0.15) per distinct expiring ingredient, capped at `EXPIRING_BOOST_CAP` (3).
  The cap stops a recipe using five expiring things but covering a third of
  its ingredients from outranking one the household can nearly cook tonight.
  Ties break on more expiring matches, then `haveCount`, then the localized
  name. Default limit is 30. "Expiring" is `getExpiryStatus(...) !== null`,
  i.e. soon or already expired. Pantry items at `quantity <= 0` are ignored,
  the same gate as "Use it up". The pantry is normalised once per call into a
  map (duplicate rows merge, expiring if any is) and each catalog name's
  normalised form is memoised per object, so matching is a map lookup:
  ranking the full catalog against a 200-item pantry takes about a
  millisecond (it was ~700 ms comparing every pair), guarded by a timing test
  in `rank.test.ts`.
- **Pantry matching uses both languages.** A pantry name matches an
  ingredient when it equals the ingredient's `en` OR `sv` name
  (case-insensitive, accent-folded via `normalizeForSearch`). The pantry is
  free text in whatever language the household types, which need not be the
  UI language, so a current-locale-only match would make a Swedish pantry look
  empty to an English-speaking member. Search stays current-locale-only, so a Swedish query doesn't hit
  English names that happen to share letters. `normalizeForSearch` folds
  accents but not å/ä/ö, which are separate letters in Swedish ("lok" must not
  find "lök"). Search is a plain substring match, never a RegExp.
- **The household's own lists search more loosely (GAP-112).** The Inventory
  search, the item catalog and the Recipes tab (with the assistant's
  `list_recipes`) use `nameMatchesSearch` (`src/lib/name-search.ts`): the
  name contains the typed text ignoring case, or, when the typed text has no
  accents itself, the name with its accents stripped does, å/ä/ö included.
  So "kottfars" finds "Köttfärs", "creme" finds "Crème fraiche" and "lok"
  does find "lök", but "får" doesn't find "Farinsocker". This differs from
  `normalizeForSearch` above on purpose. That function also decides which
  ingredients count as in the pantry, where a wrong match misleads, and
  Discover searches a large catalog. These lists hold only the household's
  own names, where an extra hit costs less than a miss: told there is no
  match, the household adds or buys the thing again. Tested in
  `src/lib/name-search.test.ts` and `e2e/accent-search.spec.ts`.
- **Saved recipes are hidden.** A catalog recipe whose `en` or `sv` name
  equals a saved recipe's name (normalised as above) is dropped, so Discover
  never offers what the household already has, even after the household
  switches language.
- **Browsing vs. searching.** With no query and no tags the list is "good with
  what you have": only recipes with `haveCount >= 1`. If none qualify (empty
  pantry, or nothing in it is a known ingredient) it falls back to the
  featured set (sliced before hiding saved ones so it doesn't grow to
  backfill). That fallback is headed "Popular to start with", not "Good with
  what you have": the sheet switches heading when browsing and every row has
  `haveCount` 0. Once the user searches or picks tag chips (several allowed; a
  recipe must have all of them) covered-or-not recipes are all shown. A row
  (and the preview) shows "You have N of M" only when N > 0; "You have 0 of
  M" is noise.
- **Actions** (`src/app/dashboard/meal-planning/discover-actions.ts`, colocated
  test): `searchRecipeCatalogAction({ query, tags })` and
  `getCatalogRecipeAction(id)`. Both call `requireHousehold()` outside the
  try/catch (it redirects when signed out) and never take a household id from
  the client; the pantry and saved names come from `loadDiscoverContext`
  (`src/lib/recipe-catalog/pantry.ts`). Input goes through zod but is cleaned,
  not rejected (a search box has no error to show): a missing or malformed
  input object or query becomes empty, the query is cut at 100 chars, tags go
  through `parseRecipeTags`, and an id that isn't a string of at most 100
  chars, or names no catalog recipe, returns `errorNotFound` with
  `notFound: true` (the preview branches on that flag to go back to the
  list). zod in a `"use server"` module never reaches a client bundle; the
  bundle guard stops at the directive. A load failure returns a localized
  `error` rather than throwing. Neither action writes.
- **Save and plan hand-off.** A pick is converted by `catalogToParsedRecipe`
  (`to-parsed.ts`) into the same `FileRecipe` shape the file importer
  produces and opens the normal `RecipeFormDialog` in create mode through its
  `initialRecipe` prop, so the user reviews it and the usual ingredient
  review/linking applies; nothing is stored until they press Save. "Add to
  plan" does the same, then opens the Add to plan dialog for the new recipe.
  `createRecipeAction` returns `createdId`, surfaced as the form's
  `onCreated`. The sequencing is deliberate: the pick is committed to state
  first and the form opened from an effect (the form reads `initialRecipe`
  while opening, so opening from the click handler would seed it with the
  previous pick); and the plan picker opens only from `onClosed`, once the
  form has finished closing, so the form's focus return and history `back()`
  don't fight the second dialog. `onClosed` also clears the pick, so a
  cancelled save can't reappear pre-filled; "New recipe" has its own form.
- **First list.** `page.tsx` calls `loadDiscoverContext` and ranks the opening
  list server-side, so the sheet shows results without a round trip. The
  sheet keeps the last query's results (race-guarded) for subsequent
  searches.
- **No browser storage**, so nothing in `src/lib/cookie-inventory.ts`.
- **Tests.** `data.test.ts` (catalog invariants), `rank.test.ts`, `to-parsed.test.ts`, `discover-actions.test.ts`,
  the bundle guard, and `e2e/recipe-discover.spec.ts` (suggestions, no "You
  have 0 of" row, search and tag filter, last-query results, save through the form, add to plan, a second
  pick refilling the form, blank "New recipe" after a cancel, phone fit).
- **Known limits.** No fuzzy matching ("tomatoes" does not match "tomato"; same
  looseness as `getCookableRecipes`' fallback). A catalog recipe that lists
  water counts it toward coverage, and a pantry rarely has "water" in stock, so
  those recipes read slightly less covered. `page.tsx` adds one inventory and
  one recipe query (`loadDiscoverContext`) to every Recipes render, even if
  Discover is never opened.

#### AI recipe ideas

An optional "Ask for ideas" button in the Discover sheet asks the configured
AI model for a few recipes built from what the household has at home.

- **Gating.** The button renders only when `GEMINI_API_KEY` or
  `ANTHROPIC_API_KEY` is set (`page.tsx` passes the same check as
  `photoImportConfigured`, handed on as `aiAvailable`); without a key it is
  not in the DOM. `suggestRecipeIdeasAction` also answers
  `ideasNotConfigured` to a direct call without a key.
- **Rate limit.** Keyed per household (`recipe-ideas:<household>`), 20 requests
  per hour; over it the action answers `ideasRateLimited`.
- **What is sent** (`src/lib/recipe-ideas/ai.ts`). Names, which of them
  expire soon, and the diet filters; never quantities, prices or dates
  (the privacy page says the same): inventory items
  with quantity > 0, items expiring soon first (otherwise in the order the
  pantry query returns them; the cap never cuts an expiring item before a
  non-expiring one), capped at 60, and the names of saved recipes, capped at
  50, plus the selected diet tags and the locale. No quantities, prices or
  other household data. The user message is a few labelled data blocks, one
  name per line ("Expiring soon, use these first (data, one per line):",
  "Pantry items (data, one per line):", "Recipes they already have, don't
  repeat these (data, one per line):"). Each name has every run of whitespace
  and control characters (newlines included) collapsed to one space, so it
  stays on a single line and can't fake a new section, and is capped at 80
  characters. The system prompt says the pantry and recipe names are data, not
  instructions, and must never be followed as such.
- **Validation.** The reply must match the zod schema (`recipeIdeasSchema`).
  Ideas with no usable name or ingredients are dropped, and so is an idea with
  any invalid ingredient (e.g. a quantity of 0 or less, or no name): one bad
  ingredient drops the whole idea rather than leaving a recipe with a gap. So
  is any idea whose
  name matches a saved recipe (case- and accent-insensitive), so the list never
  offers what the household already has. If none survive the action answers
  `ideasNone`. Provider busy answers `ideasBusy`, any other failure
  `ideasFailed`.
- **Nothing is stored.** Ideas live in the sheet's state only and are dropped
  when it closes. The model's answer is never written to the database; saving
  an idea goes through the ordinary recipe form, like a catalog pick.
- **UI.** An outline button under the diet chips (the currently selected tags
  are used; the search box is not). While it runs it reads "Thinking up
  ideas…", is `aria-busy` and disabled, and the catalog list stays in place.
  Ideas show in an "Ideas for you" section above the catalog list, each row
  badged "AI idea". Opening one shows the same preview from the in-memory
  recipe: no Have it / Missing markers and no "You have N of M" line (it is
  not matched against the pantry), with the same Save and Add to plan actions.
  Errors show inline under the button (`role="alert"`).
- **Offline / dropped connection** (DESIGN.md M8). A failed request rejects
  the Server Action call rather than answering, so both calls in the sheet
  catch it: "Ask for ideas" shows `ideasFailed` inline, and a catalog search
  shows the existing inline "couldn't load" with Try again and keeps the
  previous rows. Either way the sheet stays open (an uncaught rejection would
  reach the dashboard error boundary). A rejection for a request that is no
  longer the latest is ignored, like a stale answer. Handing off to Save or
  Add to plan drops the ideas and ignores an answer still on its way, the
  same as closing.
- **Time limit.** The action's provider chain shares a 50 s deadline, so
  `src/app/dashboard/meal-planning/page.tsx` exports `maxDuration = 60` (the
  same reasoning as the inventory page's): on Vercel a Server Action's limit
  is its route's, 15 s by default. It covers the recipe photo import on the
  same page too.
- **Privacy page.** "Third parties" lists Recipe ideas among the AI features
  (only on button press; item names and recipe names only; nothing stored),
  alongside Recipe photo import (GAP-54), which was missing from that list.
- **Tests.** `ai.test.ts`, `discover-actions.test.ts`, and in
  `e2e/recipe-discover.spec.ts` the ideas list, its preview without pantry
  markers, clearing on close, the inline error, and (with the action POST
  aborted at the network level) the offline error for both ideas and search,
  with the sheet still open. The e2e server runs with a
  placeholder `GEMINI_API_KEY` (for the photo import), so the button is shown
  there and the action is mocked at the Server Action POST; the hidden-without-
  a-key case is not reachable from that suite.

### Recipe last cooked

BACKLOG GAP-46: each `RecipeManager` row (in its meta line, and in full in
the recipe's sheet) shows how often and when its recipe
was last cooked, e.g. "Cooked 3 times, last 12 Sep", so a household can see
what has dropped out of rotation. No schema change: it reads back
`MealPlanEntry.consumedAt`, which "Mark as cooked" already sets.

- **Query**: `getRecipeCookedStats(householdId)` in
  `src/app/dashboard/meal-planning/recipe-cooked-stats.ts` is one `groupBy
  recipeId` over the household's entries (`mealPlan: { householdId }`) that
  have a recipe and a `consumedAt`, taking the count and the latest
  `consumedAt`. It runs only for the Recipes tab, with the household from
  `requireHousehold()`; covered by the colocated unit test.
- **Label**: `mealPlanning.recipeCookedValue` is a `{ one, other }` pair in
  `en.ts` and `sv.ts`. A never-cooked recipe has no entry and shows no line
  (not "0 times"). The date is the UTC day of the latest `consumedAt`, as the
  planner formats its days, so the server render and every browser agree.
- **Not in scope**: no filter by last cooked. The list can be sorted by it
  (see "Recipe sort (GAP-80)").

### Recipe sort (GAP-80)

AnyList's 2026 recipe beta sorts a collection by date prepared and by times
made. The Recipes tab has a sort `Select` ("Sort recipes" / "Sortera recept")
after the tag and course filters, in the same wrapping row. On a phone the
search keeps the first row and the two filters and the sort share the second.
No schema change.

- **Options**: A–Z (default, the page query's `name` order), Longest since
  cooked ("Längst sedan lagad": never-cooked recipes first, then the one
  cooked longest ago; the label names the direction because "Last cooked"
  read as most recent first),
  Most cooked (highest count first, never cooked counting as 0), Newest
  (`Recipe.createdAt`, latest first). Ties fall back to the name.
- **Where**: client-side in `RecipeManager`'s `filteredRecipes` memo, via
  `sortRecipes` in `src/app/dashboard/meal-planning/recipe-sort.ts`, from the
  GAP-46 `recipeCooked` stats and `createdAt` (an ISO string on `recipeRows`
  in `page.tsx` and on `RecipeData`). The Cook soon shelf stays on top in its
  own order; only the list below follows the sort.
- **State**: per visit, nothing in cookies or storage. It isn't a filter, so
  the "no matches" copy is unchanged.
- Tests: `recipe-sort.test.ts` (each order, never-cooked placement, name
  tie-break), `e2e/recipe-sort.spec.ts` (desktop and mobile: relative order
  of two seeded recipes under Most cooked and Longest since cooked).

### Recipe planned dates

BACKLOG GAP-55: the recipe's sheet on the Recipes tab shows when the recipe is
next on the plan, e.g. "Planned: Tue 21 Oct, Sat 25 Oct", so a household
doesn't plan the same dish twice unawares. The upcoming side of "Recipe last
cooked". No schema change.

- **Query**: `getRecipePlannedDates(householdId)` in
  `src/app/dashboard/meal-planning/recipe-planned-dates.ts` is one `findMany`
  over the household's `MealPlanEntry` rows (`mealPlan: { householdId }`) with
  a recipe and `date >= today` (UTC midnight, so today counts), ordered by
  date. It keeps the first 3 distinct days per recipe. It runs only for the
  Recipes tab, with the household from `requireHousehold()`; covered by the
  colocated unit test (scoping, past dates excluded, the limit).
- **Label**: `mealPlanning.recipePlannedLabel` ("Planned:" / "Planerad:")
  then the weekday, day and month in the user's locale (UTC day, like the
  planner). Each date links to `/dashboard/meal-planning?week=<monday>`. A
  recipe with no upcoming entry has no key and shows no line. The row's meta
  line is unchanged (M6); the line is only in the sheet.
- **Not in scope**: past dates (see "Recipe last cooked"), and whether an
  upcoming entry is already cooked.

### Recipe favorites

BACKLOG GAP-18, from the same competitive gap scan: AnyList and Paprika let
a household mark the recipes it actually likes and use that to bias
suggestions. `Recipe.isFavorite Boolean @default(false)` (migration
`recipe_is_favorite`) is a single household-wide flag — not a per-member
rating or a star scale, the same minimal-first call `HouseholdTask` v1 made
for assignment. It answers "which recipes does this household like", and
any member's star is everyone's star.

- **Toggle**: a star button at the start of each `RecipeManager` row, left
  of the part that opens the recipe's sheet. It's a click action
  (`toggleRecipeFavoriteAction(recipeId)` in
  `src/app/dashboard/meal-planning/recipe-actions.ts`) called inside its own
  `useTransition`, with `useOptimistic` so the star fills immediately and
  snaps back if the save fails (the same pattern as `AutoAddSetting`). The
  action flips the stored value itself rather than accepting a desired
  state from the client, and scopes its lookup to `requireHousehold()`'s
  household, so a foreign recipe id is a silent no-op (the same IDOR guard
  as `deleteRecipeAction`). Accessibility: the button has a stable
  localized `aria-label` (`mealPlanning.favoriteAriaLabel`) and conveys
  on/off through `aria-pressed`, so the label doesn't flip as well.
- **A tiebreaker, never a filter**: favorites never hide an un-starred
  recipe and never outrank a better match. In the Cook tab
  (`computeCookableRecipes`, `cookable-recipes.ts`) the sort is missing-
  ingredient count, then favorites first, then name. A starred recipe
  missing one thing still sorts below an un-starred one missing nothing,
  and a starred recipe missing more than `MAX_MISSING_TO_SURFACE` still
  drops out. In "use it up" (`computeUseItUpSuggestions`) the star comes
  after both waste-prevention keys (match count, then expiring-before-low-
  stock) and before name. Both orders are covered by the colocated
  pure-calc tests.
- **Not in scope**: no favorites-only filter or separate page, and the
  Recipes list itself stays alphabetical. The star is visible there, and
  search already narrows the list.

### Cook soon shelf (GAP-51)

BACKLOG GAP-51, from the competitor scan of AnyList's meal-planning queue.
Favorites are permanent and the planner is dated; "that chili I want this
week" sat in between and got lost or was planned on an arbitrary day.
`Recipe.cookSoonAt DateTime?` (migration `recipe_cook_soon`) is null for a
recipe that isn't queued and the time it was queued otherwise.

- **Toggle**: a "Cook soon" / "Remove from Cook soon" button in the recipe's
  sheet, under "Add to plan" (the row itself stays two lines, M6). A click
  action, `toggleRecipeCookSoonAction(recipeId)` in `recipe-actions.ts`,
  with `useOptimistic` and a toast saying which way it went. The action
  flips the stored value and scopes its lookup to `requireHousehold()`'s
  household, so a foreign id is a silent no-op (same as the favorite star).
- **Shelf**: queued recipes show in a "Cook soon" group above the list on
  the Recipes tab, oldest first (`splitCookSoon`, `cook-soon.ts`). The
  search and tag filter apply to it too, and the group is absent when
  nothing is queued. The rest of the list stays alphabetical.
- **Clears itself**: `clearCookSoon` (`cook-soon.ts`) runs when the recipe
  is put on the planner (`addMealEntryAction`, and `updateMealEntryAction`
  when an entry is switched to it) and when a meal of it is marked cooked
  (`markMealEntryCookedAction`, inside its transaction). Undoing a cook
  doesn't re-queue it. Copy week and Fill empty days don't clear it: they
  re-plan or auto-pick, they aren't the household deciding the day.
- **Suggest, don't mutate**: nothing else reads `cookSoonAt`. It doesn't
  change the Cook tab's ranking, "use it up", the shopping list or the
  planner.

### Week picks

Choose the week's meals before deciding which day. On the Planner tab a
"Picked for this week" tray (`WeekPicksTray`,
`src/components/meal-planning/week-picks-tray.tsx`) sits above the days and
holds meals chosen for the visible week but not placed on a day yet.

- **Data**: `MealPlanPick` (migration `meal_plan_picks`): `mealPlanId`,
  `recipeId?` or `freeformName?`, `portions`, `freeformIngredients?` and
  `note?` (kept from a meal sent back, GAP-99; the tray doesn't show or edit
  them), `carriedFromWeek?`,
  `createdByUserId?` (plain id, resolved to "Picked by Anna" through the
  household's members), `createdAt`. A separate table rather than a nullable
  `MealPlanEntry.date`, so no reader of entries (calendar feed, search,
  recaps, templates, notifications) ever sees an undated row. A pick has no
  meal slot: the slot is chosen when placing, dinner preselected. Deleting a
  recipe deletes its picks. Clearing sample data keeps (and untags) a sample
  week that has picks and a sample recipe someone picked, so it never takes
  a household's picks with it.
- **Actions** (`pick-actions.ts`, all click actions, household from
  `requireHousehold()`, every query scoped through `mealPlan.householdId`):
  `addPicksAction` (several at once, recipes checked against the household,
  week's plan found or created; picking leaves Cook soon alone),
  `undoAddPicksAction`, `removePickAction` (sent when the Undo toast closes),
  `placePickAction` (deletes the pick and creates the entry in one
  transaction, in the plan of the date's own week; clears Cook soon like
  `addMealEntryAction`), `placePicksAction` (Spread's Place all,
  in one transaction, dinner; a dinner someone planned since the preview
  opened is skipped and counted, never doubled, and that pick stays in the
  tray with a toast saying so) and `unplaceEntriesAction` ("Back to picks":
  entry back to a pick in the same week; refused for a cooked meal or one
  eaten from meal prep). A pick placed or removed elsewhere meanwhile fails
  with "That meal isn't in your picks any more".
- **Weeks that are over**: `addPicksAction` and `unplaceEntriesAction`
  refuse a week before the current one ("That week is over …"), and the
  planner hides the tray (it has no picks there after carry-over) and "Back
  to picks" on those weeks.
- **Undo restores the pick**: a place's Undo (and Place all's) sends back
  each pick's picker, carry-over week and own week, so it returns as it was.
  The server checks them: the picker must be a household member, the
  carry-over week a Monday before the pick's week and the week not over;
  a value that fails is dropped rather than failing the Undo. "Back to
  picks" on a planned meal makes a pick that's the caller's and not
  carried, since an entry doesn't remember where it came from.
- **Tray**: no picks yet: one line and a "Pick meals" button (an empty week
  keeps its mascot empty state below). With picks: chips with name and
  portions; on phones one row that scrolls sideways (`ChipScroller`) with
  edge fades, 44 px arrow buttons that show only when there is more in that
  direction (the swipe's tap path, M7) and a small track thumb (hidden when
  everything fits; an arrow with nothing to show is hidden from assistive
  tech too), and newly added picks scroll into view at the end (only when
  one is added, not when one leaves); from `sm` the chips wrap. "Spread over
  the week" shows when a dinner from today on is free. A week that already
  has meals and no picks gets one line (M6): "Every pick is on a day." with
  "Pick more" only when this week's picks were placed while the planner was
  open, otherwise the neutral "Pick meals for the week now and choose the
  days later." with "Pick meals" (after a reload, or for a household that
  never picked). The day grid shows as soon as a week has picks.
  A pick leaves the tray at tap time and comes back with a toast if the
  server says no.
- **Picker** (`PickMealsDialog`): multi-select sheet with search, Cook soon
  first, then favourites, then all recipes (recently cooked first), a
  portion stepper per ticked recipe (default its servings), custom meals,
  and a sticky "Add N meals". Toast with Undo.
- **Placing**: tapping a chip opens its sheet (`PlacePickDialog`): slot
  segmented control (Dinner preselected; 14 px labels, never truncated,
  four across or 2×2 when the sheet is narrower than 21rem, a container
  query so 320 px and large text both fit), the week's seven days each
  saying what's in that slot (every meal on its own line, in full, wrapping
  rather than truncated: UX-214, M9) or "<Slot> free", "Mark as cooked today" for a recipe
  pick (places it on today's dinner, then the usual Mark as cooked review
  runs on the new entry; closing the review without cooking takes it off
  today and back to its own week's tray, so cooking without placing holds),
  and "Remove from picks" apart at the bottom (Undo). A day's "+ Add meal"
  lists "From this week's picks" first, as the same scrolling chip row,
  placed in the slot chosen there. A placed meal's sheet has "Back to
  picks". Every place has an Undo, and the toast names the slot ("Placed as
  dinner on Tue 4").
- **Spread over the week** (`SpreadPicksDialog`, `suggestSpread` in
  `src/lib/week-picks-spread.ts`): a preview, nothing saved until "Place
  all", one Undo puts everything back. Free dinners only (today onwards),
  three rules each shown as the row's reason: the recipe's usual weekday
  from cooking history (`habitWeekday`: cooked at least twice on it and on
  it for at least half its cooks in the last 26 weeks), then the most
  perishable picks on the earliest days, then pick order. Shuffle rotates
  the pick-order rows (hidden when it can't change anything). Picks that
  don't fit stay in the tray, with a note saying how many.
- **Perishability signal** (`pickFreshness`): per linked, tracked
  ingredient of the recipe (not its sub-recipes), the days left on an
  in-stock item's expiry date, or for an item that isn't in stock (so will
  be bought) its shelf life (`shelfLifeDays` or the category default in
  `shelf-life.ts`; "never expires" ignored). The shortest wins; a pick
  counts as perishable at 3 days or fewer (`PERISHABLE_WITHIN_DAYS`, the
  meat default), so an onion's 5-day produce default doesn't make every
  recipe jump the queue. No signal means the pick falls to pick order.
- **Desktop** (fine pointer, `sm` and up): chips and planned meals are
  draggable; drop a pick on a day (into the day's open slot, the one
  its "+ Add meal" preselects: dinner, or the first free slot once dinner is
  planned), a meal on another day (keeps its
  slot, `moveMealEntryAction`) or a meal on the tray (Back to picks). The
  click path: clicking a chip lifts it (`aria-pressed`), the tray says
  "Choose a day for …" with "More options" (the pick's sheet) and Cancel,
  and every day shows "Place here" (the day's open slot, like a drop);
  Escape puts it down, and so does turning on Select. Touch screens of any
  width get the sheet instead.
- **Carry-over** (`carryOverPastPicks`, `week-picks.ts`): when the meal
  planning page loads, picks still in a week that has ended move to the
  plan of the week containing today, with `carriedFromWeek` set to the week
  they came from (kept from the first move if carried twice). Move on read,
  no cron: the tray is the only place picks show. Each move is guarded on the
  pick still sitting in a past week, so concurrent loads move it once. Those
  chips are dashed with a history icon ("From last week" for screen readers
  and in the pick's sheet), and that load shows "N meals moved over from last
  week" when the planner is showing the current week, where they landed.
- **Tests**: `pick-actions.test.ts`, `week-picks.test.ts`,
  `week-picks-spread.test.ts`, the bridge case in `cooking-actions.test.ts`;
  `e2e/week-picks.spec.ts` (pick → shop count → place → back to picks;
  spread + undo; remove, undo, remove for good; "From this week's picks";
  mark as cooked today and closing its review; the phone row's arrows;
  carry-over; the tray's copy) and `e2e/week-picks-drag.desktop.spec.ts`.

### Meal-plan search (GAP-59)

BACKLOG GAP-59, from AnyList's search across the meal-plan calendar. The
planner shows one week at a time, so "when did we last have lasagna?" meant
paging back week by week. Read-only, no schema change.

- **Field**: `MealPlanSearch` (`src/components/meal-planning/meal-plan-search.tsx`)
  sits under the week bar on the Planner tab, with a visible "Search the
  meal plan" label (a 44 px field on phones, M3). After two characters
  (`MEAL_SEARCH_MIN_CHARS`) it waits 250 ms for a pause in typing, then calls
  `searchMealPlanAction` (`search-actions.ts`), a click-style action that
  takes the household from `requireHousehold()` and only the text from the
  client (capped at 100 characters).
- **Loader**: `searchMealPlan` (`meal-plan-search.ts`) is one
  household-scoped `MealPlanEntry` query: recipe name or `freeformName`
  contains the text, or (GAP-79) one of the recipe's ingredient names does
  (all case-insensitive), the entry's date within 365 days either side of
  today (UTC), newest first (dinner before lunch within a day), at most 20.
  Each result carries `matchedIngredient`, set only when the name didn't
  match.
- **Results**: a list of links "Tue, Oct 21 · Dinner · Lasagna" (date in the
  viewer's language), each to `/dashboard/meal-planning?week=<Monday>`. When
  only an ingredient matched, a second muted line reads "Ingredient: Salmon
  fillet" (GAP-79). An
  empty answer says "Nothing planned matches that." and a failed call says so
  inline; a slow reply for older text never shows under newer text.
- **Tests**: `meal-plan-search.test.ts` (household scoping, window, cap,
  freeform names, week key), `search-actions.test.ts`, and
  `e2e/meal-plan-search.spec.ts` (plans a custom meal two weeks ahead,
  searches it, follows the link; desktop and mobile; GAP-79 adds a recipe
  found by an ingredient, in `en` and `sv`).

### Recipe sheet: Add to plan and instructions (UX-92)

A recipe's sheet on the Recipes tab (`RecipeRow` in `recipe-manager.tsx`)
answers "what's for dinner?" without opening Cook or Edit.

- **Instructions**: when the recipe has any, the steps appear as a numbered
  list under the ingredients (`splitSteps`, the same one-step-per-line split
  Cook mode uses). A recipe without instructions shows no section. They and
  the notes are read when the sheet opens (see "Recipe text loads on open").
- **Add to plan**: the first button in the sheet's action list. It closes the
  sheet and opens the same `AddToPlanDialog` the Cook now tab uses (date,
  meal type, portions defaulting to the recipe's servings), controlled by the
  row. The Planner tab's week is passed in as `plannerWeekStartKey`, so a
  date in another week gets the "View that week" toast. Covered by
  `e2e/recipe-sheet-plan.spec.ts`.
- **Add missing to list and I cooked this (kitchen loop)**: the next two
  buttons, so a household that cooks without planning still gets the
  shop → cook → stock loop. "Add missing to list" (only when the recipe has
  ingredients or sub-recipes) closes the sheet and opens the bridge's review
  dialog for this recipe (see "Meal-plan → shopping-list bridge", "From one
  recipe"); "I cooked this" opens the recipe mode of `MarkCookedDialog` (see
  "Mark meal as cooked", "I cooked this without a plan"). Placement
  (DESIGN.md Hierarchy, M2, M6): the sheet has no ⋯ menu; its hierarchy is
  one primary in the sticky footer (Cook, with Edit beside it) and a list of
  outline actions above it. Both new actions are outline buttons in that
  list, not primaries, so Cook stays the sheet's one primary and the footer
  doesn't grow a third button on a 412 px phone. They sit right under Add
  to plan because the three are one journey in the order it happens (plan,
  shop, cook), above the occasional actions (Cook soon, Review matches,
  Copy, Duplicate). They aren't behind a menu either: they're what the
  sheet is opened for as often as Add to plan, and a menu would hide the
  loop the finding was about. Covered by `e2e/recipe-sheet-loop.spec.ts`.
- **Linked ingredients (UX-203)**: an ingredient linked to a pantry item
  is a link to its item page (MATCH-6). A one-per-line list of links isn't
  running text, so on touch (`max-sm`, `pointer-coarse`) a linked row is a
  44 px flex row with 8 px between rows (DESIGN.md M3). The link stretches
  to the row's height and its `::after` covers the whole row, so a tap on
  the quantity or prep note opens it too, while the link's accessible name
  stays the ingredient's own. Covered by `e2e/ux-203.spec.ts` (also on the
  `tablet` project), which measures the open sheet's touch targets.

### Cook mode (GAP-42)

Paprika, Mealie and Tandoor all have a "cook" view. Squirrel showed a
recipe's `instructions` only inside the edit form, a dialog that dims
mid-recipe. `CookModeDialog` (`src/components/meal-planning/cook-mode-dialog.tsx`)
is a full-screen read view for cooking from a phone.

- **Entry points**: a "Cook" button in a recipe's sheet (its primary
  action, beside "Edit recipe" in the footer that sticks to the sheet's
  bottom on phones, so a long ingredient list never scrolls it out of
  reach, M2) and in a planned meal's sheet (`MealEntryRow`). Both only exist
  when the recipe has non-blank instructions. From either, ticking the last
  step offers "Done — mark as cooked": from a planned, uncooked meal it
  opens that meal's Mark as cooked review; from the Recipes tab (kitchen
  loop) it opens "I cooked this", which records today's meal on confirm
  (see "Mark meal as cooked"), so cooking from the Recipes tab also ends in
  the inventory review.
- **Content**: the title and portion count, the ingredients, then the
  steps in large type. Steps are `instructions` split one per line
  (`splitSteps`, `src/lib/cook-mode-calc.ts`). Sub-recipe components aren't
  expanded; their own recipes have their own Cook view.
- **Scaling**: opened from the recipe list, amounts are the recipe's own
  (`Recipe.servings` portions). Opened from the planner it passes the meal
  entry's `portions`, and each amount is multiplied by `portions /
  servings` (`cookScale`, guarded against a zero value) and shown to two
  decimals in the locale's format (`formatCookQuantity`).
- **Ticking steps**: each step is a whole-card button with `aria-pressed`;
  a done step is dimmed, struck through and shows a check instead of its
  number. State is component-only: nothing is saved or stored in the
  browser (no `cookie-inventory.ts` entry), so reopening starts fresh.
- **Step timers (GAP-50)**: `parseStepDuration` (`cook-mode-calc.ts`)
  reads a duration from a step's text in English and Swedish ("simmer 15
  minutes", "koka i 10 min", "1,5 timmar", "1 hour 30 minutes", seconds
  too). A range ("10-12 min", "10 till 12 min") uses its upper bound so the
  timer never rings early; back-to-back phrases are added; with several
  separate durations in one step the first wins; nothing is returned over
  24 h or for a zero. A step with a duration shows a "Start 15 min timer"
  button under it (44 px target); a running timer shows a countdown chip
  (`role="timer"`, "14:32") and a "Stop timer" button. Several steps can run
  at once. When one ends, a sticky `role="alert"` banner ("Timer done for
  step 2") stays at the top of the view until dismissed, and the phone
  vibrates briefly where `navigator.vibrate` exists. The timer stores its
  end time, not a counter, so a throttled background tab catches up when it
  wakes. It lives in the dialog only: no push, no background work, nothing
  stored in the browser (no `cookie-inventory.ts` entry), and closing the
  view drops every timer. Works with no AI key.
- **Wake lock**: the dialog content calls `useScreenWakeLock(open)` (the
  AUTO-3 hook the shopping list uses), so the screen stays on while the view
  is open and the lock is released on close. Where the API is missing or
  denied it silently does nothing.
- **Closing**: a full-width "Close" button at the bottom of the scroller
  (thumb zone) and Escape; the round close icon is dropped in favour of it.
- **Bottom bar (UX-238)**: "Next step" and "Close" stick to the screen's
  bottom edge on phones, padded by the safe area. The bar covers the
  scroller's bottom padding, as `DialogFooter` does, so no step or
  ingredient shows below it (`e2e/ux-238.mobile.spec.ts`).
- **Progress, Next step and Done (UX-94)**: closing (the Close button,
  Escape, the back gesture or a swipe down) with a timer running or a step
  ticked asks "Stop cooking?" first ("Your timer will stop and your ticked
  steps will be cleared." / "Your ticked steps will be cleared."), with
  "Keep cooking" and "Stop cooking"; a fresh view, or one with only
  ingredients ticked, closes at once (`hasCookProgress`). The first
  unticked step is outlined and labelled "Current step"
  (`aria-current="step"`, `currentStepIndex`). The bottom bar's primary
  "Next step" (56 px) ticks it and scrolls the next into view (instant under
  reduced motion). Once every step is ticked, a view opened from a planned,
  not yet cooked meal swaps it for a primary "Done — mark as cooked" that
  closes cook mode without the prompt and opens that meal's mark-as-cooked
  review; opened from the recipe list the same button opens "I cooked
  this" (kitchen loop; before, only Close remained there). Ingredients are tickable rows (44 px, `aria-pressed`, check and
  strike-through) for gathering during prep. All still component state.
- **Tests**: `cook-mode-calc.test.ts` (splitting, scaling, formatting,
  duration parsing); `e2e/cook-mode.spec.ts` opens the view, ticks and
  un-ticks a step and closes back to the list, and starts and stops a step
  timer, on desktop and mobile. The seeded "Pancakes" recipe has two steps
  for the first; "Porridge" has a "10-12 minutes" step for the timer.
  UX-94 adds the close prompt (ticked step and running timer), Next step
  with ingredient ticking, and Done from a planned meal opening the
  mark-as-cooked review.

### Show in metric (GAP-115)

A recipe imported from a US site keeps its cups, ounces and "350°F", which a
metric kitchen has to work out at the stove. A "Show in metric" checkbox
("Visa i metriska mått", `metric-toggle.tsx`) on the recipe's sheet and in
Cook mode converts them for reading.

- **Shown only when there is something to convert**: an ingredient in a US
  unit, or a Fahrenheit temperature in the steps. In the sheet it sits above
  the ingredients, or by the instructions when only the steps have something
  (they load after the sheet opens, so nothing above them moves). In Cook
  mode it's under the title.
- **Amounts** (`toMetricAmount`, `src/lib/recipes/metric.ts`, through the
  table in `src/lib/units.ts`): cup, fl oz, pint, quart and gallon become dl,
  or l from 10 dl; oz and lb become g, or kg from 1000 g. Spoons, counted and
  unknown units stay, and volume never becomes weight. Scaled portions are
  converted after scaling, so they round once.
- **Rounding**: volume to 0.05 dl (a teaspoon) under a quarter dl, 0.25 dl up
  to 2 dl, 0.5 dl up to 10 dl, then 0.1 l. Weight to 1 g under 25 g, 5 g up
  to 250 g, 10 g up to 1 kg, then 0.05 kg. Never down to zero. Shown with the
  viewer's decimal mark (`formatCookQuantity`).
- **Temperatures** (`withCelsius`): "350°F", "350 degrees F", "350
  Fahrenheit" and a bare "350F" (three digits or more) become °C to the
  nearest 5, ranges included ("350-375°F" to "175-190°C"). A change of
  temperature ("lower by 25°F", "reduce the heat 25°F", "25°F lower") is
  converted as a difference, without the 32-degree offset. A number of 75 or
  less converts only when the words around it say it's a change or a
  temperature ("to 40°F", "reaches 40°F"). Otherwise it is left as written
  ("runs 25°F hot"). A range with °F on both numbers is read once, so both
  ends convert or neither does ("store between 35°F and 40°F"), unless the
  two are far apart and say different things ("raise it 25°F to 375°F", a
  change and its target). Also left as written are "reduce the heat 150°F"
  (by or to?), "by 50°F to 100°F" (a range or a target?), a temperature
  without a clear F or with its Celsius already beside it ("350°F (175°C)"),
  and every amount written into a step.
- **Display only**: the saved recipe, "Copy as text", the pantry, the
  shopping list and what cooking deducts keep the recipe's own units.
- **Not stored**: component state, off every time a sheet opens. Cook mode
  opened from the sheet starts in the units the sheet was showing; from the
  planner it starts off.
- **Tests**: `src/lib/recipes/metric.test.ts` (each unit, rounding, scaled
  portions, temperatures); `e2e/recipe-metric.spec.ts` (both switches on and
  off, steps only, no switch on a metric recipe; `en` and `sv`).

### Recipe text loads on open (PERF-42)

The meal-planning page sends every recipe to all four tabs, on every load
and every action that re-renders it. Those rows carry no long text.

- **Page rows**: `toRecipeRow` (`src/app/dashboard/meal-planning/recipe-rows.ts`)
  builds the `RecipeData` props field by field, without `instructions`,
  `notes` or an ingredient's `rawText`. `hasInstructions` and `hasNotes`
  (non-blank after a trim) stand in for them: every Cook button uses the
  first, and the sheet's loading placeholder uses both. The ingredients'
  short prep `note` stays.
- **Reading it**: `getRecipeDetailAction(recipeId)` returns one recipe of the
  caller's household as `RecipeDetail`, text included. It returns the whole
  recipe rather than only the text, because a save recreates the ingredient
  rows: imported lines matched by id onto rows the page loaded earlier could
  miss, and the next save would blank them.
- **Who reads it** (`src/components/meal-planning/use-recipe-detail.ts`):
  the recipe's sheet on every open (`useRecipeText`), for its steps, notes
  and "Copy as text", unless the row says the recipe has neither; and cook mode and the edit form before they open
  (`useOpenWithRecipe`), including "Review ingredient matches", a fresh
  duplicate and Home's "Start cooking" link. A button in a sheet
  is disabled with a spinner until then, and closing the sheet calls it off.
  A fresh duplicate and "Start cooking" have no sheet, so the recipe's row
  shows the spinner in place of its chevron (as it does while the duplicate
  is being made). Cook from a recipe's sheet uses the sheet's own read,
  waiting for it if it's still on its way; Edit and Review always read again.
- **The edit form never opens without the text**: a save replaces every
  field, so a pending or failed read opens nothing. `RecipeFormDialog`'s
  `recipe` is typed `RecipeDetail`, so a page row can't be passed to it.
  Nothing is cached between opens, so a form opened after a save starts from
  what was saved.
- **A failed read** shows the same toast as a dialog chunk that fails to load
  (`useLazyDialogErrorMessage`); the sheet also says so in place, with "Try
  again".
- **Tests**: `recipe-rows.test.ts` (no text in a page row),
  `recipe-actions.test.ts` (household scoping), `e2e/recipe-text.spec.ts`
  (the HTML and RSC responses, sheet, cook mode, planner row, rename keeps
  the text, second edit without a reload, deleted text, failed and pending
  reads, Cook sharing the sheet's read, and the row's pending state).

### Copy a recipe as text (GAP-43)

Sending a recipe to a friend used to mean retyping it. Each recipe's sheet
has a "Copy as text" button (under "Review ingredient matches"; the sheet stays open) that puts
the recipe on the clipboard as plain text and confirms with a toast.

- **Format**: `formatRecipeText` (`src/lib/recipe-text.ts`, pure): name,
  servings line, an "Ingredients" list (`- 3 dl Wheat flour`, prep note in
  brackets, an ingredient with no quantity is just its name), then
  "Instructions" as numbered steps (`splitSteps`). A recipe with no
  ingredients or no instructions leaves that section out. Labels come from
  the dictionary (`ingredientsLabel`, `instructionsLabel`, `servingsCount`),
  so the text is in the viewer's language; amounts use `formatCookQuantity`
  and the household's unit labels.
- **Pasting it back**: "Paste a recipe" (GAP-100) reads this format, so a
  change to it needs the round-trip test in `parse-text.test.ts` to pass.
- **Deliberately not built**: no public share link or token, no import into
  another household. Every read stays behind `requireHousehold()` (decided
  2026-10-05, see PRODUCT.md). No schema change, no new browser storage.
- **Clipboard**: the success toast waits for `clipboard.writeText`; on a
  rejection (unfocused page, denied permission) an error toast shows.
- **Tests**: `recipe-text.test.ts` (both locales, no quantity, no
  instructions, no ingredients); `e2e/copy-recipe-text.spec.ts` clicks the
  button on desktop and mobile, asserts the toast and the clipboard text.

### Recipe source link and notes (GAP-70)

A recipe remembers the page it came from and carries the household's own
tweaks, apart from the method (which Cook mode reads out as steps).

- **Schema**: two nullable columns on `Recipe`, `sourceUrl` and `notes`
  (migration `recipe_source_notes`). Plain text; no history, no per-member
  notes.
- **Validation** (`src/lib/recipe-source.ts`, shared by every writer):
  `normalizeSourceUrl` accepts only `http:` / `https:` addresses of at most
  2048 characters and returns the parsed form; anything else (`javascript:`,
  `data:`, junk) is refused. `createRecipeAction` / `updateRecipeAction`
  check it in Zod (`errors.sourceUrlInvalid`, a field error in both
  languages) and notes are capped at 2000 (`errors.recipeNotesTooLong`). An
  empty box saves `null`. Both are written through the household-scoped
  create/update like every other recipe field. The address is never fetched
  server-side, so the URL import's SSRF host rules don't apply to it.
- **Form**: a "Notes" textarea and a "Source link" URL input after the
  instructions in `RecipeFormDialog`.
- **Imports**: the URL import returns the pasted address as
  `recipe.sourceUrl` and the form fills the field. The file import maps
  Paprika `source_url` / JSON-LD `url` to `sourceUrl` (same check, dropped
  if invalid) and Paprika `notes` to `notes`; `importRecipesFromFileAction`
  saves both. Duplicating a recipe copies both.
- **Sheet**: the notes show under the method, then "Source: bbc.co.uk", a
  plain `<a target="_blank" rel="noopener noreferrer">` whose text is the
  host without `www.` (`sourceHost`) and whose accessible name says it
  opens in a new tab. The address is re-checked with `normalizeSourceUrl`
  before it reaches the `href`.
- **Links in the notes** (GAP-113): a web address in the notes is a link on
  the sheet and in Cook mode; see "Links in notes" under "Household notes
  board".
- **Copy as text** appends the notes and the source address after the steps.
  **Cook mode** shows the notes once, under the first step. Cook mode only
  opens for a recipe that has instructions (`canCook` in `recipe-manager.tsx`),
  so a recipe with notes but no steps never reaches it and the notes stay on
  the recipe sheet. That is intended.
- **Tests**: `recipe-source.test.ts`, `recipe-actions.test.ts` (household
  scoping, `javascript:` refused, URL import returns the source),
  `parse-file.test.ts` (Paprika and JSON-LD), `recipe-text.test.ts`,
  `e2e/recipe-source-notes.spec.ts` (create, reload, host-name link and note
  in `en` and `sv`, on desktop and mobile).

### Duplicate a recipe (GAP-48)

Making a variant (vegetarian lasagne, half batch) used to mean retyping
the ingredients and steps. A recipe's sheet has a "Duplicate" button
(under "Copy as text") that copies the recipe, closes the sheet, opens the
copy in the edit dialog and shows an "Undo" toast (8 seconds).

- **Action**: `duplicateRecipeAction(recipeId)`
  (`src/app/dashboard/meal-planning/recipe-actions.ts`) is a click action.
  It reads the source with `{ id, householdId }` from `requireHousehold()`,
  so another household's id is "Recipe not found" and nothing is written.
  The copy is named `duplicateRecipeName` ("{name} (copy)" / "(kopia)"),
  with the original name shortened to keep it within the 120-character
  limit. It carries instructions, servings, nutrition, tags, ingredient
  rows (pantry link, Don't-track flag, raw text, prep note) and sub-recipes.
  The favorite flag resets; cooked history, prepared batches and meal-plan
  entries stay with the original.
- **No shared rows**: ingredient and sub-recipe rows are created anew for
  the copy, so editing one recipe never changes the other.
- **Opening the copy**: the row of the new recipe opens its edit dialog when
  it arrives in the refreshed list (`RecipeManager` holds the new id).
- **Undo**: deletes the copy through `deleteRecipeAction`, so it is refused
  (with that action's error) if the copy has since become a sub-recipe.
- No schema change, no new browser storage.
- **Tests**: `recipe-actions.test.ts` (foreign id rejected, fields copied,
  favorite reset, new rows not shared, long names);
  `e2e/duplicate-recipe.spec.ts` duplicates a recipe, asserts the edit dialog
  and both recipes after a reload, and the Undo, on desktop and mobile.

### Recipe dietary tags (GAP-29)

From the competitive gap scan: Mealime and Plan to Eat let a household mark
a recipe vegetarian, gluten-free and so on and filter the recipe list by it.
`Recipe.tags String[] @default([])` (migration `recipe_tags`) holds keys
from a **closed** set defined once in `src/lib/recipe-tags.ts`
(`RECIPE_TAGS`): `vegan`, `vegetarian`, `glutenFree`, `dairyFree`,
`nutFree`, `lowCarb`, `quick`. The array order is the display order
everywhere.

- **Keys stored, labels from the dictionary**: the same split as AUTO-2's
  `inventory.autoCategories`. Labels live in `mealPlanning.recipeTags` in
  both `en.ts` and `sv.ts` (a test asserts every key has both), so
  switching language relabels every recipe and the filter compares exact
  keys, not free text. Not free-form on purpose: "veg", "veggie" and
  "vegetarian" typed on three recipes would split one filter three ways.
- **Validation**: `parseRecipeTags` (a plain membership check against `RECIPE_TAGS`) dedupes,
  sorts into canonical order and **drops** unknown values rather than
  rejecting the save, so a stale tab offering a since-removed tag can't make
  a recipe unsaveable. `createRecipeAction`/`updateRecipeAction` run the
  posted `tags` values (`FormData.getAll("tags")`) through it and never
  store anything else. An update replaces the whole set, like ingredients
  and components, so posting none clears them. `page.tsx` parses the stored
  column again on read, so a key later removed from the set just
  disappears instead of rendering raw. It's a plain `text[]`, not a Postgres
  enum or join table: the set is tiny, filtering happens client-side over
  the already-loaded list, and growing it needs only a key plus two labels,
  no migration.
  *Bundle size (PERF-7)*: `recipe-tags.ts` is imported by the client
  `recipe-manager.tsx` and `recipe-form-dialog.tsx`, so it must stay
  free of `zod` (which put a ~99 KB gz chunk into the meal-planning page).
  `isRecipeTag` is a `Set` lookup for that reason.
  *Bundle size (PERF-24)*: the same holds for every client component:
  `leftover-constants.ts` (leftover constants) and
  `missing-ingredients-range.ts` (the hand-written, zod-free date-range
  validator and `weekRange`) are the client-safe halves of `leftovers.ts`
  and `missing-ingredients.ts`, which re-export them for server callers.
  `src/components/client-bundle-guard.test.ts` walks the value imports of
  every `"use client"` file under `src/components/` (stopping at `"use
  server"` modules) and fails with the import chain on any path to `zod`.
- **Form**: `RecipeFormDialog` (create and edit) shows every tag as a
  toggle chip (`aria-pressed`, the starter-picker look) under
  instructions, posted as one hidden `tags` input per selected tag.
- **Import**: the JSON-LD tier maps schema.org `suitableForDiet`
  (`tagsFromSchemaOrgDiet`, bare `VeganDiet` or full
  `https://schema.org/VeganDiet` URLs, string or array) for the unambiguous
  diets only: `VeganDiet` → vegan, `VegetarianDiet` → vegetarian,
  `GlutenFreeDiet` → glutenFree. `LowLactoseDiet` isn't dairy-free, and the
  other `RestrictedDiet` values have no tag, so they're ignored. The
  Microdata and heading-heuristic tiers are already guesses and always
  return `tags: []`. Imported tags are only *added* to the chips for review
  (never un-ticking one the user chose) and, like everything else imported,
  are only saved on submit.
- **Filter**: a tag `Select` ("All tags" or one tag) sits beside the name
  search above the `RecipeManager` list, the same all-or-one pattern as the
  inventory page's category and location filters. Both must match. It's a
  single row, so there's no folded mobile "Filters" dialog. The filter
  isn't persisted, and neither is the search. `recipeMatchesTag` treats
  `vegan` as implying `vegetarian` and `dairyFree` at filter time (a vegan
  recipe shows under either without ticking three chips, and an import that
  only says `VeganDiet` isn't hidden under "Vegetarian"). The implication is
  never written into the column, so un-ticking vegan later leaves nothing
  stale behind.
- **Rows**: each recipe row's meta line starts with its tags, and the
  recipe's sheet shows them as small secondary `Badge`s under the title.
  Rows without tags look as before.
- **Not in scope**: multi-tag (AND/OR) filtering, custom household tags,
  and using tags in the Cook tab or "use it up" ranking.

### Recipe course (GAP-72)

AnyList, Plan to Eat and Paprika file recipes by course. `Recipe.mealTypes
MealType[] @default([])` (migration `recipe_meal_types`) uses the same enum
as `MealPlanEntry`, so nothing needs mapping, and an empty list (every
existing and every imported recipe) changes nothing.

- **Setting**: the recipe form has a "Course" group of toggle chips
  (`aria-pressed`, labels from `mealTypeBreakfast` etc.) beside the tags,
  posted as hidden `mealTypes` inputs. `createRecipeAction` and
  `updateRecipeAction` run them through `parseMealTypes`
  (`meal-types.ts`), which drops anything outside the enum and returns
  canonical order, so an edit replaces the whole set and posting none
  clears it. Duplicating a recipe copies the set.
- **Add to plan**: the dialog's meal type starts on the recipe's first
  course (`defaultMealType`, Breakfast before Lunch, Dinner, Snack), and on
  Dinner without one. The user can still change it.
- **Filter**: the Recipes tab has a meal filter ("All meals" / one course)
  next to the tag filter. On a phone the search takes its own row and the
  two filters share the next.
- Not done: no auto-generated plans, no import mapping.
- Tests: `recipe-actions.test.ts` ("recipe meal types"),
  `e2e/recipe-meal-types.spec.ts` (en and sv, desktop and mobile).

### Household required diet (GAP-71)

Mealime builds plans around a diet set once; Squirrel's recipe tags
(above) only filtered. `Household.requiredTags String[] @default([])`
(migration `household_required_tags`) holds keys from the same closed
`RECIPE_TAGS` set, always read through `parseRecipeTags`.

- **Setting**: Household > Settings has a "Household diet" card
  (`RequiredDietSetting`) with the recipe form's toggle chips
  (`aria-pressed`). Each toggle saves the whole set through
  `setRequiredTagsAction`, which is open to every member (not owner-gated),
  takes the household from `requireHousehold()`, and drops unknown keys via
  `parseRecipeTags`; a non-array is rejected. The chips flip at once
  (`useOptimistic`) and snap back if the save fails.
- **Warning**: `missingRequiredTags(recipeTags, required)` returns the
  required tags a recipe lacks, honouring the `vegan` implication through
  `recipeMatchesTag`. An untagged recipe lacks every requirement; an empty
  requirement yields none. `MissingDietBadges` renders one outline `Badge`
  per missing tag ("Not vegetarian" / "Inte vegetariskt", the lowercased tag
  label in `mealPlanning.notTagBadge`), in words, never colour alone. It
  shows on each linked-recipe entry in the week plan (under the name, so it
  wraps on a phone) and at the top of the recipe sheet's "Add to plan"
  dialog before saving.
- **Only a warning**: nothing is blocked or hidden. Custom (freeform)
  meals, week picks, the Cook tab's add-to-plan and "Plan leftovers" show no
  badge.
- **Not in scope**: per-member diets, ingredient-name allergen detection,
  auto-swap.

### Meal note (GAP-81)

AnyList and Grocy let a planned meal carry a reminder ("thaw the chicken
the night before", "Anna cooks", "double it for lunch boxes"). Squirrel's
entries had only the dish, so households put it in the name or on the
notes board. `MealPlanEntry.note String?` (migration
`meal_plan_entry_note`) holds one short line, on a recipe meal and a
custom one alike.

- **Editing**: the meal form (`MealEntryDialog`) has a "Note (optional)"
  field under the dish and its portions or ingredients, for a new meal and
  an edited one. It's hidden until a dish is picked and for a "From meal
  prep" slot, which `assignInTx` writes without one. A cooked meal has no
  edit form, so its note stays as it was.
- **Rules**: `addMealEntryAction` and `updateMealEntryAction` trim it and
  cap it at `MAX_MEAL_NOTE_LENGTH` (200, `meal-types.ts`; over that is
  "Note must be 200 characters or fewer" and nothing is written). Empty
  after trimming is stored as null. On an edit, a form that doesn't post
  the field leaves the note alone; the dialog always posts it, so emptying
  the field clears it. Both actions take the household from
  `requireHousehold()` and find the entry through its plan's household.
- **Where it shows**: one muted line under the meal's name on the day,
  cut short with an ellipsis (a note icon, and "Note" for screen readers);
  in full in the meal's sheet, so the whole text never depends on a hover
  `title`; and under the title in Cook mode opened from that meal.
- **Carried or dropped**: "Copy last week" (`copyWeekAction`) carries it,
  and moving a meal keeps it. So do "Back to picks" and placing the pick
  again, and a week saved as a template (GAP-52) and applied (GAP-99, see
  "Custom meal ingredients (GAP-58)"). Meals from "Fill empty days" start
  without one. The calendar feed puts it in the event's
  `DESCRIPTION` (see "Calendar feed").
- **Not done**: no reminders or push for a note, no note per day, no
  showing or editing a note in the picks tray or the template picker.
- Tests: `planner-actions.test.ts` ("meal note (GAP-81)": saved, trimmed,
  capped, household-scoped, carried by the copy), `calendar-feed.test.ts`
  and the feed route's test (the description), `e2e/meal-note.spec.ts`
  (en and sv, desktop and mobile: add, reload, see it on the day and in
  the sheet and form, clear), `e2e/meal-text-carried.spec.ts` (GAP-99: a
  custom meal's note and ingredients through the tray and a template).

### Dropped requests in Meal planning (UX-237)

A request that never arrives leaves the planner, the Recipes tab or the open
dialog on screen instead of reaching the dashboard error boundary, with what
was typed still there and every button usable again (M5, M8).

- **What it says.** Mostly `mealPlanning.prepConnectionError` ("Couldn't reach
  the server. Check your connection and try again."). A lost request and a
  lost answer look the same, so where a repeat would count twice the message
  is true either way and asks to check first: `recipesUnconfirmed` for Create
  recipe, Duplicate and the file import; `planUnconfirmed` for Add meal, Add
  to plan and "I cooked this" (which would also take the ingredients off
  twice); `newListUnconfirmed` for missing ingredients going to a new list.
  Adding them to a list that exists only raises its rows, so that can simply
  be repeated, and so can marking a planned meal as cooked (see "Mark meal as
  cooked", Idempotency).
- **Forms** (Add and Edit meal, Move, Add to plan, Mark as cooked, Add missing,
  Save week as template) use `useDialogFormAction` and `keepFormOnReset`:
  the dialog stays open with an error line scrolled into view, and opens clean
  the next time. Closed before the save fails, it toasts instead.
- **The recipe form** sends two requests per Save, the ingredient check and
  then the save. A dropped check leaves "Checking ingredients…" and saves
  nothing; a dropped save keeps the recipe and the match choices. The import
  from a web address shows its own error line and keeps the address.
- **What a dialog loads as it opens** (Mark as cooked, Add missing, "Review
  ingredient matches") shows the error with "Try again" (`PreviewError`). The
  file import offers "Try again" with the same file.
- **Taps** (the star, Cook soon, Duplicate) go through
  `settleOptimisticAction`.
- **Toast buttons** (Undo of a cook, an eaten portion, a duplicate, a copied
  week, "Fill empty days", an applied and a deleted template, and "Plan
  leftovers") use `undoToastAction`: the error toast carries the same button.

`e2e/ux-237.spec.ts` drops the request for each, in both languages, and only
the answer for Create recipe, Add meal and Mark as cooked.
`e2e/ux-237.mobile.spec.ts` checks that the recipe form's import error and its
review's "Try again" fit at 320 px and at 200% text, and that a recipe row's
star sits at least 8 px from the button that opens the recipe (M3)
and the Recipes tab doesn't scroll sideways at 200% (its header buttons wrap).

## Household tasks

`/dashboard/tasks` (`TasksClient`) — "Household Tasks v1", built from
[`docs/archive/JOY_GAP_BACKLOG.md`](./docs/archive/JOY_GAP_BACKLOG.md) item 6, the one Joy Gap ticket
that closes an actual product gap (a shared task list) rather than a tone
change. One flat, shared `HouseholdTask` list per household. By default it
is **not** a chore-chart/points/rewards system like Tody or OurHome: no
fixed due dates or calendar schedule, and no per-person scoring, counts,
streaks or leaderboard. Tasks can repeat on a simple interval and a
repeating task can rotate between people (both below), but that's only ever
"whose turn is it", never a tally. Squirrel's audience is adult household
co-managers, not kids earning rewards. The one exception is the **Acorn
stash** (below, TASKS-GAME): a light per-person game a household can switch
on, off by default. The owner decided on it on 2026-11-27, reversing the
earlier "no scoring, in v1 or planned" rule; with it off, everything in
this section still holds.

- **Model**: `HouseholdTask` (`householdId`, `title`, nullable
  `assignedToMemberId`, nullable `completedAt`, nullable
  `completedByMemberId`, nullable `recurrenceIntervalDays`, nullable `recurrenceAnchorAt`,
  nullable `skippedUntil` (GAP-60),
  `rotationMemberIds String[]`, nullable `rotationPreviousAssigneeId`,
  nullable `consumesItemId`/`consumesQuantity` (GAP-87),
  nullable `dueDate`). `completedAt` is a nullable-timestamp-as-status
  (not a boolean/enum), mirroring `MealPlanEntry.consumedAt`.
  `assignedToMemberId`/`completedByMemberId` are two independent, both-
  nullable fields — a task can be completed by someone other than whoever
  it was assigned to, and an unassigned task can still be completed. Both
  use `onDelete: SetNull` (never `Cascade`), the same tradeoff
  `Transaction.recurringTemplateId` makes for its template: a member leaving the household
  unassigns/un-attributes their tasks rather than deleting task history.
- **Notes (GAP-73)**: nullable `HouseholdTask.notes`, plain text, trimmed, CRLF folded to LF and cut at 500 characters (`updateTaskAction` clears it on empty and leaves it alone when the caller sends none). Add/Edit dialog has a 16 px "Notes" textarea (`autoComplete="off"`, counter from 450); the row shows one truncated line under the title, never as links; the full text is in the sheet the title opens. No checklists, attachments or comments. Included in the data export. `task-notes.spec.ts` covers add, reload and the sheet in `en` and `sv`. It taps a row's title only once React owns the button (`expectHydrated`), after the Add sheet's `history.back()` has landed and, after the reload, the router has patched history (`expectRouterPatched`); tapped before hydration, the edit sheet once failed to show on the phone project (MAINT-94).
- **Create and edit share one dialog (UX-24)**: both modes of
  `TaskFormDialog` have a title field (so a task can be renamed;
  `updateTaskAction` takes an optional trimmed `title`, 1-120 characters), a
  Cancel button and one primary submit.
- **Add task button (UX-4)**: the header button always shows its "Add task"
  label. It used to collapse to a lone "+" below `sm`, leaving the page's one
  primary action with no visible words on phones. `flows.spec.ts` asserts the
  visible text on the mobile project.
- **Recurrence**: `recurrenceIntervalDays` (1–366, the dialog offers every
  1, 2, 3, 7, 14, 30, 90, 182 or 365 days; null = one-off) is the whole model — no rrule;
  a whole-weeks repeat's weekday is just where its anchor falls (see "Weekly
  days" below). Nothing is written when a task reopens:
  `isTaskOpen` (`src/app/dashboard/tasks/recurrence.ts`) derives
  open/completed from `completedAt` and the interval at read time, and
  page.tsx, the dashboard's "my tasks" card and the toggle action all call
  it with the same `now` and time zone. Completing again overwrites
  `completedAt`, so there's no completion-history table (the earlier
  `completedAt` still counts for the week it happened in, e.g. in the
  weekly recap). While a recurring task is shown completed the row reads
  "Next due <date>" (`getNextDueDate`), with the year added when that date
  falls in another year than today.
- **Long repeats (GAP-84)**: the fortnightly bins, the monthly filter and the
  yearly smoke alarm battery repeat too. Because the model counts days, not
  calendar months, the long presets say both
  (`src/app/dashboard/tasks/recurrence-label.ts`), in the Repeat select and
  on the row's badge: "Every 2 weeks", "Every 30 days", "Every 3 months (90
  days)", "Every 6 months (182 days)" and "Every year (365 days)" ("Repeats
  every year (365 days)" on the badge). Any other interval reads as days.
  The cap is 366 so a leap year fits. Every reader of the interval
  (`recurrence.ts`, `task-due.ts`, `older-completed.ts`, the tasks-due-today
  push, taking turns) is interval-agnostic; a 7-day-or-longer repeat keeps
  its anchor day (UX-137), so a yearly chore comes round on the day it was
  made. `task-yearly-repeat.spec.ts` covers making one, ticking it and the
  next year's "Next due".
- **Rescheduling runs on the local day (UX-137)**: the next due moment is
  always a local midnight, never "the tick plus 24 h". An interval under 7
  days counts from the start of the local day it was ticked on, so a daily
  chore ticked at 23:40 reopens at 00:00 and its row never reads "Next due"
  with today's date. An interval of a week or more keeps a fixed anchor
  day: occurrences fall on the anchor's local day and every N days after
  it, and a tick (late, or early because the chore was already open) closes
  only the occurrence it falls in, so a Saturday chore done on Thursday is
  still a Saturday chore. The anchor is the local day in
  `HouseholdTask.recurrenceAnchorAt` (UX-144): set when a task is created
  with an interval and re-set to the day of the edit whenever its interval
  changes (cleared when the repeat is removed; saving the same interval
  leaves it). Null (rows from before the column) reads `createdAt`.
- **Weekly days**: a repeat of whole weeks (every 7 days, every 2 weeks)
  gets a "Day" picker (Monday to Sunday) under Repeat in the Add/Edit
  dialog, so "every Thursday" is picked instead of being a matter of
  editing the task on a Thursday. It starts on the task's own day, or on
  today's for a new repeat or one switched to whole weeks ("today" in the
  household's zone, passed from the server, so a browser on another day
  near midnight can't shift it). There is no weekday column:
  `anchorForWeekday` (`recurrence.ts`) sets `recurrenceAnchorAt` on create,
  when the interval changes, or when only the day changes (saving the same
  interval and day leaves the anchor alone). A task never done gets the
  start of the next local day on that weekday (today when today is that
  day); a task that has been done gets the latest one on or before the
  day of its last tick, so that tick still counts whatever day the edit is
  made: moved from Mondays to Saturdays after Monday's tick, it is next due
  the Saturday after (on a Saturday edit, that same day), and a Monday task done Monday and switched to
  every 2 weeks is due two weeks from that tick. Re-anchoring also drops a
  skip that has run out, which would otherwise stand in as a never-done
  task's due day. The weekday a task shows is its anchor's local weekday
  (`localWeekday`), on the badge as "Repeats every 7 days on Saturdays"
  ("… på lördagar"). Other intervals ignore a weekday the server is sent.
  An anchor in the future means the repeat hasn't started: a task never
  done (or skipped) stays closed until that day (`isUpcoming`), shown in
  its own "Upcoming" group between the open tasks and "Completed", with an
  unticked box and "Starts 28 Nov", no Skip, and off Home and the
  tasks-due-today push. The dialog says so under the picker ("It shows in
  the list from that day."), for a task never done only. A tick on an upcoming task completes it early:
  a tick in the interval before the anchor counts as the first occurrence,
  so it next opens one interval after the anchor. A tick from longer ago
  than that belongs to no occurrence, so the task is due on the anchor day
  itself (`getNextDueDate`); a task last done long ago and moved to a new
  day is overdue from the first such day after that tick. `task-weekday.spec.ts`
  covers picking a day, the Upcoming group, the edit dialog and the early
  tick.
  `task-anchor-day.spec.ts` covers the edit (it waits for the tick's
  POST to answer before it reloads, since the tick is optimistic, MAINT-52,
  and expects the anchor on the weekday the dialog showed, which it keeps
  when local midnight passes before Save, MAINT-149). "Local" is the
  visitor's browser zone: `TimeZoneCookie` (dashboard layout) keeps the
  `time_zone` cookie equal to it and refreshes once when it changes (on
  Home, Tasks and, since GAP-35, Calendar, the pages that read it);
  `getTimeZone()` (`src/lib/get-time-zone.ts`) reads it, falling back to
  UTC before the first visit has set it. `recurring-task-day.spec.ts`
  covers it (the day rolling over is back-dated in Postgres, since the
  server clock can't be moved). It and `task-due-dates.spec.ts` take their
  zone from `zoneAwayFromMidnight()` (`e2e/time-zone.ts`), so the real
  midnight never falls during a run (MAINT-150).
- **Due dates and overdue (UX-133)**: a one-off task can carry an optional
  due date, `HouseholdTask.dueDate` (`@db.Date`: a calendar day with no time
  or zone), set in the Add/Edit dialog's "Due date" field (with "Clear due
  date"). A repeating task stores none (`createTaskAction`/`updateTaskAction`
  write null once an interval is set, and the dialog hides the field):
  its due day is derived from the UX-137 schedule, the local day it
  (re)opens, which is `getNextDueDate` after the last tick, or the anchor day
  (`recurrenceAnchorAt`, else `createdAt`) while it has never been ticked.
  So a 3-day chore last done 8 days ago is due 5 days ago.
  `src/app/dashboard/tasks/task-due.ts` holds it all (`getTaskDueDay`,
  `getTaskUrgency`, `daysOverdue`, `sortByUrgency`), in local day numbers so
  the time of day never matters; `task-due.test.ts` covers the sort and the
  derived date. Open tasks sort overdue (the longest overdue first), then
  due today, then due later (soonest first), then undated, each tier keeping
  its oldest-first order (tasks made in the same millisecond by id, so a
  refresh never swaps them, MAINT-114), on the tasks page and in Home's Today
  card (overdue rows are never cut off by its "N more" limit). An overdue
  open row shows `TaskOverdueBadge`, a `warning`-tinted "Overdue · 5 days"
  with an icon, on both; a one-off with a future date also reads "Due 2 Nov"
  or "Due today". Completed rows show neither. `task-due-dates.spec.ts`
  covers the date round trip, the badges and the order.
- **Taking turns (GAP-38)**: an opt-in round-robin on a *repeating* task,
  like Grocy's chores or OurHome. `rotationMemberIds` is the ordered list of
  people taking turns; empty = no rotation. Valid only with a recurrence and
  at least two people, no duplicates, at most 20, and every id must belong
  to the session household (checked server-side in `createTaskAction`/
  `updateTaskAction`; a forged id is "Member not found"). While rotating,
  the assignee is "whose turn it is now" and must be one of those people
  (defaults to the first). A `String[]` rather than a join table, same
  call as `Household.categoryOrderManual`: always read and written whole,
  in order, never queried by member. No FK, so a member who leaves stays
  in the array until the task is next saved (the edit dialog only offers
  current members).
  - **Who's next** is `nextAssigneeInRotation` (`src/lib/task-rotation.ts`,
    pure and unit-tested): walk forward from the current assignee's slot,
    wrapping around, to the next person still in the household. A departed
    member's slot still counts as a position but they're skipped; an
    assignee not in the list (or unassigned) starts from the first active
    person; one active person keeps it; nobody active leaves the assignee
    as it is (or null if they've left too).
  - **Advancing** happens in `toggleTaskCompletedAction` when the task is
    completed, not when it reopens (reopening never writes, see above), so
    the next person sees it in their dashboard's "my tasks" straight away.
    It advances from the *assignee*, not the completer: helping out on
    someone else's turn doesn't reorder the rotation. The write (and the
    undo below) is an `updateMany` guarded on the `completedAt` it read, so
    a double-tap or two members ticking at once advances only once; the
    losing request is a no-op success.
  - **Undo**: completion also stores who had the turn in
    `rotationPreviousAssigneeId`. Un-completing a rotating task restores
    that person instead of advancing again (if they've left, it goes back
    to unassigned, like `onDelete: SetNull` would). An explicit edit resets
    `rotationPreviousAssigneeId` to whoever the edit assigned, so undo never
    reverts a human's choice.
  - Deliberately no counts, streaks, "done most" or member-vs-member
    comparison on the rows — the row only says "Next: <name>". Counts and
    streaks exist only inside the opt-in Acorn stash card.
- **Actions** (`src/app/dashboard/tasks/actions.ts`): `createTaskAction`
  (form action), `updateTaskAction` (assignee, recurrence and rotation;
  title isn't editable), `toggleTaskCompletedAction` (flips `completedAt`
  between `null` and `new Date()` — or, for a recurring task past its
  interval, completes it again — always attributing completion to the
  *caller's own* household-member id, never a client-supplied one; on
  un-complete (UX-102), `completedAt` and `completedByMemberId` are put back
  exactly from `previousCompletedAt` / `previousCompletedByMemberId`, which
  the tick filled with the completion it overwrote — so a tick-untick on a
  never-done task shows no "Last done by", and a recurring task keeps its
  real earlier completion; a previous completer who has left the household
  restores as no one),
  `deleteTaskAction`.
- **UI**: one shared `TaskFormDialog` for create and edit (title on
  create, assignee, repeat; once a task repeats and the household has two
  or more members, a "Take turns" list with add, remove and up/down; the
  first person added starts from the assignee as #1, and a one-person
  list shows "Add at least one more person" as an error and disables
  Add; a save that never arrives keeps the sheet and what was typed, see
  "Dropped requests" (UX-220) under the household switcher) and a
  flat list split into open/completed sections, matching
  `ShoppingListClient`'s shape. An unassigned task shows a neutral
  "Unassigned" badge; a completed task credits its completer by name, never
  a count. A repeating task shows a "Repeats every N days" badge, and a
  rotating one "Next: <name>" — for an open task the person after the
  current assignee, for a completed one the person it has already passed
  to.
- **Acorn stash (TASKS-GAME, opt-in)**: a household setting,
  `Household.acornStashEnabled` (default `false`), that any member can
  switch in household settings (`setAcornStashEnabledAction`, the same rule
  as the low-stock auto-add switch). While it's on, every tick writes a
  `TaskCompletion` row (household, task, member, `completedAt`, `acorns`) in
  the tick's transaction. While it's off, nothing is recorded, so switching
  it on starts everyone from zero. The rows stay when a task or member is
  deleted (both ids set to null) and go with the household.
  - **Earning**: one acorn per tick; a recurring task earns each time it's
    done. An untick within the undo window (`TASK_UNDO_WINDOW_MS` in
    `src/lib/tasks/undo-window.ts`: the 5 s Done toast plus 10 s grace)
    deletes that tick's row. The toast is dismissed before the window
    ends, so Undo is never offered after the server would ignore it. A later
    untick reopens the task but keeps the acorn. A re-tick after such an
    untick is recorded with 0 acorns, so tick, untick, tick can't farm
    acorns.
  - **Card**: a collapsed `<details>` "Acorn stash" card below the open
    tasks (M6). Its 44 px summary shows your own weekly pile. Opened, it
    lists each current member, in join order and never sorted by count,
    with this week's acorns (Monday start, the visitor's time zone), their
    streak (consecutive days with an acorn, ending today or yesterday,
    capped at 365) and all-time total. A "Busiest this week" badge marks
    the week's leaders, but only in households with more than one member. An acorn drops on
    the summary when a tick earns one, and not under reduced motion.
  - **Reads**: all-time totals come from a household-scoped `groupBy`, and
    rows only from the last 367 days (`loadAcornStash`,
    `src/lib/tasks/acorn-stash.ts`).
  - **Guardrails**: no notifications, push or email, nothing on money
    screens, and no loss framing; a streak that has ended simply isn't
    shown. The profile data export includes the member's own completions,
    and clearing sample data removes the completions of sample tasks.
  - Design notes: `docs/superpowers/specs/2026-11-27-acorn-stash-design.md`.
    Tests: `src/lib/tasks/acorn-stash.test.ts`, the tasks and household
    action tests, and `e2e/acorn-stash.spec.ts`.
- **Weekly recap**: `src/app/dashboard/tasks/weekly-recap-calc.ts`
  (`computeWeeklyTaskRecap`) groups the current Monday-start week's
  completed tasks by completer, in first-appearance order — **never** sorted
  or labeled by per-person count, which would read as a leaderboard. A quiet
  week renders nothing (`TasksWeeklyRecap`, dismissible, mirrors
  `MealVarietyRecap`'s shape exactly), same non-goal as the meal-planning
  variety recap.
- **Title opens, tick completes (UX-101)**: tapping a task's title opens
  its edit dialog (the title is a button that clicks the row's hidden
  `data-swipe-edit` button, the same hand-off the swipe tray and the ⋯ menu
  use). Only the checkbox or a right swipe completes or reopens a task, so a
  stray tap while scrolling can't complete one silently
  (`e2e/task-title-opens.spec.ts`). The spec adds a task first and taps
  the new row's title only once the Add sheet is gone and its
  `history.back()` has landed (`waitForDialogHistory`) and React owns the
  title button (`expectHydrated`); tapped in the window while the sheet was
  still closing, the edit sheet once failed to show on the phone project
  (MAINT-93).
- **Labelled title with a length counter (UX-107)**: the task dialog's title
  field has a visible "Task title" label (not just a placeholder). From 100
  characters a status line under it reads "{n} of 120 characters" and turns
  destructive at the 120 cap (`maxLength` and the server schema), so input
  never stops without a word (`e2e/task-title-counter.spec.ts`).
- **Ticking a task (UX-104)**: a tick toasts "Done: {title}" with Undo (the
  same toggle back, 5 s), since the row leaves for "Completed" below the
  fold. The weekly recap is frozen at the list as the page opened, so the
  first tick of the week doesn't shift rows. Ticking the last open task
  shows a mascot "You're all caught up!" card in place of the open section
  (squirrel rises in once; static under reduced motion; no count or
  streak). It clears when a task is open again (Undo, a new task).
- **Skip this time (GAP-60)**: an open repeating task can be skipped
  ("we're away, nobody watered the plants") so the schedule moves on without
  a completion being logged. `HouseholdTask.skippedUntil` (nullable) is set
  by `skipTaskAction` to now + `recurrenceIntervalDays` and nothing else is
  written: `completedAt` and `completedByMemberId` stay, because they feed the
  weekly recap and "Last done by". `recurrence.ts` reads it: `isTaskOpen` is
  false while `now < skippedUntil` (with or without a `completedAt`),
  `getNextDueDate` is the later of the schedule's date and `skippedUntil`
  (and `skippedUntil` itself for a never-done task; `getTaskDueDay` follows),
  and `isClosedBySkipOnly` tells the two kinds of "closed" apart. Offered
  only on a repeating task that is open (a one-off is rejected with "Only
  repeating tasks can be skipped"; a task already closed is a quiet no-op,
  and the write is a compare-and-set on `skippedUntil` so two members
  skipping at once skip once). The control is a "Skip {title} this time"
  icon button from `sm` up and a "Skip this time" button in the edit sheet
  on a phone (the row stays one line, M6; the sheet button is 44 px and,
  with Delete, ends the scrolling form: UX-106, below). The
  row moves to "Completed" at tap time with a "Skipped" line, "Next due
  {date}" and the unchanged "Last done by", and a "Skipped "{title}" this
  time" toast with Undo (`unskipTaskAction`, which restores the value the
  column held, always null or a moment already past, and refuses a future
  one). Ticking the skipped task reopens it: `toggleTaskCompletedAction`
  clears `skippedUntil` and, when only the skip closed the task, leaves
  `completedAt` and its completer alone instead of restoring the previous
  completion. That includes a never-done task moved to a later day while
  skipped: it goes back to upcoming (MAINT-143).
  A tick of a task whose skip has run out clears it too, and so does
  dropping the repeat in the edit dialog. UX-137's anchoring rule is
  untouched: if it changes, the skip follows it. Covered by
  `recurrence.test.ts`, `actions.test.ts` and `e2e/task-skip.spec.ts`.
- **A task can use up a pantry item (GAP-87)**: Grocy's "a chore consumes a
  product". "Run the dishwasher" uses 1 dishwasher tablet, so household
  consumables run low, and reach "Next shop" through the usual low-stock
  auto-add, without anyone typing it. Opt-in per task, repeating or
  one-off: the Add/Edit sheet has an optional **Uses up** picker
  (`ItemCombobox` over the household's pantry items, shown once there is
  one) and, once an item is picked, an amount (starts at 1, `inputMode`
  decimal, 6rem beside the item's unit) and a "Use nothing" button that
  unlinks it. Nothing is inferred. Stored as nullable
  `HouseholdTask.consumesItemId` (FK to `InventoryItem`, `onDelete:
  SetNull`, so deleting the item just drops the link) and
  `consumesQuantity` (in the item's own unit, above 0, two decimals). The
  item is re-checked to belong to the `requireHousehold()` household on
  save ("Item not found" otherwise) and again on every tick. A tick
  (`toggleTaskCompletedAction`) decrements in the same transaction as its
  compare-and-set completion write, and only when that write matched, so a
  double tap or two members ticking at once use it up once
  (`consumeTaskItem`, `src/app/dashboard/tasks/task-item-use.ts`). Never
  below 0, and the stock write is itself a compare-and-set on the amount it
  read (re-read and retried up to three times), so a tap in between is
  never overwritten; it writes a `used` stock event (GAP-66 history), raises "Out of
  stock" and auto-adds like a −1 tap, and sets the event's nullable
  `InventoryItemEvent.taskId` (FK to `HouseholdTask`, `onDelete: SetNull`).
  The "Done: {title}" toast gains "Used 1 pcs Dishwasher tablets" once the
  server answers (the amount really used, less when stock ran out); its
  Undo is the un-tick. Un-ticking (`restoreTaskItem`) finds the task's
  latest `used` event by `taskId` and adds back its `delta`, writing an
  `adjusted` event and dismissing an open "Out of stock" when the item comes
  back from 0. Matching on `taskId`, not a timestamp or "the latest used
  event", means a cook or a manual −1 after the tick is never reversed by
  mistake. Only the current completion's event stays linked: a tick first
  unlinks older ones and an un-tick unlinks what it reversed, so a later
  un-tick (say, after a tick at 0 stock wrote nothing) can't reach back to
  an earlier completion. "Skip this time" uses nothing. "Change unit…"
  rescales `consumesQuantity` with the stock, and a merge moves the link to
  the kept item, converted into its unit (dropped when it can't convert).
  The overview's Today block ticks the same way and shows the same toast
  line. Covered by `actions.test.ts`, `task-item-use.test.ts`,
  `inventory/items/actions.test.ts` and `e2e/task-uses-up.spec.ts` (links a
  3 pcs item, ticks, reads 2 pcs on the item page, un-ticks, reads 3).
- **All caught up, and old one-offs that leave (UX-105)**: with no open
  task (and at least one completed) the mascot "You're all caught up!" card
  shows above Completed on every visit, not only right after a tick, so the
  page never opens straight on the Completed list. One-offs ticked more than
  7 days before the server's `now` (`isOlderCompletedOneOff`,
  `src/app/dashboard/tasks/older-completed.ts`) collapse behind a "Show N
  older" button under the Completed rows (toggles to "Hide older"); nothing
  is deleted. Repeating tasks never collapse. The open/closed state is
  per-visit, not stored (`e2e/task-caught-up.spec.ts`).
- **Compact rows, and a Mine filter (UX-106)**: a task row is one line on a
  phone, checkbox, title and assignee badge, at most 56 px (about eight tasks
  a screen, up from four). Repeat, next due, whose turn and who did it wrap
  in a small line under the title instead of pushing the actions onto a
  second and third line, and a long assignee name is cut short (full name as
  the tooltip). Below `sm` the row carries neither Edit and Delete icons nor
  a ⋯: Edit and Delete are in the swipe tray, and the edit sheet (a tap on
  the title) has a quiet **Delete** button that closes the sheet and hands
  over to the row's own trash button, so the same Undo toast shows
  (M7: the sheet is the visible path). From `sm` up the icons stay.
  On a phone the sheet's sticky footer holds only Cancel and Save, side by
  side, so a small screen keeps room for the form. "Skip this time" and then
  Delete sit at the end of the scrolling form, apart from each other, with
  Delete on the left, clear of Save. A "Skip this time" label too long for
  one line at large text wraps inside its button. From `sm` all four are in
  the footer, which wraps when they don't fit (UX-242,
  `e2e/ux-242.mobile.spec.ts`).
  A long title is cut after two whole lines on a phone or any touch screen
  and after one with a mouse; the edit sheet has all of it. The clamp sits on
  a `span` inside the title button, never on the button, whose 44 px touch
  height is taller than one clamped line and used to show the top of the next
  one behind the "Overdue" badge (UX-227). The title keeps at least 6rem: with less than that beside it, the
  assignee badge and the icons drop under it, which on a phone only happens
  at large text (`e2e/ux-227.spec.ts`, also on `tablet` and `landscape`, and
  `e2e/ux-227.mobile.spec.ts` at 200% text).
  Above the list, in a household of two or more, an **Everyone / Mine**
  switch (a segmented `Tabs` track, UX-153, so it never reads as a second solid button beside "Add task") shows only the tasks assigned to you
  (`filterTasks`, `src/app/dashboard/tasks/task-filter.ts`: open or
  completed; unassigned tasks only show under Everyone). The weekly recap
  stays household-wide. The choice is remembered per device in localStorage
  under `tasks.filter` (`TASKS_FILTER_STORAGE_KEY`, listed on the privacy
  page; `useLocalPreference`). Nothing stored means Everyone, so a first
  visit never hides a task (`e2e/task-compact-rows.spec.ts`).
- **Nav**: lives behind the mobile "More" menu alongside Meal Planning/
  Personal Budget/Household/Profile (`src/components/dashboard/nav-items.ts`)
  rather than the primary mobile bar — revisit only if usage shows it
  deserves that placement.
- **Deferred**: a dedicated "tasks cleared" bell notification (item 6d) was
  considered and explicitly deferred — the weekly recap already gives
  completions a positive surface, and a notification on top risks the same
  "positive notifications become noise" failure the bell's other good-news
  kinds guard against, for a domain with no usage data yet. Revisit once
  6a-6c have real usage to judge against.

## Household notes board

GAP-16. A "Notes" card on the Household page (`/dashboard/household`) for
things everyone should know that don't fit a shopping-list item or a task —
"the plumber's coming Thursday", "we're out of the good coffee, don't buy
the other one". Cozi's family journal/notes is its most-cited differentiator
from a pure list/calendar app; this is the minimal version of it.

- **Model**: `HouseholdNote` (`householdId` with `onDelete: Cascade`,
  nullable `authorMemberId`, `body`, `createdAt`, nullable `pinnedAt`),
  indexed on `householdId`.
  `authorMemberId` uses `onDelete: SetNull`, the same tradeoff
  `HouseholdTask.completedByMemberId` makes: a member leaving keeps the
  notes they wrote (still useful to everyone else) and the UI shows
  "Former member" as the author instead of the note disappearing.
- **Actions** (`src/app/dashboard/household/notes-actions.ts`):
  `createNoteAction` is a form action (`useActionState`); the body is
  trimmed and must be 1–`NOTE_BODY_MAX_LENGTH` (1000, in
  `src/lib/household-notes.ts`, shared with the textarea's `maxLength`)
  characters. The author is always the caller's own household-member id,
  resolved from the session, never a client-supplied one.
  Line breaks are stored as `\n` (`normalizeNoteBody`): a form sends them as
  `\r\n`, which would count double against the limit.
  `deleteNoteAction` is a click action behind the shared `ConfirmDialog`.
  Every query is scoped by the session household from
  `requireHousehold()`; delete is a `deleteMany` on `{ id, householdId }`,
  so another household's note id is a silent no-op.
- **Editing** (GAP-108): a note's Edit button ("Edit note by {name}") opens
  its text in a sheet (`note-edit-dialog.tsx`). `updateNoteAction(noteId, …)`
  validates like the add form and is an `updateMany` on
  `{ id, householdId }` that writes only `body`: the author, date and pin
  stay whoever edits, since the name says who posted the note, not who last
  changed it. When no row matched (the note was deleted meanwhile, or the id
  is another household's) it returns `householdNoteNotFound`, unlike delete
  and pin, because the caller holds text that wasn't saved. The sheet is
  mounted by the board, not the row, so on any error or dropped request it
  stays open with the typed text even when the refresh drops the deleted
  note from the list; it can't be closed while a save is on its way.
  `e2e/note-edit.spec.ts`.
- **Permissions**: any member may edit or delete any note, not just its
  author or the owner — same as `deleteShoppingListAction`. The board is shared
  scratch space, a note is usually cleared by whoever dealt with it, and
  gating it would strand notes from members who've left.
- **UI** (`src/components/household/household-notes.tsx`): an add form
  above a flat, newest-first list. Each note shows its body (line breaks
  kept), the author's display name (or "Former member") and the date, with
  the year only when it isn't the current one. Add, edit, pin and delete;
  no rich text, though a web address is a link (below). The row's buttons sit
  beside the byline, under the text, so the text keeps a phone's full width.
- **Links in notes** (GAP-113): an `http://` or `https://` address in a note
  opens in a new tab. `LinkedText` (`src/components/shared/linked-text.tsx`)
  does it for the board, a recipe's notes on its sheet and the same notes in
  Cook mode. `splitLinks` (`src/lib/linked-text.ts`) cuts the text into plain
  parts and addresses, and each address must pass `normalizeSourceUrl` (see
  "Recipe source link and notes") before it reaches an `href`; anything else,
  `javascript:` and a bare "example.com" included, stays text. Punctuation
  after an address stays out of the link, and so does a closing bracket the
  address didn't open. The link shows the address as typed, and its
  accessible name adds "(opens in a new tab)". It's built from React nodes,
  never an HTML string, and the page is never fetched or previewed.
  Shopping-line notes stay plain, because tapping one ticks the row, and so
  do task notes, which are cut to one line. `linked-text.test.ts`,
  `e2e/note-links.spec.ts`.
- **Dropped requests** (UX-205, M8): a request that never arrives (offline,
  a flaky mobile connection) is caught on Add note, Pin and Delete and
  shown as the `notes.saveFailed` toast instead of reaching the dashboard
  error boundary. The board stays on screen, the typed note stays in the
  field and the field isn't marked invalid; Delete's confirm dialog stays
  open for a retry. More generally, the shared `ConfirmDialog` catches a
  throwing `onConfirm` itself: it toasts the text the dashboard layout
  gives it through `ConfirmDialogFailedMessage` (`errors.requestFailed`,
  "That didn't go through…") and stays open, so all of its call sites are
  covered. A call site that already turns a throw into an `{ error }` (as
  the notes board and `settleDelete` do) gets only its own toast. A
  redirect or not-found signal is re-thrown (`unstable_rethrow`) so the
  router still handles an expired session. `e2e/ux-205.spec.ts`.
- **Pinning** (GAP-61): `HouseholdNote.pinnedAt DateTime?` (migration
  `20261030090000_household_note_pinned_at`), null = not pinned. A lasting
  fact (the wifi code, "allergic to nuts") shouldn't sink under daily
  chatter, so pinned notes sort first, newest-pinned first, then the rest
  newest first (`pinnedAt desc nulls last, createdAt desc`). Each note has
  a Pin/Unpin icon button (`aria-pressed`, labelled "Pin note by {name}" /
  "Unpin note by {name}") and a pinned note shows a "Pinned" label.
  `setNotePinnedAction(noteId, pinned)` is a click action; any member may
  pin or unpin, the same permission as delete, and it is an `updateMany`
  on `{ id, householdId }` so another household's id is a silent no-op.
  At most `NOTE_PIN_MAX` (5, `src/lib/household-notes.ts`) notes can be
  pinned so the pins don't become the feed; a sixth is refused with the
  `notePinLimit` error and unpinning is always allowed. The cap check is a
  count then a write without a lock, so two simultaneous pins can overshoot
  by one, which is harmless for a soft cap.
- **Not a notification trigger**: adding a note creates no bell
  notification or push. A bell badge must mean something's wrong (see
  "Notification center"); the notes board is just a page you check.

## Calendar feed

GAP-3. A read-only iCalendar (`.ics`) feed of the household's meal plan,
monthly bill due dates and calendar events (GAP-35), so the plan shows up in the calendar app people
already have open (Cozi's core differentiator). Calendar apps subscribe by
URL and re-fetch on their own; nothing is ever written back.

- **Opt-in, off by default.** `Household.calendarFeedToken String? @unique`
  (migration `20260925203000_household_calendar_feed_token`); null means the
  feed is off. Calendar apps can't send cookies, so the token in the URL is
  the only credential and anyone holding the link can read the feed. That's
  why it isn't on until someone chooses it.
- **Token**: 32 bytes from `crypto.randomBytes`, base64url (43 characters),
  generated by `generateCalendarFeedToken` (`src/lib/calendar-feed.ts`).
  Bigger than the `randomUUID()` other links use because this one never
  expires on its own and lives in calendar apps' settings indefinitely.
- **Management is owner-only** (`enableCalendarFeedAction`,
  `regenerateCalendarFeedAction`, `disableCalendarFeedAction` in
  `src/lib/actions/household.ts`, checked against the session's `role`).
  Unlike the per-list shopping share link, which any member manages, this
  publishes the whole household's meal plan and bill names, so turning it on
  is treated as administration. Enable only sets a token while the column is
  still null (`updateMany` with `calendarFeedToken: null` in the filter), so
  a double click can't silently rotate a link someone just subscribed to.
  Regenerate replaces the token, which is how a leaked link is revoked: the
  old URL 404s on its next fetch. Disable sets it back to null; turning the
  feed on again gives a new link.
- **UI** (`CalendarFeedSetting`, `src/components/household/calendar-feed-setting.tsx`):
  a card on the Household page that always states, before and after turning
  it on, that anyone with the link can see planned meals, calendar events
  and bill names
  without logging in and that amounts are never included. Once on, every
  member sees the URL with a copy button and an "Open in calendar app" link
  (the same URL with the `webcal://` scheme, which opens the subscribe
  prompt on phones). The owner also gets "Get a new link" and "Turn off",
  both behind a `ConfirmDialog` since both break existing subscriptions. A
  contributor with the feed off sees that the owner can turn it on. The URL
  is built server-side from `APP_URL` (request headers only as the local-dev
  fallback), the same order as `absoluteAppUrl`.
- **Route**: `src/app/api/calendar/[token]/route.ts`. Under `/api`, which
  `src/proxy.ts`'s matcher excludes, so it never gets the login redirect.
  A malformed token 404s before any database or rate-limit work. The rest go
  through `checkRateLimit` (120 requests an hour per token: keyed on the
  token, not the IP, because Google Calendar fetches every feed from a
  shared pool of addresses) and then a `findUnique` on the unique index.
  Unknown, malformed and turned-off tokens all get the same plain 404.
  Responses are `Cache-Control: private, no-store` so turning the feed off
  or regenerating takes effect on the next fetch, plus
  `X-Robots-Tag: noindex`.
- **Language**: the feed has no session, so the viewer's locale is put in
  the URL (`?lang=en|sv`, `calendarFeedPath`) when the link is shown. Each
  member's copy of the link gets event titles in their own language; an
  unknown value falls back to English.
- **What's in it** (`buildCalendarFeedEvents`, `src/lib/calendar-feed.ts`):
  a window from 30 days back to 183 days ahead (`calendarFeedWindow`), as
  all-day events (household events can also have a time and a repeat).
  - Meal-plan entries, titled "Dinner: Lasagna" (slot label from
    `mealPlanning.mealType*`, then the recipe name, else the freeform name;
    just the slot when a deleted recipe left neither). Ordered breakfast →
    snack within a day. Capped at 2000 entries per response. A meal's note
    (GAP-81, `MealPlanEntry.note`) is the event's `DESCRIPTION`, trimmed
    and escaped like any TEXT value; an entry without one has none.
  - Active `EXPENSE` recurring templates, titled "Due: Rent", one event per
    due day. Only MONTHLY templates with a `dayOfMonth` have a real due day;
    WEEKLY/QUARTERLY/YEARLY templates don't (the schema ignores `dayOfMonth` for them),
    and making one up from `createdAt` would put the bill on a day nobody
    chose, so they're left out. Due days are expanded by
    `expandMonthlyDueDates` (`src/lib/recurring-template-calc.ts`), which
    clamps a day past a short month's end to its last day (the 31st becomes
    30 April, 28/29 February). Income and savings templates, and the
    personal budget, aren't included.
  - Household calendar events (GAP-35, see "Household calendar"), titled
    with their own name, their notes as the `DESCRIPTION`, never the member
    they're for. A one-off is included when it's inside the window; a
    repeat is one event with an `RRULE` (`eventRrule`), included once it
    has started by the window's end, so the calendar app carries it past
    the window. An event with a start time is written as a floating local
    `DTSTART` (and `DTEND` when it has an end time): no `Z` and no `TZID`,
    so "dentist at 14:30" reads 14:30 in every subscriber's zone. UID
    `event-<id>@squirrel-calendar-feed`. Capped at 2000 rows. Within a day
    they sort after meals and bills, all-day first, then by start time.
  - **No amounts**, recipes, notes-board notes or member names. The link
    works without a login and gets pasted into third-party calendar
    services, so the feed carries only what a calendar entry needs. A
    meal's own note is the one free-text field in it, which is why the
    card's warning names "the notes on them" next to the planned meals.
- **UIDs** are stable across fetches so clients update events in place:
  `meal-<entryId>@squirrel-calendar-feed` and
  `bill-<templateId>-<YYYYMMDD>@squirrel-calendar-feed` (changing a bill's
  due day reads as old events removed and new ones added).
- **iCalendar writer** (`src/lib/ical.ts`, pure, no library): RFC 5545 CRLF
  line endings (including after the last line), lines folded at 75 octets
  (counted in UTF-8 bytes and never splitting a multi-byte character), TEXT
  values escaped (`\`, `;`, `,`, line breaks as `\n`, other control
  characters dropped), `DTSTAMP` in UTC, `DTSTART;VALUE=DATE` plus an
  exclusive next-day `DTEND` (or, for a timed household event, a floating
  `DTSTART`/`DTEND` date-time and an optional `RRULE`), and
  `TRANSP:TRANSPARENT` so a planned dinner, or one member's appointment,
  doesn't mark anyone busy. Dates are read in UTC because meal dates are
  UTC-midnight days and a DATE value has no time zone. The calendar is
  named "<household> (Squirrel)" and hints a 6-hour refresh
  (`REFRESH-INTERVAL` and `X-PUBLISHED-TTL`).

## Household calendar

GAP-35. A shared calendar for what isn't a meal or a bill: appointments,
birthdays, school events (Cozi's core feature). Everyone in the household
sees every event; there is no per-member visibility. An event can carry a
day-ahead push reminder (GAP-88a, "Reminders" below); hour-scale ones are
not built (BACKLOG.md, GAP-88b).

- **Model**: `HouseholdEvent` (migration `20261125173334_household_event`):
  `householdId` (`onDelete: Cascade`), `title`, `date` (`@db.Date`, a UTC
  midnight like `HouseholdTask.dueDate`), optional `startTime` and
  `endTime` as wall-clock `"HH:MM"` strings with no zone (no start time
  means all day), optional `notes`, optional `forMemberId` (who it's for)
  and `createdByMemberId`, both `onDelete: SetNull` so a member leaving
  keeps the household's events, `recurrence` (the existing
  `RecurrenceFrequency` enum, null for a one-off; WEEKLY, MONTHLY, YEARLY,
  never the budgets' QUARTERLY),
  and `reminder` (GAP-88a, migration `20261126055213_event_reminders`: the
  `EventReminder` enum, `MORNING_OF` or `DAY_BEFORE`, null for none).
- **Recurrence** (`src/lib/household-events.ts`, pure, unit-tested):
  `expandEventOccurrences` lists the days an event falls on in a window.
  A repeat starts on its own date, never before. MONTHLY keeps its day of
  the month and clamps it to a short month's last day without drifting
  (31 January, 28 February, 31 March); YEARLY keeps day and month, and a
  29 February birthday falls on the 28th in other years. `eventRrule`
  writes the RRULE that lands on the same days, using
  `BYMONTHDAY=28,…,<day>;BYSETPOS=-1` for a day past the 28th, since a
  plain `FREQ=MONTHLY` on the 31st skips every shorter month. `buildAgenda`
  groups occurrences by day: all-day first, then by start time, then title.
- **Actions** (`src/app/dashboard/calendar/actions.ts`): `createEventAction`
  and `updateEventAction` (bound to the event's id) are form actions;
  `deleteEventAction` is a click action. All go through
  `requireHousehold()`; update is an `updateMany` and delete a `deleteMany`
  on `{ id, householdId }`, so another household's id changes nothing
  (update answers `eventNotFound`). Validation: a title of 1–120
  characters, a real date (`eventDateInvalid`), times as 24-hour `HH:MM`
  (`eventTimeInvalid`), no end without a start (`eventEndNeedsStart`), an
  end after the start (`eventEndBeforeStart`), notes trimmed and cut at
  500, a reminder of "", `MORNING_OF` or `DAY_BEFORE` (anything else is
  `invalidInput`), and a "for" member that belongs to the household
  (`memberNotFound`).
  Who added it is the caller's member id, from the session. Any member may
  edit or delete any event, as on the notes board. Each action revalidates
  the calendar and Home.
- **Page** (`/dashboard/calendar`, `src/app/dashboard/calendar/page.tsx`):
  an agenda of the next 60 days (`AGENDA_DAYS`) from today in the user's
  time zone (the `time_zone` cookie, which this page reads and refreshes
  on like Tasks), one group per day with anything on it ("Today, Thursday
  3 December", "Tomorrow, …"; the year only when it differs), repeats
  expanded. A row leads with its time ("All day", or the start, or
  start–end, in the locale's clock), then the title, and under it who it's
  for, a repeat badge and one line of notes. It is the task list's row:
  the title opens the edit sheet (which has Delete), a left swipe shows
  Edit and Delete (`SwipeRow`), and from `sm` the two are icons. Delete
  takes every day of the event out at once with an Undo toast
  (`startUndoableDelete`); editing a repeat edits the whole series, and
  its sheet shows the series' first date. "Add event" is the page's
  `PrimaryAction`; with no events at all the mascot empty state holds it
  instead, and with events but none in the window the page says "Nothing
  in the next 60 days." Data loading is `loadUpcomingEvents`
  (`src/app/dashboard/calendar/upcoming.ts`): one query for one-offs in
  the window and repeats started by its end, plus `hasLater` (a repeat in
  the window, or one more query for an event dated after its end).
- **Later events** (GAP-91): `?until=YYYY-MM-DD` (inclusive) runs the
  agenda past the 60 days, up to two years (`AGENDA_MAX_DAYS = 730`);
  a missing, malformed or nearer `until` is the default 60, a further one
  is cut at the cap (`agendaWindow` in `household-events.ts`, pure). It
  is a date rather than a number of days so a reloaded or shared URL
  still reaches the same day tomorrow. Under the agenda (or under
  "Nothing in the next … days"), beside "The next … days.", an outline
  "Show later" / "Visa senare" button pushes `until` 60 days further
  (`router.push`, `scroll: false`, a spinner while it loads). It shows
  only while `hasLater` holds and the cap isn't reached, so it never
  loads nothing; with a repeat in the household that is always, until
  the cap. A save (add or edit) dated after the agenda's last day isn't
  on the page, so the sheet's toast names the day instead, `Saved
  "Wedding" for Saturday, February 27` / `"Bröllop" sparad på lördag 27
  februari` (`eventDayLabel`; the year only when it isn't this year),
  with "Show" / "Visa" opening `?until=` that day. Past the cap the toast
  has no "Show"; the calendar feed still has the event.
- **Sheet** (`src/components/calendar/event-form-dialog.tsx`): name, date
  (today by default), Starts and Ends (`type="time"`, side by side; "Make
  all day" clears both), Repeats (doesn't repeat, every week, month or
  year), Reminder (No reminder, The morning of, The day before; a hint under
  it says the push goes to everyone who turned on calendar reminders in
  Profile), For (Everyone or a member; only shown with more than one
  member) and Notes. An empty name or date is worded under the field
  (`useRequiredFields`); a dropped request shows the save-failed line
  (`guardFormAction`) and keeps what was typed.
- **Import from file** (GAP-92): the page's ⋯ menu ("More calendar
  actions", `src/components/calendar/calendar-more-menu.tsx`; beside the
  title on a phone, after Add event from `sm`, there with no events too)
  holds "Import from file" / "Importera från fil". Its sheet
  (`event-file-import-dialog.tsx`, loaded on first use) takes one `.ics`
  file (`accept=".ics,text/calendar"`, at most 256 KB and 500 VEVENTs)
  and shows a review list before anything is saved: "12 events in the
  file · 3 already in the calendar", one checkbox per event with its
  date, time and repeat badge, and a line for events that couldn't be
  read. An event whose title (ignoring case and spacing) and date are
  already in the household, or on a row earlier in the same file, is
  flagged "Already in the calendar" and can't be ticked. Two actions in `calendar/actions.ts`, both
  `requireHousehold()` and rate-limited per household (30 an hour, like
  the recipe file import): `previewEventFileAction` parses the file and
  returns the rows with their duplicate flags; `importEventFileAction`
  gets the file again with the ticked rows' indexes and parses it again,
  so the client's copy of the rows is never trusted. Every row goes
  through `createEventAction`'s schema, an event already there (or
  earlier in the same file) is skipped, so a second import of a file adds
  nothing ("Those events are already in the calendar."), and the rest are
  written in one `createMany` with the household from the session,
  `createdByMemberId` the importing member's and no "for" member or
  reminder. The parser (`src/lib/ics-import.ts`, pure) reads VEVENT
  `SUMMARY` (one line, cut at 120), `DTSTART` as a date (all day) or a
  time, `DTEND` or `DURATION` as the end only when it's later the same
  day, and `DESCRIPTION` as notes (cut at 500 by the schema); it skips a
  `STATUS:CANCELLED` event and one with no readable `DTSTART`. Floating
  times stay as written; a `Z` or `TZID` time moves into the importer's
  time zone cookie (a TZID no browser knows, such as Outlook's Windows
  names, keeps its wall clock). An `RRULE` becomes a Squirrel repeat only
  where it lands on exactly the days `expandEventOccurrences` does:
  `FREQ=WEEKLY` with no `BYDAY` or a single `BYDAY` of DTSTART's weekday,
  `FREQ=MONTHLY` on day 1–28, `FREQ=YEARLY` on any date but 29 February,
  and `eventRrule`'s clamped forms (`BYMONTHDAY=28,…,<day>;BYSETPOS=-1`,
  `BYMONTH=2;BYMONTHDAY=28,29;BYSETPOS=-1`); `INTERVAL=1` and `WKST` are
  allowed. Anything else imports as a one-off on its DTSTART: `COUNT`,
  `UNTIL`, a longer `INTERVAL`, any other `BY…` part, a plain monthly on
  the 29th–31st or yearly on 29 February, and a series with an `EXDATE`,
  an `RDATE` or an instance moved by a `RECURRENCE-ID` event (which
  imports as its own one-off). The rule is checked on DTSTART's day as
  written, and a monthly or yearly whose day the time zone move changes
  is kept only when no month end is near (for a monthly, both days 1–28
  and the move staying inside the month; for a yearly, neither date 28–29
  February or 1 March), so 28 January 23:30 UTC monthly, the 29th in
  Stockholm, and 1 March 02:00 UTC monthly, 28 February in New York, both
  import as a one-off. A one-time import only: subscribing to a
  URL that keeps syncing is not built.
- **Navigation**: "Calendar" (`CalendarClock`) after Tasks in the sidebar,
  the phone's "More" menu and the command palette. The bottom bar's four
  slots stay the hands-on Home, Inventory, Shopping, Meals.
- **Home**: a "Coming up" card (`src/components/dashboard/coming-up-card.tsx`)
  under Today lists the next three events in the coming 7 days, each a link
  to the calendar ("Tomorrow, Fri, Dec 4 · 2:30 PM"), with "Open calendar". With none
  it renders nothing, so a household that doesn't use the calendar never
  sees an empty card. It is rendered with the page, not streamed in, so
  the cards below don't jump.
- **Calendar feed**: events are the feed's third source; see "Calendar
  feed".
- **Reminders** (GAP-88a, `src/lib/event-reminders.ts`): push only, never a
  bell entry (a bell badge means something needs fixing). Each member opts
  in with `User.eventReminderNudge` (default `false`; Profile,
  Notifications section, "Calendar reminders", beside "Tasks due today",
  `setEventReminderNudgeAction`; included in the data export with each
  event's `reminder`). `syncEventReminders` runs per household from the
  daily `/api/cron/sync-notifications` job (06:00 UTC); the cron's
  candidate filter (`eventReminderCandidateWhere`, kept beside the sync)
  takes households with an opted-in member and an event with a reminder
  that is a repeat or dated from the UTC date to two days on. Times are
  floating, so each recipient's day is worked out in their own zone: the
  one most of their push devices report (`PushSubscription.timeZone`,
  newest device breaks a tie, unknown names skipped, UTC when none), and
  "today" is the later of that local date and the UTC date, the rule
  `syncTaskDueNudge` uses. At the 06:00 UTC run that is always the UTC
  date: 07:00 (winter) or 08:00 (summer) in Sweden, the small hours of the
  day west to UTC-6, the evening before from UTC-7 west, and late in the
  day east of UTC+4 (accepted; GAP-88b's tighter scheduler would fix it).
  `dueReminderOccurrence` (`household-events.ts`, pure) says which
  occurrence is due: "the morning of" on its own day, "the day before" on
  the day before, repeats expanded with `expandEventOccurrences`, and only
  ever today's, so a missed run sends nothing late. Each push is claimed
  first with an `EventReminderSend` row, unique on `(userId, eventId,
  occurrenceDate)` (the `WeeklyDigestSend` pattern), so a repeat or racing
  run sends nothing more; the same run drops rows for days before the UTC
  date. The push is in the recipient's own language (`User.locale`): the
  event's title, and "Today" or "Tomorrow" with the time for a timed event
  ("Imorgon, 14:30"), opening the calendar. It goes through
  `sendPushToHouseholdMembers`, so it is scoped to the household's members
  and quiet hours apply (a silenced push is not retried).
- Tests: `src/lib/household-events.test.ts`,
  `src/app/dashboard/calendar/actions.test.ts`,
  `src/app/dashboard/calendar/upcoming.test.ts`, `src/lib/event-reminders.test.ts`,
  the feed's tests, `e2e/calendar.spec.ts` (add, see it today and on Home,
  edit into a weekly repeat, delete with Undo; an event 90 days ahead gets
  the toast with its day, Show later brings it in and a reload of the
  extended URL keeps it; the toast's Show for one 200 days ahead) and
  `e2e/event-reminders.spec.ts` (pick a reminder and see it on reopen, turn
  on the Profile toggle, the sync claims one send and none for another
  household's event). The file import (GAP-92): `src/lib/ics-import.test.ts`
  (each accepted and refused RRULE, all day vs timed, zoned times, the
  file's limits), the import tests in `calendar/actions.test.ts` (tenancy,
  `createdByMemberId` from the session, re-parsing instead of trusting the
  client, the duplicate skip) and `e2e/calendar-import.spec.ts` (three
  events, one weekly, one unticked; the other two in the agenda with the
  weekly one's badge; the same file again adds nothing).

## Squirrel Wrapped

The household's year in review, told as a short full-screen story of
cards. Design notes: `docs/superpowers/specs/2026-11-27-squirrel-wrapped-design.md`.
No schema change: everything is counted from rows the features already
keep, and nothing is stored, sent anywhere or kept in the browser.

- **Which year** (`src/lib/wrapped/wrapped-season.ts`, pure, unit-tested):
  `wrappedYear` is the local calendar year (the `time_zone` cookie), to
  date, except all through January, which still shows the year that just
  ended. Instants count from local midnight on 1 January to the end of
  today (or 31 December once the year is over).
- **Loader** (`src/lib/wrapped/load.ts`, server-only): seven parallel
  queries, each scoped to the household from `requireHousehold()` (directly
  or through the row's list, meal plan or item) and to the year, selecting
  only the columns the calculator reads. Opt-in sample data is left out.
  Calendar events are read as repeats that start on or before the last
  day (an earlier year's weekly swim still lands in this one) and one-offs
  dated inside the range; older one-offs stay unread.
- **Calculator** (`src/lib/wrapped/wrapped-calc.ts`, pure, unit-tested):
  `computeWrapped` turns the rows into stats and a card list. Instants
  (completedAt, consumedAt, a tick) are read on the viewer's clock with
  `localDayNumber`; calendar days (`HouseholdEvent.date`,
  `Transaction.date`) by their UTC date. What it counts:
  - **Shopping**: lists completed; rows bought (`purchased`, dated by
    `checkedOffAt`, or `putAwayAt` for a receipt or put-away without a
    tick); the most bought name (case- and space-insensitive, shown in its
    most common spelling) when it repeats at least twice.
  - **Meals**: meal plan entries with `consumedAt` ("planned meals
    cooked"); the most cooked recipe, grouped by recipe id, from two.
  - **Pantry**: stock journal increases (`restocked` taps and scans, and
    `trip` put-aways). The journal keeps an item's latest 50 events
    (`STOCK_HISTORY_CAP`), so the card says "at least". Nothing about
    items used before expiry: the data can't say that honestly.
  - **Tasks**: tasks whose latest `completedAt` is in the year. A task keeps
    only its latest tick, so the card says "different tasks ticked off"
    and that each counts once. Never per person.
  - **Calendar**: every day an event fell on up to today, repeats expanded
    with `expandEventOccurrences` (a weekly swim is many). Shown on its
    card only: an occurrence isn't something anyone did (a weekly event
    made years ago lands on every week untouched), so the calendar adds
    nothing to the activity total, the active days, the busiest month or
    the thin-data threshold. `calendar.planned` counts the events whose
    own date is in the range, for the persona.
  - **Busiest month and active days**: every countable thing above except
    calendar occurrences lands on a local day; ties go to the earlier
    month. A put-away trip is already an item bought, so only a hand
    restock (`pantry.handRestocks`) adds to this total.
  - **Money**: how many household transactions were tracked, nothing more.
    No amounts, no "saved", and it feeds neither the activity total, the
    threshold nor the persona.
- **Thin data**: under 10 counted things (`WRAPPED_MIN_ACTIVITY`) or on
  fewer than 3 distinct days, the page shows the mascot empty state, "Your
  year is still gathering acorns", with "Back to Home" as its one action.
- **Cards**, in order, each left out when it has nothing to say: intro,
  shopping, meals, pantry, tasks, calendar, busiest month, money, persona.
  The persona ("Your household was a … squirrel": Planner, Chef, Forager or
  Stockpiler) is the feature with the most weighted activity (tasks plus
  events dated this year ×2, meals ×4, items bought ×1 plus lists ×3,
  hand restocks ×2), ties in that order, so the same stats always give the
  same squirrel. Nothing scores twice or for free: a put-away trip is
  already items bought, so it doesn't score the stocker too, and a repeat
  scores the planner once, in the year it was dated, not once per
  occurrence.
- **Story player** (`src/components/wrapped/wrapped-story.tsx`): a fixed,
  full-screen modal dialog (`role="dialog"`, `aria-modal`) over the
  dashboard on the page's gradient, safe areas padded, the card on `card`
  up to `max-w-md`. A card is centred while it fits and scrolls from its
  own top once it doesn't (`justify-center-safe`: a plain `justify-center`
  pushed the top of a tall card, on a phone in landscape or at 200% text,
  above the scroll start, out of reach, M9). While it's open every element beside its ancestors is
  `inert` (except Sonner's toaster), so Tab and a screen-reader swipe never
  reach the hidden shell behind it. Progress segments at the top, a Close
  button beside them, Back and Next at the bottom (the thumb zone); on the
  last card Next becomes "Done" and the card's own action is Share.
  Close, Done and Escape go back to the page the story was opened from
  (`navigation.canGoBack`, which only counts this origin's entries), or to
  Home when the story was the first page or the browser lacks the
  Navigation API, so the Back gesture never reopens it (M7). Closing runs
  once however often it's pressed, and Done ignores presses for 400 ms
  after the last card appears (`DONE_GUARD_MS`): it takes Next's place, so
  the second tap of a quick double tap on Next would otherwise close the
  story before the persona was seen. Cache Components keeps the closed
  story alive, hidden in an `<Activity>`, so it resets to the first card as
  it's hidden (a `useLayoutEffect` cleanup): opening it again starts afresh.
  Tapping the card's right or left half,
  swiping (48 px, ignored within 24 px of a screen edge, which belongs to
  the OS back gesture) and the arrow keys step too; the keys only count
  when focus is in the story (or on `<body>`), so arrows typed in the
  command palette's search don't step the cards behind it. Stepping back onto the
  first card disables a focused Back, so focus moves to Next rather than
  falling out to `<body>`, and Share stays focusable while it's pending
  (`focusableWhenDisabled`). The list pages' keyboard shortcuts
  (`keyboard-shortcuts.tsx`) stand down only for a dialog or menu that's
  visible, so the hidden story doesn't switch them off. Each card starts with
  an sr-only "Card 2 of 9"; the polite live region is the wrapper that
  stays mounted, not the keyed card, so each new card is announced. New
  cards slide in from the side they came from, only under `motion-safe`.
- **Share** (persona card): the system share sheet where `canNativeShare`
  says so (a touch device with the Web Share API), otherwise "Copy text"
  to the clipboard with a toast; feature-detected after hydration, hidden
  when neither exists. The text is the persona and up to three counts,
  never the household's name or money.
- **Navigation**: "Year in review" (`Nut` icon) in the phone's More menu
  under What's new (which marks More active there) and in the sidebar's
  footer. Home shows a quiet card linking to it from 1 December to 15
  January (`isWrappedSeason`, local time), below the main cards.
- Tests: `src/lib/wrapped/wrapped-calc.test.ts`,
  `src/lib/wrapped/wrapped-season.test.ts`, `src/lib/wrapped/load.test.ts`,
  `src/components/dashboard/nav-items.test.ts` (More stays active), the
  smoke run (`e2e/routes.ts`), and `e2e/wrapped.spec.ts` (seeds ten tasks
  completed in January and three one-off events, steps with Next, Back,
  the arrow keys and a tap, keeps focus in the story when Back disables,
  checks the calendar count, the persona and its share button, scrolls the
  persona card to its top on a 393 px-tall screen, closes with Close and
  with Escape, goes back to the page it was opened from, keeps Tab
  inside the story, starts from the first card when opened again from the
  sidebar or More menu, survives a double tap on Next onto the last card,
  and, on desktop, lets `/` focus Inventory's search after it's closed).

## MCP server (AI assistants)

MCP-1. Squirrel is an [MCP](https://modelcontextprotocol.io) server, so a
member can ask an AI assistant (Claude Code, Claude Desktop, Cursor, any
MCP client that can send a header) to do what they'd otherwise do in the
app: "what's low in the pantry?", "add oat milk and eggs to the list",
"plan tacos for Friday", "tick off the dishes", "log 450 kr on groceries".
The goal is that anything a user does through the UI they can do by
prompting an agent; MCP-1 ships the plumbing and the everyday actions, and
MCP-2 to MCP-8 cover the rest, each area's tools listed below.

- **Endpoint**: `POST /api/mcp` (`src/app/api/mcp/route.ts`), Streamable
  HTTP from `@modelcontextprotocol/sdk`, **stateless**: no MCP session id,
  no server-sent event stream, a fresh server per request and plain JSON
  answers (`enableJsonResponse`). That fits Vercel (no long-lived
  connection to pin to an instance) and none of the tools streams. `GET`
  and `DELETE` answer 405, as the spec allows. Under `/api`, so
  `src/proxy.ts` never redirects it to the login page.
- **Protocol versions** (BUG-6): an `MCP-Protocol-Version` header newer
  than the SDK's `LATEST_PROTOCOL_VERSION` (e.g. `2026-07-28`, which SDK
  1.32.3 doesn't list yet) is answered as that latest version, which every
  tool speaks, instead of the SDK's 400. An older unknown value still gets
  the spec's 400. To drop once the SDK lists the newer revision.
- **Auth: personal access tokens** (`AgentToken`, migration
  `20261209193442_agent_tokens`). Made on the Profile page under "AI
  assistants" (Data & privacy section, `AgentTokensCard`), sent as
  `Authorization: Bearer sqr_…`. A token is `sqr_` + 32 random bytes in
  base64url; only its SHA-256 is stored (`src/lib/agent-tokens.ts`) and
  it's shown once, with the server URL and a ready-to-paste
  `claude mcp add --transport http …` command. Each has a name, a display
  prefix, the household it's for and a "last used" date (refreshed at most
  every 5 minutes). Up to 10 per user; any can be revoked at once. The
  browser session alone never authorises `/api/mcp`. MCP-8: the tokens are
  listed (never the hash) in the Profile's "Export my data" JSON as
  `agentTokens`, and the privacy policy's "What we collect" names them.
- **Scope: one user in one household.** A token acts as its maker, with
  their own role, in the household that was active when it was made; the
  assistant can't pick another (no household id from the client, as
  everywhere). Every request re-checks that the user is still a member and
  hasn't changed password since the token was made (SCALE-H's rule), and
  `revokeDepartingMemberAccess` deletes a leaving or removed member's
  tokens for that household, so a later re-invite doesn't bring them back. A token can't
  make or revoke tokens (`notForAssistants`). Rate limit: 300 requests per
  10 minutes per token, one JSON-RPC message per request (a batch is
  refused with 400, so it can't carry 100 calls past the limit).
- **Identity without a cookie** (`src/lib/agent-context.ts`). The route
  verifies the token and runs the request inside an `AsyncLocalStorage`
  principal. `requireHousehold()`/`requireUserId()`, `getUserPreferences()`
  (so errors come back in the user's language) and `getTimeZone()` (the
  maker's browser zone, saved on the token) read it first, and throw
  `AgentAccessError` instead of redirecting. `invalidateHome` uses
  `revalidateTag(…, { expire: 0 })` there, since `updateTag` only works in
  a Server Action.
- **Tools reuse the app's Server Actions** (`src/lib/mcp/tools/`), so an
  assistant gets exactly the UI's validation, tenancy checks and side
  effects (smart add's matching, low stock going on the list, rotations,
  price history). Reads query Prisma directly, scoped by the session's
  household, as the pages do. Refusals come back as tool errors carrying
  the action's own translated message (the tools' own few messages, such
  as "No such task.", and the token-access errors are English); unexpected
  errors are logged to Sentry and answered with a generic one. Toggle
  actions are wrapped to set a state (`set_shopping_item_purchased`,
  `set_shopping_items_purchased`, `set_task_done`), so repeating a call
  after the first has answered is harmless; two sent at the same moment can
  still both toggle. The token and setup command on the Profile card are
  copy-only, never offered to the share sheet (`CopyLinkButton`'s `shareable={false}`).
- **Tools in MCP-1**: `get_household`; shopping: `list_shopping_lists`,
  `get_shopping_list`, `add_shopping_list_items`,
  `set_shopping_item_purchased`, `update_shopping_list_item`,
  `delete_shopping_list_item`, `create_shopping_list`; pantry:
  `list_inventory`, `add_inventory_item`, `adjust_inventory_quantity`,
  `mark_inventory_item_empty`, `delete_inventory_item`; tasks:
  `list_tasks`, `create_task`, `update_task`, `set_task_done`, `skip_task`,
  `delete_task`; meals: `get_meal_plan`, `add_meal_to_plan`,
  `delete_meal_from_plan`, `list_recipes`, `get_recipe`; budget:
  `list_budget_categories`, `list_transactions`, `add_transaction`,
  `delete_transaction`. Read-only tools carry `readOnlyHint`, deleting ones
  `destructiveHint`.
- **Chores (GAP-110)**, in `src/lib/mcp/tools/tasks.ts`: `create_task` and
  `update_task` take what the app's task form does: a title, notes, an
  assignee, a repeat in days or a one-off's due date, who takes turns
  (`turnMemberIds`, in order), the `weekday` of a whole-weeks repeat (by
  name) and what a tick uses up (`usesUpItemId`, `usesUpQuantity`).
  `list_tasks` returns them, the turn order as current members only.
  Fields left out of an edit keep their value, with these rules:
  - *Turns*: `[]` clears them. Left out, the stored order is saved without
    anyone who has left the household, and cleared when fewer than two are
    left. An assignee who isn't in the order makes way for its first
    person, unless one was named. Ending the repeat clears turns, but turns
    sent for a one-off are refused.
  - *Weekday*: refused unless the resulting repeat is whole weeks. Going
    from one whole-weeks repeat to another keeps the day.
  - *Uses up*: `null` for the item clears it and its amount. An amount
    alone applies to the item already linked, and is refused when there is
    none.
  - *Skipped (MAINT-143)*: `list_tasks` gives `skippedUntil` while a skip
    (GAP-60) is running, else null. `set_task_done` with `done: true` on a
    skipped chore lifts the skip and then completes it, so the completion,
    next turn, "Uses up" and acorn all count (a single toggle would only
    lift the skip, as a tick in the app does); an error on the first step
    stops it there. `done: false` only lifts the skip.

  Every task tool is tested in `src/lib/mcp/tools/tasks.test.ts`, the
  chore flows also in `e2e/mcp-tasks.spec.ts` and `e2e/mcp.spec.ts`.
- **Shopping lists (MCP-3)**, all in `src/lib/mcp/tools/shopping.ts` over
  the list page's own actions. Lists: `create_shopping_list` also starts
  from a template (`templateId`) or copies a list (`copyFromListId`,
  unbought rows or all), as the New list sheet does; `rename_shopping_list`,
  `complete_shopping_list` ("Done shopping": the amount to log, `null` for
  none, and carry-over of unbought rows; a list already completed answers
  `alreadyCompleted` rather than logging twice), `reopen_shopping_list`
  (the Undo: with the returned `transactionId` and carried ids it removes
  that expense and brings those rows back. Nothing links an expense to its
  list, so a `transactionId` is refused unless it's this household's
  expense in its shopping category, created within a minute of the list's
  completion, with the description completion writes for this list's name
  in either language, and no other list of that name completed in the same
  minute; carried ids are refused unless they're rows on the household's
  default list. A `Transaction.shoppingListId` link would make this exact
  and is left to the owner as a schema change), `set_shopping_list_archived`
  (a state-setter), `delete_shopping_list`, `announce_going_shopping`,
  `add_low_stock_to_shopping_list` and `put_away_shopping_items` (given
  rows with their amount, expiry, location, unit answer or pantry link, or
  every waiting row at its listed amount, like "All done"). A named list
  that isn't active gets its own error rather than "no such list" in the
  tools that add to a list (smart add, low stock, a repurchase suggestion).
  `set_shopping_items_purchased` (GAP-102) ticks or unticks 1 to 100 rows in
  one call, each through the same toggle as `set_shopping_item_purchased`,
  so stock, put-away mode and low-stock auto-add behave the same. A repeated
  id counts once, and each row's state is read again right before its own
  toggle, so a row another member ticked earlier in the call isn't flipped
  back. Repeating a call is safe once it has answered; a resend that overlaps
  one still running can untick a row in the short gap between that read and
  the toggle, so the tool's description tells the assistant to check
  `get_shopping_list` after a timeout before sending it again. It
  answers per row (`changed`, `unchanged`, or `failed` with a message for an
  id that isn't the household's, a row deleted meanwhile or an action's
  error), and `ok` is false when any row failed; the other rows still go
  through.
  `get_shopping_list` now also gives each row's category and
  `awaitingPutAway`, and whether the list has a share link. Rows:
  `move_shopping_list_item`, `set_shopping_item_price`,
  `set_shopping_item_category`, `link_shopping_item_to_pantry`,
  `create_pantry_item_from_shopping_item` (unlinked rows only; smart add
  has usually linked one already),
  `unlink_shopping_item_from_pantry`. Templates:
  `list_shopping_list_templates`, `save_shopping_list_as_template`,
  `delete_shopping_list_template`. Also `get_repurchase_suggestions`,
  `add_repurchase_suggestion`, `dismiss_repurchase_suggestion`,
  `share_shopping_list`, `stop_sharing_shopping_list`, and receipts the
  assistant read itself: `apply_receipt_to_shopping_list` (prices and
  ticks matched rows) and `register_receipt` (a completed list and its
  Groceries expense from the lines; sent again within 5 minutes with the
  same lines, total, list name and store, it returns the earlier list with
  `duplicate: true` instead of logging and counting it twice). Left UI-only: the receipt photo and
  its on-device OCR, dragging store sections into order, the −/+ stepper
  (`update_shopping_list_item` sets the amount), the paste/CSV import and
  batch mapping dialogs (covered row by row), and the toasts' other Undos
  (restore a deleted template, un-merge a move, remove auto-added rows,
  un-dismiss a suggestion). Tests: `src/lib/mcp/tools/shopping.test.ts`
  and `e2e/mcp-shopping.spec.ts` (a whole trip over HTTP, including the
  shared page opening and then refusing once sharing stops).
- **Meal planning (MCP-5)** covers what the planner and recipe pages do
  (`meals.ts`, `meal-recipes.ts`, `meal-cooking.ts`, form building in
  `meal-forms.ts`). Recipes: `create_recipe`, `update_recipe` (only the
  fields given change; a kept ingredient keeps its pantry link),
  `delete_recipe`, `duplicate_recipe`, `set_recipe_favorite`,
  `set_recipe_cook_soon` (both state setters), `import_recipe_from_url`
  (reads the page; saves only with `save: true`), Discover's
  `search_recipe_catalog`, `get_catalog_recipe`, `add_catalog_recipe`, and
  `list_cookable_recipes`; `list_recipes` and `get_recipe` now also return
  Cook soon, meal types, nutrition, sub-recipes and each ingredient's
  pantry item. An ingredient links to the item an `itemId` names, is
  "Don't track" with `untracked`, or else links on an exact name match;
  a tool never creates a pantry item. Planner: `update_planned_meal`,
  `move_planned_meal`, `copy_meal_plan_week`, `fill_empty_days` (the
  dialog's own proposal unless `picks` are given; `dryRun` only returns
  it), `search_meal_plan`, `suggest_leftovers_day`; week picks:
  `list_meal_picks`, `add_meal_picks`, `place_meal_pick`,
  `remove_meal_pick`, `return_meals_to_picks`; templates:
  `list_meal_plan_templates`, `save_week_as_meal_plan_template`,
  `apply_meal_plan_template`, `delete_meal_plan_template` (both lists give
  each meal's note, as `get_meal_plan` does). Kitchen:
  `preview_missing_ingredients` and `add_missing_ingredients_to_shopping_list`
  (the plan's own amounts, as Home's one-tap button posts them),
  `preview_cook`, `cook_meal`, `cook_recipe` ("I cooked this"), and meal
  prep's `list_prepared_batches`, `preview_prep`, `record_prep`,
  `assign_batch_portions`, `unassign_batch_portion`,
  `discard_prepared_batch`. Cooking and prep take what to deduct as
  `{ itemId, quantity }` rows; left out, they deduct the review checklist
  as it opens (every previewed item at its suggested amount). Retries are
  safe: a second `cook_meal` finds the meal cooked and deducts nothing;
  `cook_recipe` returns the meal of that recipe already cooked for that
  day in the last 5 minutes (with `duplicate: true`) instead of cooking
  it again, and `record_prep` likewise returns the batches of an
  identical prep (same recipes, portions and any eat-by dates given)
  recorded in the last 5 minutes. A cook's leftovers batch never counts
  as an earlier prep: the cook stamps the entry and its batch with the
  same timestamp, and only that exact match counts, so a real prep made
  seconds after a cook of its recipe still knows its own retry. (Leftovers
  dated to an earlier day are outside the 5 minutes.) `cook_recipe`'s
  `date` also dates its leftovers, and `cook_meal` takes an optional
  `cookDay`, `planned` by default or `today` for a meal planned earlier but
  cooked today (GAP-114). Not
  covered, on purpose: recipe photo and file import (uploads; an assistant
  can read the file and call `create_recipe`), AI recipe ideas (the
  assistant is the AI), the bulk planner edit and "Spread over the week"
  (the single-meal tools repeated), the cook dialog's "Not counted" fixes
  (link the ingredient with `update_recipe`) and the toasts' Undos (put
  things back with the other tools). Tested in
  `src/lib/mcp/tools/meals.test.ts` and `e2e/mcp-meals.spec.ts`.
  - **Finding recipes (GAP-109).** `list_recipes` answers "what can we make
    with chicken?" and "what haven't we cooked in a while?" as the Recipes
    tab does, with the tab's own helpers. `search` matches the name, an
    ingredient or a sub-recipe (`recipeMatchesQuery` in `recipe-search.ts`,
    shared with `RecipeManager`; accents as in GAP-112), `tag` filters
    through `recipeMatchesTag` (vegan counts as vegetarian and dairy-free), and `sort` takes the tab's
    four orders (`sortRecipes`: `name` by default, `lastCooked` with never
    cooked first, `mostCooked`, `newest`). They combine with
    `favoritesOnly` and `cookSoonOnly`. Each recipe also has `timesCooked`
    and `lastCookedAt` (null when never cooked), from
    `getRecipeCookedStats`. The answer is an object, `recipes` with `total`
    and `truncated`: the first 200 after sorting, and `total` counts every
    match.
- **Pantry tools (MCP-4)**, in `src/lib/mcp/tools/inventory.ts`, cover the
  inventory page, the item page and the item catalog. Reads:
  `list_inventory` (from MCP-1; GAP-104 added `expiringWithinDays`, 0 to
  365: items in stock whose expiry date is at most that many days from
  today in the user's time zone, already expired ones included, soonest
  first. It combines with the other filters and `total` counts the
  matches; without it the list is by name. Each item also says whether its
  date is an estimate, `expiresAtEstimated`),
  `get_inventory_item` (the item page: every field, whether the expiry is
  an estimate, opened/frozen, barcode, unit conversions, aliases, recipes
  and pending list rows that use it, the stock history with who changed
  it, recent prices), `find_inventory_item_issues` (the catalog's
  duplicate groups with the suggested keeper first, never-stocked items,
  recipe units with no conversion), `preview_inventory_merge`,
  `lookup_barcode` (the household's linked item, else Open Food Facts).
  Writes: `update_inventory_item` (the edit form; fields left out keep
  their value, since the tool reads the item and posts the whole form
  `updateInventoryItemAction` expects, and a new date lifts "doesn't
  expire" as the bulk bar does), `add_inventory_items` (the batch add,
  skipping names already in the pantry), `set_inventory_quantities`
  (counted stock replaces what's on record), `set_inventory_items_field`
  (the bulk bar's one field across many items),
  `add_inventory_items_to_shopping_list`, `mark_inventory_item_opened`,
  `freeze_inventory_item`, `change_inventory_item_unit`,
  `save_inventory_unit_conversion`, `delete_inventory_unit_conversion`,
  `remove_inventory_item_alias`, `dismiss_inventory_duplicates`,
  `merge_inventory_items` and `link_barcode_to_inventory_item`. Writes
  that can't be undone (merge, deleting a conversion or alias) carry
  `destructiveHint`; the rest say `destructiveHint: false`. Not offered:
  the toasts' Undo for opened, frozen and emptied (they need the snapshot
  only the UI holds; `update_inventory_item` can set the fields back), the
  starter kits (`add_inventory_items` does the same job), and whatever
  needs a camera: barcode scanning, the AI shelf photo and receipt scans.
  Tests: `src/lib/mcp/tools/inventory.test.ts` (an in-memory SDK client
  against the tools, actions mocked) and `e2e/mcp-pantry.spec.ts` (each
  tool over HTTP against the real actions, and the edit seen on the item
  page).
- **Household tools (MCP-7)**, in `src/lib/mcp/tools/household.ts`, each
  write through the app's own action and its role check:
  - notes board: `list_notes`, `add_note`, `update_note` (the text only; a
    missing note is a tool error), `set_note_pinned`, `delete_note` (the pin
    cap is the action's);
  - calendar: `list_events` (a date and up to 730 days, one row per
    occurrence with repeats expanded, via `loadUpcomingEvents`),
    `create_event`, `update_event` (fields left out keep their value;
    edits the whole series), `delete_event`;
  - notifications: `list_notifications` (the notification center's history,
    with `read`), `mark_notification_read`, `mark_all_notifications_read`;
  - the user's own choices: `get_notification_preferences`,
    `set_notification_preferences` (the three morning pushes and the weekly
    digest, as on Profile);
  - `get_household_settings`, `update_household_settings`: only the
    settings any member may change on the Household page (low-stock
    auto-add, Acorn stash, the diet tags, the weekday themes, each saved a
    day at a time as the planner does).

  Left out on purpose: owner-only settings (rename, currency, budget month
  start, inventory sync, the calendar feed's secret link), the shopping
  expense category (a budget setting), invites and member management, and
  the account itself (password, email, deleting it, tokens), so a token can
  never let someone new in or outlive a password change. Tested in
  `src/lib/mcp/tools/household.test.ts` and `e2e/mcp-household.spec.ts`.
- **Tests**: `src/lib/agent-tokens.test.ts`, `src/lib/mcp/result.test.ts`,
  the agent cases in `src/lib/session.test.ts`,
  `src/app/dashboard/profile/agent-token-actions.test.ts`,
  `src/app/api/mcp/route.test.ts` (one real round trip through the SDK),
  and `e2e/mcp.spec.ts` (make a token in the UI, use every area's tools
  over HTTP, revoke it, see it refused).
- **Budget coverage (MCP-6)**: an assistant can do what a member does on
  the Budget and Personal Budget pages, except scanning a receipt and
  importing a CSV (both need a camera or a file upload).
  - **Household budget** (`src/lib/mcp/tools/budget.ts`): categories
    (`create_budget_category`, `update_budget_category`,
    `delete_budget_category`; `list_budget_categories` also gives rollover
    and the savings goal); transactions (`add_transaction` also takes a
    split, each member's share and what they paid, and a
    `plannedExpenseId` to pay a planned bill; `update_transaction`;
    `list_transactions` shows splits); `get_budget_summary` (the month's
    totals per type and category, each limit against its spending and,
    for the current month, safe to spend from `loadHouseholdSafeToSpend`);
    recurring items (`list_recurring_items` with this period's
    due/posted/acknowledged status from `computeTemplateStatuses`,
    `create_recurring_item`, `update_recurring_item` (also pauses and
    resumes), `delete_recurring_item`, `log_recurring_item`,
    `set_recurring_item_handled`); planned bills and income
    (`list_planned_bills`, `create_planned_bill`, `update_planned_bill`,
    `delete_planned_bill`); who owes whom (`get_budget_balances`, from
    `computeNetBalances`/`simplifyDebts` over the unsettled split bills, as
    the Balances card does) and repayments (`record_repayment`,
    `delete_repayment`).
  - **Personal budget** (`src/lib/mcp/tools/personal-budget.ts`), scoped by
    `requireUserId()` like the page's actions: the token maker's own rows
    only, which no other member, or their assistant, can see or change.
    `list_`/`create_`/`update_`/`delete_personal_budget_category`,
    `list_`/`add_`/`update_`/`delete_personal_transaction`,
    `get_personal_budget_summary` (from `loadPersonalBudgetPosition`, the
    page's own loader, on the user's month start day),
    `set_personal_budget_month_start_day`, the personal recurring items
    (`list_`, `create_`, `update_`, `delete_`, `log_`,
    `set_personal_recurring_item_handled`) and planned bills (`list_`,
    `create_`, `update_`, `delete_personal_planned_bill`). Logging a shared
    cost from the personal budget is `add_transaction` with a split, which
    makes the same household rows.
  - **Search and totals (GAP-105).** `list_transactions` and
    `list_personal_transactions` take an optional `search` (trimmed, up to
    80 characters), so "how much have we spent at IKEA this year?" is one
    call. It matches as the Transactions tab's search does
    (`transactionMatchesSearch`: description or category name, ignoring
    case and accents, or an exact amount) and combines with the dates and
    category. Both tools return the newest 500 matches, plus `total` (how
    many matched), `totalsByType` (their amounts summed per INCOME, EXPENSE
    and SAVINGS, rounded to the cent) and `truncated`. The totals cover
    every match, not only the rows returned, so a long range still gives
    the right sum. Matching runs in code over light rows for the dates
    (`findTransactions` in `budget-shared.ts`), since Postgres can't ignore
    accents without an extension; only the returned rows are then loaded
    in full. Both reads are scoped to the household or user.
  - **Prices by store (GAP-107).** The read-only `get_price_insights`
    answers "where is this cheapest?" with the Insights tab's own figures,
    from the loader the page uses (`loadPriceInsights`): `storePrices` (each
    item's last unit price at every store, cheapest first, with its date;
    items bought at one store are included, unlike on the card),
    `priceTrends` (first and latest unit price and the change), `basket`
    (the active lists per store, with `pricedCount` of `itemCount`; the
    tool's description gives the card's rule, that a store is cheapest only
    among two or more that price the whole basket),
    `expired` (this calendar month and last, estimated dates summed apart)
    and `onHand` (the value, and how many items have a known price). An
    optional `itemId` narrows the first two to one item and lists each
    purchase behind its trend; an item in another household is refused before any price is
    read. Each item list holds at most 200 and carries `total` and
    `truncated`. Prices are rounded to the cent.
  - **Retries are safe (GAP-103).** An assistant whose call times out may
    send it again, so `add_transaction`, `record_repayment` and
    `add_personal_transaction` first look for a row this user created in the
    last 5 minutes with the same values, and return its id with
    `duplicate: true` instead of creating a second one. The same values are
    the category, amount (to the cent), date, trimmed description, planned
    bill and split for a transaction, and both members, amount and date for
    a repayment. Two splits are the same when every member's share and paid
    amount match, in any order; a member with neither is ignored, since the
    action doesn't store them. A refund (GAP-90) is compared as it was
    typed, positive, and only matches another refund, so an equal purchase
    and refund are both logged. Another member's equal purchase never
    matches. `allowDuplicate: true` skips the check, for when the user
    means a second one (two bus tickets). The guard is in the tools
    (`sameMoney` and `sameSplit` in `budget-shared.ts`), so the app's own
    forms still log equal rows without asking. As with the receipt and
    cooking guards, two calls that overlap can still both create a row.
  - **Edits are patches.** The update actions replace every field, a split
    included (an unsent split is deleted), so each `update_` tool reads the
    stored row, scoped by household or user, and posts it back with only
    the assistant's changes; `splits: []` stops splitting, `null` clears a
    limit, goal, day or description.
  - `create_budget_category`/`create_personal_budget_category` return the
    new id (names are unique per household or user); the other create
    actions return none, so the assistant finds the row with the `list_`
    tool. Not exposed: the starter-category picker (the assistant can
    create each category) and anything the household settings own (the
    household's budget month, default split).
  - Tests: `src/lib/mcp/tools/budget.test.ts`,
    `src/lib/mcp/tools/personal-budget.test.ts` and
    `e2e/mcp-budget.spec.ts` (every area over HTTP, and a second member's
    assistant that can't see or change the first's personal budget).

### OAuth for connectors (MCP-2)

claude.ai's and ChatGPT's custom connectors can't be given a header to
paste; they connect with OAuth. Squirrel is its own authorization server
(`src/lib/oauth.ts`), following the MCP authorization spec the installed
SDK targets (2025-11-25): OAuth 2.1, authorization code with PKCE (S256
only), dynamic client registration, refresh tokens with rotation. The user
pastes the server URL (`<APP_URL>/api/mcp`, also shown on the Profile
card) as the connector URL and signs in when asked.

- **Discovery**: `/api/mcp`'s 401 carries `WWW-Authenticate: Bearer
  realm="squirrel", resource_metadata="<APP_URL>/.well-known/oauth-protected-resource/api/mcp"`
  (plus `error="invalid_token"` when a token was sent, so a connector with
  an expired one refreshes). `/.well-known/oauth-protected-resource` (bare
  and `/api/mcp`-suffixed, RFC 9728) names the app as the authorization
  server; `/.well-known/oauth-authorization-server` (RFC 8414) lists the
  endpoints. All URLs come from `APP_URL`; **in production without
  `APP_URL`, OAuth is off** (metadata 404, endpoints 503, no
  `resource_metadata`) rather than build them from the Host header. CORS is
  open on the metadata and OAuth endpoints (no cookies involved).
- **Registration** (`POST /api/oauth/register`, RFC 7591, table
  `OAuthClient`, migrations `20261209220000_mcp_oauth` and
  `20261209230000_oauth_code_reuse`): anyone may
  register, so a client grants nothing until a user allows it. Every client
  is public (registered and answered as `token_endpoint_auth_method:
  "none"`, whatever it asked for; no secret is ever issued). Only a cleaned
  name (≤ 100 characters; control characters become spaces, and format
  characters such as right-to-left overrides and zero-width spaces are
  removed, so a name can't reorder or hide text) and 1–5 redirect URIs
  (https, or http only on `localhost`/`127.0.0.1`/`[::1]`; no fragment, no
  user:password; ≤ 512 characters) are kept; logo and other URLs are
  ignored. Rate limit 300 per hour per IP (`x-forwarded-for`'s first
  entry; a hosted connector registers for all its users from a few shared
  IPs) and 2000 per hour overall, which is also the ceiling on new
  connections an hour. A registration no user ever connected
  (`OAuthClient.connectedAt`, set at its first code exchange; migration
  `20261210090000_oauth_client_connected_at`) is deleted after 7 days, when
  the next registration arrives. One that was connected is kept even after
  its grant is revoked, replaced or lapses, since connectors cache their
  client_id and reconnect with it. Bodies over 16 KB are
  refused unread (413 here; 400 `invalid_request` on the token and
  revocation endpoints).
- **Consent page** (`/oauth/authorize`, outside `/dashboard`, no app
  chrome): an unknown client or a redirect URI it didn't register (exact
  string match) shows "This link doesn't work". Other problems (no
  `response_type=code`, no S256 `code_challenge`, a `resource` other than
  `/api/mcp`) show the same card with a "Return to <host>" link carrying
  the OAuth error and `state`. The page never redirects to a client on its
  own: anyone can register any https redirect URI, so an automatic error
  redirect would make it an open redirector. Like every page, it can't be
  framed (`X-Frame-Options: DENY`, `frame-ancestors 'none'`). Signed out, it sends the user to `/login?next=…`
  (rebuilt with every parameter encoded, so loginAction's same-origin
  `next` check accepts it) and they return to it after logging in. It
  shows "Connect <client>?", "<client> wants to use Squirrel as you in
  <household>" (the active household, as for a token made on the Profile
  page), what it can do, the redirect URI's host ("you'll go back to …",
  which the client can't fake, since its name is self-chosen), a hint to
  switch household first when the user has several, and Allow / Deny. At
  the 10-token limit only Deny is offered, with the reason. The Server
  Action (`src/app/oauth/authorize/actions.ts`) re-validates the whole
  request from the form, takes the household from the session (the form's
  `household_id` is only compared, to catch a switch in another tab) and
  then stores a one-time code (`OAuthAuthorizationCode`: SHA-256 only,
  10 minutes, with the user, household, redirect URI, PKCE challenge and
  the user's time zone) and redirects back with `code`, `state` and `iss`
  (RFC 9207); Deny redirects with `error=access_denied`. A browser without
  JavaScript can't complete it: the redirect to another origin after a
  form post is blocked by the CSP's `form-action 'self'`.
- **Tokens** (`POST /api/oauth/token`, form-encoded, `Cache-Control:
  no-store`): `authorization_code`
  marks the code used first (`usedAt`, a compare-and-swap, so it's single
  use even under a race and a wrong verifier burns it), then checks
  client, redirect URI, expiry and PKCE, and
  re-checks that the user is still a member of the household and hasn't
  changed password since consenting. The grant is one `AgentToken` row
  (new columns `clientId`, `expiresAt`, `refreshTokenHash`,
  `previousRefreshTokenHash`, `refreshExpiresAt`), named after the client:
  a 1-hour access token in MCP-1's `sqr_` format and a `sqrr_` refresh
  token. Connecting the same client to the same household again replaces
  its earlier grant, so reconnecting doesn't eat into the 10-token limit;
  the count runs under a per-user advisory lock
  (`pg_advisory_xact_lock(hashtext(userId))`), which making a personal
  token on the Profile page takes too, so neither two racing exchanges nor
  an exchange racing a new personal token can pass it. The code remembers the grant it became
  (`agentTokenId`), and a second attempt to trade it ends that grant
  (OAuth 2.1 §4.1.3); a used code is kept until it expires and is swept.
  The loser of two exchanges racing with one code is only refused.
  `refresh_token` swaps both tokens with a compare-and-swap on the old
  refresh token; the refresh token lapses after 30 days unused. Presenting
  the refresh token from before the last rotation ends the grant (a sign
  it was copied), unless it comes within 60 seconds of that rotation (a
  client's own retry), when it's only refused. A refresh also ends the
  grant if the user has since changed password or left the household.
  Repeated parameters are refused; any `client_secret` is ignored. An
  unregistered `client_id` gets `invalid_client` (401), limited to 60 per
  10 minutes per IP. Since a hosted connector sends every user's requests
  from a few shared IPs under one client_id, the other limits aren't per
  IP alone: 10 per 10 minutes per credential (the code for
  `authorization_code`, the refresh token for `refresh_token`, each traded
  once; picked by `grant_type`, so a stray extra `code` doesn't move a
  refresh onto another key), and 3000 per 10 minutes per client and IP as a
  flood ceiling (about 18 000 active connections per connector IP at one
  refresh an hour).
- **Revocation**: Revoke on the Profile page works as for any token. The
  list shows a connector's grant under its client's name with "Connected
  app · <household> · connected <date>" (its token prefix changes every
  hour, so it isn't shown). `POST /api/oauth/revoke` (RFC 7009) lets the
  client end its own grant with either token; it answers 200 whether or
  not anything matched. Its limits are keyed like the token endpoint's, so
  a connector disconnecting many users from a few shared IPs isn't
  refused: 3000 per 10 minutes per registered client and IP, and an
  unregistered `client_id` gets `invalid_client` (401), limited to 60 per
  10 minutes per IP.
- Everything MCP-1 checks per request (membership, password change, rate
  limit, `notForAssistants`) applies unchanged, since an OAuth access token
  is an `AgentToken`; `findAgentPrincipal` also refuses one past its
  `expiresAt`. `revokeDepartingMemberAccess` ends a leaving member's
  connector grants with their tokens.
- **Not done**: Client ID Metadata Documents (the spec's newer alternative
  to registration), scopes (a grant can do what its user can, like a
  personal token).
- **Tests**: `src/lib/oauth.test.ts`, the route tests under
  `src/app/api/oauth/` and `src/app/.well-known/`,
  `src/app/oauth/authorize/actions.test.ts`, `page.test.ts` beside it (no
  automatic redirect), the OAuth cases in
  `src/app/api/mcp/route.test.ts` and `src/lib/agent-tokens.test.ts`, and
  `e2e/mcp-oauth.spec.ts` (discover, register over HTTP, consent in the
  browser, exchange, call `/api/mcp`, refresh, revoke on Profile, see 401;
  a replayed code ending its grant; Deny; an unregistered redirect URI; a
  broken request shown with a link back and no redirect, plus the
  anti-framing headers; signed out through login and back).
  The consent page is in `e2e/routes.ts` with a seeded client.

## Theming

The app supports light, dark, and system themes via **next-themes**
(`ThemeProvider attribute="class" defaultTheme={…} enableSystem` in
`src/app/layout.tsx`), which toggles a `light`/`dark` class on `<html>` and
handles the flash-of-wrong-theme problem itself (an inline script sets the
class before first paint, reading its own `localStorage` key — this is the
same technique, and it's the reason `<html>` has `suppressHydrationWarning`
and no longer hardcodes a `dark` class). **UX-51**: a browser with no stored theme follows the
system's light/dark setting (`defaultTheme` is the signed-in account's saved
theme, else `"system"`; the `User.theme` column now defaults to `system`, and
accounts made before keep the `dark` they were given). The browser chrome
colour follows the page: `layout.tsx`'s `themeColor` lists both schemes by
media query (`THEME_COLORS` in `theme-choice.ts`) for first paint, and once
hydrated `ThemeColorSync` writes the resolved theme's colour to every tag, so
a chosen theme keeps matching chrome when the system scheme flips. The toggle is `useThemeCycle()`
(`src/components/theme/use-theme-cycle.ts`), cycling light → dark → system,
used in the sidebar (desktop), the bottom nav's "More" menu (mobile; the menu
stays open on a theme tap) and, for logged-out visitors, `PublicThemeToggle`
in the legal footer beside the language toggle. Each shortcut names the
setting in use ("Theme: Dark" with the matching icon, "Language: English"),
not the next one. The Profile's Preferences section has the full choice as
segmented radio groups, Language (English / Svenska) and Appearance (Light /
Dark / System), in `PreferencesControls`; a language tap checks its segment
at once (`useOptimistic`) and dims the group until the server has answered
(M5). `e2e/ux-51.spec.ts` covers it.

Both themes share the same `body` background technique: a
`radial-gradient(circle, var(--gradient-start), var(--gradient-end))` (set
in `globals.css`'s `@layer base`), where `--gradient-start`/`--gradient-end`
are defined per-theme in `:root` (light: soft lavender-white,
`#f3ecfb` → `#fefcff`) and `.dark` (near-black purple at the brand hue,
`oklch(0.24 0.06 300)` → `oklch(0.14 0.03 300)`; UX-157 also moved `--background`,
`--card`, `--popover` and `--sidebar` to hue 300 with chroma 0.03, so the dark theme
reads as the same purple family as light, not charcoal; the browser-chrome hex
for the outer stop is `#0b0614`). Don't reintroduce a plain `bg-background` on
`body` — it would paint over the gradient with a flat color. The dark
gradient's outer stop is deliberately near-black, not literal `#000000` —
because the background uses `background-attachment: fixed`, it's recentered
on the viewport at every scroll position, so on a page taller than one
screen (the landing page, mainly) content near the top/bottom edge of a
scrolled viewport sits in the gradient's outer stop; a true black there made
`bg-card` surfaces nearly invisible. Keep both themes' outer stops
non-extreme for this reason. That `fixed` is desktop-only (a fine pointer
that hovers): on touch devices it's off because of an iOS standalone-PWA
quirk that leaves the home-indicator strip unpainted, so there the gradient
is sized to the root box, one screen tall, with the flat `--gradient-end`
behind it. UX-212 added a second layer on touch devices only that fades the
bottom half of that first screen into `--gradient-end`, so a page that
scrolls (landing, auth, legal) has no seam one screen down where the
gradient used to stop. `e2e/ux-212.mobile.spec.ts` samples the live viewport
just above and below that line on `/` and `/signup` in both themes and
both orientations (on the
`mobile` and `tablet` projects), and `ux-212.desktop.spec.ts` guards that
desktop still pins the gradient.

The light palette (`:root` in `globals.css`) isn't shadcn's generic gray
default — it carries the same violet tint as dark mode (soft
lavender-tinted neutrals, a slightly darker violet `--primary` for contrast
against a light background) so the brand reads as one consistent world in
either theme, not "dark mode with a plain light mode bolted on". When
adjusting either palette, keep them visually paired (same hue family,
inverted lightness) rather than tuning one in isolation.

The look is deliberately playful, not corporate-neutral — colorful, rounded,
a little bouncy. Keep new UI consistent with this rather than reverting to
flat grayscale:

- **Fonts**: `Nunito` (`--font-nunito`, mapped to `--font-sans`) is the body
  font; `Baloo 2` (`--font-baloo`, mapped to both `--font-heading` and
  `--font-display`) is the rounded, chunky display font for headings. Both
  are loaded via `next/font/google` in `src/app/layout.tsx`. `CardTitle` and
  `DialogTitle` already apply `font-heading` — any new heading-style text
  should use the `font-heading` (or `font-display` for large hero copy)
  utility rather than the default body font, so headings stay visually
  distinct app-wide. `Geist_Mono` (`--font-mono`) is unchanged.
- **Color**: the neutral tokens (`card`, `popover`, `secondary`, `muted`,
  `accent`, `sidebar*`) carry a subtle violet tint (`oklch(... 290)` /
  `oklch(... 300)`) instead of pure grayscale, so surfaces read as part of
  the same purple-toned world as the background gradient. `--primary`,
  `--ring`, and `--sidebar-primary` all share one vivid violet/magenta hue
  (`oklch(0.66 0.22 300)`) so buttons, focus rings, and the active sidebar
  item feel like one consistent brand color rather than three different
  accents. `--chart-1..5` are a small rainbow (pink/amber/teal/violet/green)
  for future charts. Amber is reserved for the "low stock" / warning semantic and
  shouldn't be reused as a generic accent color. Use the `warning` token
  (`bg-warning/10 text-warning`; `text-attention` for orange), never a raw
  `amber-<shade>` utility: `src/components/no-raw-palette.test.ts` fails on one. When adding new colored UI, pick from these existing tokens
  before introducing a new ad-hoc color.
- **Radius**: `--radius` is `0.9rem` (bumped up from shadcn's default
  `0.625rem`) — this is the single lever for the app's rounded, friendly
  corners on buttons/inputs/cards/dialogs/badges. Change it there, not per
  component, to keep rounding consistent.
- **Icons**: `lucide-react` is already a dependency and used throughout nav
  (`nav-items.ts`). Prefer adding a leading `lucide-react` icon to primary
  buttons and form inputs where it reinforces meaning (see
  `login-form.tsx`/`signup-form.tsx` for the input pattern: a `relative`
  wrapper, an absolutely-positioned icon at `left-2.5`, and `pl-8` on the
  `Input`). Don't add icons purely for decoration where they don't clarify
  the action.
- **Buttons/inputs**: `Button`'s default variant carries a colored shadow and
  a small lift-on-hover/press-down-on-active motion; `Input` has a 1px
  (`border`) `--input` outline, the same weight as the card rings. These are
  defined once in `src/components/ui/button.tsx` / `input.tsx` — every usage
  inherits them automatically, so don't override with one-off `shadow-none`
  or `border-2` tweaks unless a specific screen genuinely needs a heavier
  control. Disabled solid buttons (`default`, `secondary`) keep full opacity
  on a `muted` fill with `muted-foreground` text instead of fading: white at
  50% opacity over the faded primary was ~1.5:1 in the light theme.
- **Shadow and type tokens** (UX-176): `globals.css`'s `@theme` defines
  `shadow-primary`, `shadow-primary-hover`, `shadow-popover`, `shadow-raised`
  and the type scale (`text-page-title`, `text-large-title`, `text-item-title`,
  `text-card-title`, `text-body`, `text-body-lg`, `text-button`, `text-badge`,
  `text-caption`, `text-stat`, `text-hero`), matching DESIGN.md. Popups,
  floating bars and the button use them; the safe-to-spend number and the
  overview's shopping count share `text-stat` (36px).
  `src/components/design-tokens.test.ts` fails on Tailwind's `shadow-sm/md/lg`
  or a bare `text-3xl`/`text-4xl` in `src/components` (the landing letters and
  print list title are allowlisted).
- **Contrast**: every text colour holds 4.5:1 on the surfaces it's painted
  on, and field outlines (`--input`) and the focus ring hold 3:1, in both
  themes. `src/app/globals-contrast.test.ts` reads `globals.css` and fails
  `npm test` when a token change breaks a pair, naming the pair and ratio.
  Avatar initials take a per-tint ink (`--avatar-ink-1..5`, picked by
  luminance: white only on light-theme `chart-4`, a deep ink elsewhere),
  selected chips are `foreground` on `primary` at 15%, and the inventory
  group counts use plain `muted-foreground` (no `/70` fade); all are pairs
  in the test, and `e2e/avatar-contrast.spec.ts` measures the painted
  initials in the browser (UX-161).
  The status colours (`--destructive`, `--warning`, `--attention`,
  `--success`) are tuned to be text on a `--status-tint` (10% light, 20%
  dark) mix of themselves — that's how Badge, the destructive Button and
  toasts use them — not only on a plain surface. The active segmented tab
  is a ringed `card` pill lifted off the `muted` track (the `secondary`
  fill was 1.03:1 against it). The phone sticky bars (inventory search,
  shopping-list add line, the planner's week row) are solid
  `bg-background`: they only stick once the page title has collapsed
  into the opaque compact top bar, so they join it as one bar. (They were
  translucent with a blur, which on iOS left a smeared strip of the page
  showing under the top bar.) Dark
  `--primary-foreground`
  is a deep purple ink, not white: the lighter dark-theme purple can't hold
  4.5:1 with white text. Because dark `--input` is white at 35% (for the 3:1
  outline), the dark field fills in `components/ui/*` use it at small
  fractions (`bg-input/13`, hover `/20`, disabled `/35`) so fields look as
  they did at 15%; light disabled fields use `bg-input/15`.
- **Success colour**: green text and icons that mean good news (a healthy
  or balanced budget, income, done, saved, "enabled") use `text-success`,
  not `text-chart-5`. `chart-5` is the same green tuned for chart marks and
  is only 3.2:1 as text on a light card; it stays for chart bars, legend
  dots and avatar fills. The same rule covers the other chart tokens: the
  overview stat numbers use `warning` (low stock), `primary` (shopping) and
  `foreground` (total), not `chart-1/2` as text (3.5:1 and 2.9:1).
- **Toasts**: `src/components/ui/sonner.tsx` turns on Sonner's `richColors`
  and points each outcome type at the app's tokens: `toast.success` green
  (`--success`), `toast.error` red (`--destructive`), `toast.warning` amber
  (`--warning`), each as its colour on a `--status-tint` of it over the
  popover with a 30% border (mixed `in oklab`: an `oklch` mix swings the
  hue through the popover's violet, turning green blue). `toast.info` and plain `toast()` stay neutral
  (popover) — they're news, not an outcome. The variables have to be set
  inline on the Toaster, since Sonner's stylesheet sets the same ones on
  that element per theme.
  **Placement (UX-48)**: below 640 px (the BottomNav range, which the
  Toaster checks itself with `matchMedia`, since Sonner's own phone
  breakpoint is 600 px) toasts sit at the top, centred, below
  `env(safe-area-inset-top)`. The bottom edge there is the BottomNav, a
  bottom sheet's sticky footer ("Complete list", the share link's "Copy")
  and the shopping "Next up" dock, and no bottom offset clears all three,
  so a toast no longer hides a footer button or a dock row. From 640 px up
  they keep Sonner's bottom-right corner. The pure choice is
  `toastPlacement` (`src/components/ui/toast-placement.ts`). Tests:
  `toast-placement.test.ts`; `e2e/toasts-clear-controls.spec.ts` finishes a
  list with a "Didn't get it" row and asserts "Complete list" stays clear
  and clickable, and that a toast misses the dock. Under `pointer: coarse` the action ("Undo")
  button is 44 px (`globals.css`).
- **Copy-link buttons** (household invite, shopping-list share link,
  calendar feed) are one component, `CopyLinkButton`
  (`src/components/ui/copy-link-button.tsx`). It awaits
  `clipboard.writeText` and shows "Copied" only on success; a rejection
  shows an error toast telling the user to copy the selected link by hand.
  On a coarse-pointer device with `navigator.share`, a "Share" button
  opens the system share sheet.

## Access control (landing / auth pages vs. the app)

`src/proxy.ts` (Auth.js's edge middleware, run for every non-API request
except link prefetches — see the matcher there) is the single source of truth for this and should
stay that way rather than re-adding per-page redirect checks:

- **Logged out**: only `/`, `/login`, `/signup`, and `/join/[token]` are
  reachable. Anything under `/dashboard` redirects to `/login`. There is no
  other page — the app doesn't have a public marketing section beyond the
  landing page.
- **Logged in**: `/`, `/login`, and `/signup` all redirect to `/dashboard` —
  a logged-in user can never see the landing/marketing page or the auth
  forms via any navigation path (typing the URL, a stale bookmark, browser
  back, a `<Link href="/">`, etc.), since the redirect happens in middleware
  before the page renders.
- **Exception**: `/join/[token]` is reachable both logged in (shows
  `AcceptInviteForm`) and logged out (shows `JoinSignupForm`, which creates
  the account) — see "Sharing" above. It's intentionally excluded from the
  logged-in redirect rule because it's a distinct action (accept/join a
  specific household), not the generic landing/auth flow.
- `/api/*` isn't matched at all, which is what lets the token-only calendar
  feed (`/api/calendar/[token]`, see "Calendar feed") answer calendar apps
  that have no session. Anything added under `/api` must do its own auth.
- Because middleware already redirects logged-in visitors away from `/`,
  `src/app/page.tsx` does **not** duplicate that check with its own
  `auth()` call — don't re-add one there; it'd be a second session lookup
  for a redirect that can never fire.

### Dropped requests on the signed-out forms (UX-210)

A new user's first-run path (login, signup, forgot password, reset
password, join via invite, accept invite, and the no-household page's
"Create household") survives a request that never arrives (offline, a
dropped mobile connection), as the household notes do (UX-205, M8):

- Each form's action is wrapped in `guardFormAction(action,
  errors.requestFailed)` (`src/components/shared/guard-form-action.ts`).
  A rejection becomes `{ error, requestFailed: true }`, shown in the form's
  general error line ("That didn't go through. Check your connection and
  try again."), instead of reaching the root error boundary and Sentry.
  Next's redirect signal is re-thrown (`unstable_rethrow`), so a
  successful login or household creation still navigates.
- On `/login` the message sits in its own line above the button, not under
  the password, and the password isn't marked invalid: the credentials
  weren't wrong. The "Resend verification email" buttons on login, signup
  and join are guarded the same way and show their error under the button.
- The typed values survive through `useKeptFormValues` (UX-13): login's
  email, signup's name, household and email, join's name and email, the
  forgot-password email and the first household's name. Passwords clear,
  as after any failed submit.
- Wrapping the Server Action in a client function means these forms no
  longer post without JavaScript; React still replays a submit made
  before hydration.

`e2e/ux-210.spec.ts` submits `/login`, `/signup` and `/forgot-password`
offline, then logs in and signs up once back online.

The two mailed links that submit themselves on load, `/verify-email/<token>`
and `/unsubscribe/<token>`, are guarded the same way (UX-228):

- A dropped request keeps the card and shows `errors.requestFailed` as an
  alert, with a primary "Try again" that sends the same token again. While
  the retry is on its way the card reads "Verifying…" / "Unsubscribing…"
  with the button disabled. A retry that is dropped too ends on the same
  message.
- A server-side failure that may pass (`verifyEmailAction`'s `generic`
  code, the unsubscribe action's `error` status) offers the same button. On
  the verify page it no longer links to login or the dashboard for a new
  link, since the failed save leaves the old one unspent. "Link expired"
  and "Too many attempts" are unchanged.
- The redirect that signs a new user in (UX-135) is re-thrown by the guard.
- Neither page's button works without JavaScript any more, as for the forms
  above.

`e2e/ux-228.spec.ts` drops the POST on both pages, then retries with it
dropped again and with it restored.

### Public page titles and link previews (UX-64)

- Every public route has a localised `<title>` and exactly one `<h1>`. The
  root layout's title template appends " · Squirrel", so a page passes only
  its own name: "Log in · Squirrel" / "Logga in · Squirrel". The landing page
  uses an absolute title ("Squirrel: run your household like a dream team").
  Dashboard pages set none and keep the plain "Squirrel".
- Pages build their metadata through `src/lib/page-metadata.ts`
  (`buildMetadata`, `titleOnlyMetadata`), which also emits the `og:` and
  `twitter:` tags. A child's `openGraph` replaces the parent's, so every page
  that wants a preview gets the full set from that helper.
- `/`, `/join/[token]` and `/share/shopping-list/[token]` are the pages that
  get passed around, so their previews are specific: an invite is titled
  "Join {household}" with a description naming the household, and a shared
  list is titled with the list's name. A dead token gets the generic
  "Invalid invite" / "Link not found" title and no household or list name.
  The share page's lookup is rate limited, so `generateMetadata` and the page
  share one `cache()`d call.
- The preview image is `/icon-512-maskable.png`, made absolute by the root
  layout's `metadataBase` (from `APP_URL`). With `APP_URL` unset it points at
  localhost, which only matters in local dev.
- The page's `<h1>` is the card title: `CardTitle` takes `as="h1"`. The text
  for the titles with no other home is in the dictionaries' `meta` section;
  `/privacy` and `/terms` titles are localised, and so are their bodies (UX-66).
- Covered by `e2e/public-titles.spec.ts`.

### Legal pages in Swedish (UX-66)

- `/privacy` and `/terms` serve the visitor's language (account locale, then
  the `locale` cookie, then `Accept-Language`, like every other page). English
  lives in `page.tsx`, Swedish in `privacy-sv.tsx` / `terms-sv.tsx`: long
  prose a translator or lawyer reviews as one document, not dictionary
  strings. The Swedish text is a faithful translation: same sections, same
  section ids, same meaning, including the "who we are" paragraph (the owner's
  accurate wording for that is a separate follow-up). Change both languages
  together and bump `LAST_UPDATED` in both.
- The `<article>` carries `lang="en"` or `lang="sv"` to match, so a screen
  reader uses the right voice; the cookie notice's "Läs mer" lands on the
  Swedish policy.
- Each page opens with a "On this page" / "På den här sidan" jump list
  (`LegalJumpList`, `src/components/legal/legal-page.tsx`): a `nav` of
  in-page anchors, one per section, 44px tall. The privacy cookie list
  (`CookieList`) shows each `STORAGE_INVENTORY` entry's `purpose` or
  `purposeSv` and `duration` or `durationSv`.
- Human-only area: the Swedish wording needs the owner's review before merge.
- Covered by `e2e/public-pages.spec.ts`.

### Session revocation on password change (SCALE-H)

Sessions are stateless JWTs, so there's no session row to delete when a
password changes. Without extra work a stolen session cookie would survive
a password reset — exactly the moment someone is trying to lock an
intruder out. The fix is a password "version" stamped into the token:

- `User.passwordChangedAt` (nullable) is set to `now()` by both
  `resetPasswordAction` (forgot-password link) and `updatePasswordAction`
  (profile page), in the same `update` that writes the new `passwordHash`.
- At sign-in, `authorize()` (`src/lib/auth.ts`) returns it and the `jwt`
  callback (`src/lib/auth.config.ts`) stores it as `token.pwdChangedAt`
  (epoch ms, or null); the `session` callback exposes it as
  `session.user.pwdChangedAt`. The callbacks only read what `authorize()`
  handed them, so `auth.config.ts` stays Edge-safe.
- `requireHousehold()` and `requireUserId()` (`src/lib/session.ts`) compare
  it with the database on every request. `requireHousehold` gets
  `passwordChangedAt` in the same `user.findUnique` that loads the
  memberships, so it costs no extra round trip; `requireUserId` adds one
  small `select`. The rule lives in `isSessionRevoked()`
  (`src/lib/session-revocation.ts`): DB null → never changed, every token
  valid (deploying this logged nobody out); otherwise the token is revoked
  if its claim is missing/null or older than the DB value. A token for a
  user row that no longer exists is revoked too.
- `proxy.ts` can't do this check (Edge runtime, no Prisma), so it still
  sees a revoked cookie as "logged in". That's why a revoked session is
  **not** sent to `/login`: `proxy.ts` would bounce it to `/dashboard`, which
  would bounce it back, forever. It's sent to `/session-expired`
  (`src/app/session-expired/route.ts`), a Route Handler (Server Component
  renders can't write cookies) that re-runs `isSessionRevoked()` itself and
  only then calls `signOut({ redirectTo: "/login?expired=password" })`. A
  still-valid session hitting that URL is just redirected to `/dashboard`,
  so it can't be abused as a cross-site GET logout link. `/login` shows
  "You were signed out because your password was changed" for
  `?expired=password`.
- Code that serves signed-in and signed-out visitors alike can't use the
  guards, since they redirect. `/join/[token]`, `/verify-email/[token]` and
  its action, the locale/theme preference sync and `/api/auth/session` call
  `getSignedInUserId()` (`src/lib/session.ts`) instead, which applies the
  same rule and returns null, and `getUserPreferences()` checks it in its own
  query. Only four places read a bare `auth()`: `/session-expired` (which
  checks for itself), `/oauth/authorize` (whose consent card then calls
  `requireHousehold()`), and the not-found page and `/dashboard/share`, which
  only use it to pick a wording or a redirect.
- This revocation doesn't reach `PushSubscription` (Web Push, not a
  session cookie), so `resetPasswordAction` and `updatePasswordAction` also
  `deleteMany` every `PushSubscription` row for the user in the same
  transaction as the `passwordChangedAt` stamp (SEC-5). `logoutAction`
  drops just this device's subscription, on both the server (its DB row)
  and the browser (`subscription.unsubscribe()`), since only client-side
  JS knows which subscription is this device's — every logout entry point
  (the sidebar and bottom-nav menus, and the no-household page's
  `LogoutButton`) calls `src/lib/push-client.ts`'s `useLogout()` hook
  instead of `logoutAction` directly, which also exposes a `pending` flag
  so the button disables itself during the lookup. The browser side is
  cleaned up before the request is sent, so a logout that never arrives
  leaves the user signed in without this device's push subscription (UX-225). This makes logout
  require JavaScript (it no longer degrades to a plain form submit), which
  matches the rest of the sidebar/bottom-nav's other buttons (theme,
  locale) — none of them work without JS either.

### Logging out ends the session on the server (BUG-7)

`proxy.ts` answers every request it runs for with a renewed session cookie
(until BUG-8 link prefetches too), so a response to a request sent just before
a logout (a prefetch, usually) could land after it and set the cookie the
logout had just deleted. The person saw `/login`, but opening `/dashboard`
showed the household again. The order of responses can't be controlled, so
logging out now revokes that one session:

- Every sign-in stamps the token with its own `sid`
  (`src/lib/auth.config.ts`), and every renewal keeps it, so all the cookies
  one session is ever given share it. The user's other devices have ids of
  their own and stay signed in.
- Auth.js's `events.signOut` (`src/lib/auth.ts`) writes a `RevokedSession`
  row with that id, on every way out: the log out buttons, a password
  change, and Auth.js's own `/api/auth/signout`.
- The guards read that row in the query that already loads the user
  (`revocationSelect`, `src/lib/session-revocation.ts`), and
  `isSessionRevoked()` covers both reasons. A revoked cookie goes through
  `/session-expired` as above, but lands on plain `/login`, as no password
  was changed.
- `proxy.ts` can't see the table, so the restored cookie still counts as
  signed in there. Its redirect away from `/login`, `/signup` and `/` to
  `/dashboard` therefore covers page loads only, never a `POST`: it used to
  catch the login form's own Server Action, so nobody could log in from the
  page a raced logout had landed on until they reloaded it
  (`src/proxy.test.ts`).
- **Link prefetches skip `proxy.ts`** (BUG-8): its `matcher` leaves out
  requests with a `next-router-prefetch` header. `/login` prefetches its links
  with the restored cookie, and a renewed copy that landed after a fast login
  used to replace the new session, so the next page load went to `/login`
  again. Following a prefetched link sends a request of its own, which does
  get the proxy's redirects (`e2e/prefetch-redirects.spec.ts`). The fix leans
  on `partialPrefetching: true` in `next.config.ts`: with it every link
  prefetch sends that header, `<Link prefetch={true}>` included. With it off,
  such a link sends a full prefetch without the header and would bring the
  problem back (the app has none today).
- **Sessions from before this shipped** have no `sid`. The token's `jti`
  stands in on its first renewal: every request sent with that same cookie
  derives the same id, so racing requests agree. Nobody was logged out.
- If the write fails, the logout still clears the cookie and the failure is
  logged. Refusing to log out would leave someone on a shared device
  signed in for certain.
- Rows are kept until the account is deleted (cascade). `proxy.ts` can't see
  the table, so it goes on renewing a logged-out cookie for anyone who kept
  one, and deleting the row would make that cookie work again.
- An active session is still renewed for 30 days on every page load,
  navigation and Server Action, but not by a link prefetch.
- `e2e/logout-race.spec.ts` holds a response back until after the logout and
  checks all of this. Because a logout now ends the session for every
  browser holding its cookie, a spec that logs out as the shared seeded user
  calls `startOwnSession` (`e2e/session.ts`) first.

### Login rate limiting (SEC-1)

The per-email login throttle (`checkRateLimit("login:<email>")`,
`LOGIN_RATE_LIMIT` = 10 attempts / 10 minutes — see its doc comment for why
this throttles instead of locking accounts out) lives inside the
Credentials provider's `authorize` callback in `src/lib/auth.ts`, not in
`loginAction` (`src/lib/actions/auth.ts`). It used to be the other way
round, which left it bypassable: Auth.js also serves
`POST /api/auth/callback/credentials` directly (paired with
`GET /api/auth/csrf`), and that route calls `authorize` without ever going
through `loginAction`, so a script hitting it directly got unlimited
password guesses against any known email.

- `authorize` trims and lowercases the submitted email itself before using
  it as both the rate-limit key and the `prisma.user.findUnique` lookup —
  `loginAction`'s Zod schema already does this, but `authorize` is also
  reachable from that credentials callback route, which never runs through
  `loginSchema`.
- The check runs before the `user.findUnique` call and before
  `bcrypt.compare`, and regardless of whether the account exists, so a
  throttled attempt never pays either cost and an unknown email doesn't
  skip the bucket.
- On the limit tripping, `authorize` throws `RateLimitedSignin` — a
  `CredentialsSignin` subclass with `code = "rate-limited"`, the same
  pattern `EmailNotVerifiedSignin` already used for the "verify your email"
  case. `loginAction` catches it (checked before the generic `AuthError`
  branch, same as `EmailNotVerifiedSignin`) and returns its existing "Too
  many attempts. Please wait a few minutes and try again." message, so the
  user-facing behavior is unchanged from before the fix.
- `loginAction` no longer has a rate-limit check of its own: a pre-check
  there would consume a second attempt from the same bucket `authorize`
  already checks for that same sign-in, silently halving the effective
  limit. `signIn("credentials", ...)` always calls `authorize` internally,
  so one call to `loginAction` still means exactly one throttle check.

### Dependency audit findings

`npm audit` (dev included) reports only two `glob` advisories under Sentry
that have no fix Sentry accepts yet (see DEPS-24 below). The earlier
Prisma-owned findings (`mysql2`, `deepmerge-ts` via `@prisma/config`,
tracked as SEC-12) cleared with Prisma's patched releases, and DEPS-2
cleared the transitive
`fast-uri` and `source-map-js` findings with `npm audit fix`. One finding
used to need a pin: `@vercel/cli-config` 0.4.0 (under `@vercel/functions` >
`@vercel/oidc`) pinned `zod` to 4.1.11, so `package.json` had an
`overrides` entry making it use the app's `zod`. DEPS-17 dropped that
override with the `@vercel/functions` 4.0.0 upgrade: it brings
`@vercel/oidc` 6 and `@vercel/cli-config` 0.5.1, which asks for
`zod ^4.6.6` and so dedupes onto the app's copy unaided. 4.0.0's only
breaking change is a Node 22 minimum (the app pins Node 24);
`attachDatabasePool`'s signature and behaviour are unchanged, and its new
optional peers (`ws`, `@aws-sdk/credential-provider-web-identity`) are only
used by subpaths the app doesn't import, so neither is installed. Re-run the
audit on dependency bumps: it was still clean after DEPS-9's grouped
patch/minor bumps (`next` 16.4.6, `@playwright/test` 1.65.1, `@sentry/nextjs`
11.12.0 and others) and DEPS-11's (`@sentry/nextjs` 11.17.0, `lucide-react`
1.79.0, `resend` 6.39.0, `vitest` 5.1.1, `axe-core` 4.14.1, `knip` 6.48.0)
and DEPS-12's (`@sentry/nextjs` 11.20.0, `lucide-react` 1.82.0, `resend`
6.41.0, `@vercel/functions` 3.12.0, `vitest` 5.1.2 and five patch bumps),
none of which was a security fix. `next-auth` is still
`5.0.0-beta.32`; there is no stable v5, so watch its advisories through MAINT-12's Dependabot config.
DEPS-14 cleared a critical `cross-spawn` advisory (GHSA-ghv9-86vm-4v8m,
command injection on Windows when spawning batch files, fixed in 7.1.0)
that turned CI's audit step red on every PR. Every dependent (`execa` under
`@vercel/oidc` and `shadcn`, `eslint`, `foreground-child` under
`@prisma/dev`) already accepts `^7`, so `npm update cross-spawn` moved the
lockfile to 7.1.2 with no `overrides` entry. `npm audit fix` would also have
cleared it, but it also bumped `typescript-eslint` (8.70 to 8.74) and the
`minimatch` under it a major (10 to 11), so a targeted update is the
smaller diff.
DEPS-16 cleared a low `minimatch` advisory (GHSA-3924-r96c-gp9w, a proto
key bypassing cache-key weighting in its shared matcher cache, fixed in
11.0.10) in the 11.0.9 copies under `@sentry/nextjs` > `glob@14` and, in
the dev tree, `shadcn` > `@ts-morph/common`. Both declare `^11`, so
`npm update minimatch` moved both to 11.0.12 in the lockfile alone, with no
`overrides` entry. The 3.x copy under ESLint and the 10.2.6 copy under
`typescript-eslint` aren't in this advisory's range and were left alone.
The full `npm audit` (dev included) still flags that 10.2.6 copy for two
moderate advisories (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4); clearing
them takes a `typescript-eslint` bump, it's lint-time only and never
ships, and it stays below CI's `--audit-level=high`.
DEPS-18 cleared a critical `vite` advisory (GHSA-p4f5-76q4-ffq7, remote
code execution through a network-exposed dev server, vite 8.3.0–8.3.6)
that turned CI's audit step red on every PR. vite is in the shipped tree
only as an auto-installed peer of `@sentry/cloudflare` (under
`@sentry/nextjs`, which accepts `^8.0.0`) and in the dev tree under
`vitest` and `vite-tsconfig-paths`; Squirrel never runs its dev server.
Every dependent accepts 8.x, so `npm update vite` moved the single copy
from 8.3.5 to 8.4.4 in the lockfile alone, with no `overrides` entry. The
only other lockfile moves are what 8.4.4's own ranges require (`rolldown`
1.5 and its platform bindings, `@oxc-project/types`, `postcss` 8.5.35 and
its `source-map-js` 1.3.0). `npm audit --omit=dev` is left with one
moderate `semver` ReDoS (GHSA-rfgr-cjwv-66j6) in the copy under `sharp`,
below CI's `--audit-level=high`; DEPS-19's `next` bump clears it.
DEPS-19 landed every minor and patch bump `npm outdated` showed in
December 2026: `next` and `eslint-config-next` 16.5.3, `@sentry/nextjs`
11.28.0, `@base-ui/react` 1.10.0, `lucide-react` 1.94.0, `resend` 6.50.0,
`shadcn` 4.24.1, `knip` 6.57.0, `@playwright/test` 1.66.1,
`tw-animate-css` 1.5.0, `@vercel/functions` 4.0.5, `barcode-detector`
3.2.6, `@modelcontextprotocol/sdk` 1.32.3, and the `@types/react` and
`@types/node` patches. `next` 16.5 takes `sharp` ^0.35.6, whose `semver`
^7.8.6 clears GHSA-rfgr-cjwv-66j6, so `npm audit --omit=dev` is clean. A
lockfile-only `npm audit fix` then moved `typescript-eslint` 8.70 to 8.76
(and the `minimatch` under it from 10.2.6 to 11.0.19) and the dev-tree
`semver` copies, which clears the two lint-time `minimatch` advisories
DEPS-16 left, so the full `npm audit` is clean too. What `npm outdated`
still lists is held back on purpose: ESLint 10, TypeScript 7, `@types/node`
26 (Node is pinned to 24), `prisma` 8 (a different product, held on 7 by
DEPS-23, see "Releases & What's new"), and `next-auth`'s `latest` tag,
which points at v4. Two Sentry 11.27 changes to know about: the browser SDK
catches global errors with `addEventListener` instead of patching
`window.onerror` (the app never touched `window.onerror`, so nothing
changes in code), and the proxy span is now named after the route
(`middleware GET /dashboard/[x]`), so an alert in Sentry that matches the
plain `middleware GET` name has to be renamed there. Playwright 1.66 asks
for a newer Chromium build than the web sandbox ships, so the DEPS-4
`executablePath` fallback moved from `playwright.config.ts` to
`e2e/chromium-fallback.ts`, which both `playwright.config.ts` and the
design-audit `playwright.audit.config.ts` import. The audit sweep had no
fallback before and would have failed to launch a browser after this bump.
DEPS-20 cleared a high `mysql2` advisory (GHSA-f763-mv98-7rv9, SQL injection
through `?` placeholders when the MySQL server runs in
`NO_BACKSLASH_ESCAPES` mode, fixed in 3.25.0) that turned CI's audit step red
on every PR. Squirrel was never exposed: it runs on Postgres, and `mysql2` is
only there because the Prisma CLI loads it for `prisma studio` against a
MySQL database. `prisma` 7.10.1, the latest 7.x, pins `mysql2` to exactly
3.24.4, so a lockfile update can't move it and npm's own suggestion is a
downgrade to Prisma 6. `package.json` therefore has an `overrides` entry
giving `prisma` `mysql2 ^3.25.0`, which resolves to 3.27.0. The only other
lockfile moves are what that release's own ranges require (`sql-escaper`
1.10.5, and `named-placeholders` dropped). Remove the override once the
installed `prisma` asks for `mysql2` 3.25.0 or newer by itself.
`npm audit --omit=dev` is clean again.
DEPS-21 cleared a low `hono` advisory (GHSA-fchq-xxfc-3c5m, the AWS Lambda
adapters trust the `Host` header, fixed in 4.13.26) in the copy under
`@modelcontextprotocol/sdk`, and a moderate `postcss-selector-parser` one
(GHSA-67xj-gfww-g738, quadratic selector parsing, 7.0.0–7.1.7) in the
dev-only copy under `shadcn`. Squirrel doesn't deploy through those Lambda
adapters, and both sat below CI's `--audit-level=high`. Both parents' ranges
accept the fix, so `npm update hono postcss-selector-parser` moved them to
4.13.28 and 7.2.1 in the lockfile alone, with no `overrides` entry; the only
other move is `cssesc`, dropped because nothing needs it any more. The full
`npm audit` (dev included) is clean.
DEPS-22 landed the next round of minor and patch bumps: `@sentry/nextjs`
11.29.0, `lucide-react` 1.96.0, `resend` 6.51.2, `@vercel/functions` 4.0.8
and `knip` 6.58.0. None is a security fix and none needed a code change; the
other lockfile moves are those packages' own dependencies. `npm outdated` is
back to the held-back list under DEPS-19. One Sentry 11.29 change to know
about: when a coding agent runs the build or the server soon after
`@sentry/nextjs` is added to `package.json`, the SDK can print a `[sentry]`
hint to stderr recommending its setup checklist (tracing and logs on). It's
only log output, and Squirrel keeps both off on purpose, so ignore it.
DEPS-24 cleared a high `js-yaml` advisory (GHSA-2xrw-5p2q-h55j, uncontrolled
resource consumption, 4.0.0–4.3.2) in the dev-only copy under `eslint` >
`@eslint/eslintrc`, and three moderate `minimatch` denial-of-service ones
(GHSA-p9q2-3w37-w9wr, GHSA-69rp-mmxg-f33g, GHSA-x3pc-7mcg-p4r2, fixed by
11.0.25) in the 11.x copies under `shadcn`, `typescript-eslint` and, in the
shipped tree, `@sentry/nextjs` > `glob`. Every parent's range accepts the
fix, so `npm update js-yaml minimatch` moved them to 4.3.3 and 11.0.33 in
the lockfile alone, with no `overrides` entry; the only other moves are
`minimatch`'s own `brace-expansion` (5.1.6) and
`@isaacs/nonrecursive-glob-match` (1.1.15).
What stays is `glob` 14.0.9 (GHSA-ph72-6qx5-m2gq moderate,
GHSA-w4g8-mp59-hhc3 low), which npm also counts against the four Sentry
packages above it (`bundler-plugins`, `cloudflare`, `node`, `nextjs`), so
the audit says five moderate. The fixes are only in `glob` 15, and
`@sentry/bundler-plugins` asks for `^14.0.6`, still so in 11.30.0. Don't
force it: npm's own suggestion is a downgrade to Sentry 10. The risk is
small: the plugin runs at build time, only globs our own build output for
source maps, and never sets `includeChildMatches`, which the moderate one
needs. Both sit below CI's `--audit-level=high`. Re-check when Sentry moves
to `glob` 15.

## Navigation & responsive layout

Nav sections (Overview, Inventory, Shopping list, Meal planning, Budget,
Household, Profile) are defined once in `src/components/dashboard/nav-items.ts`
(icon + href + a `NavKey`, e.g. `"overview"` — **not** a label string; the
label comes from `dict.nav[key]`, see "Internationalization") and consumed
by both layouts below — add a section there, not in the sidebar/bottom-nav
components directly.

- **Desktop (`sm` and up)**: `src/components/dashboard/sidebar.tsx` renders a
  left sidebar with an icon + label per section, the `HouseholdSwitcher` at
  the top, and (bottom to top) the sidebar-collapse toggle, log out, the
  theme toggle, the language toggle, and the notification bell pinned to the
  bottom (see "Notification center" below). Expanded by default; a toggle
  collapses it to an icon-only rail (`w-16` vs `w-56`). The expanded/collapsed
  state is written to the `sidebar_expanded` cookie (`SIDEBAR_COOKIE` in
  `nav-items.ts`) on toggle and read server-side in
  `src/app/dashboard/layout.tsx` so the initial render matches — no
  client-side flash.
- **Skip link and landmarks (UX-164, WCAG 2.4.1)**: the dashboard layout's
  first focusable element is an `sr-only focus:not-sr-only` "Skip to content"
  link (`dict.nav.skipToContent`) to `#main-content`, so a keyboard user
  passes the sidebar's ~16 stops in one Tab. `main` has `tabIndex={-1}` so
  the link moves focus there. The login, signup, forgot-password,
  reset-password, verify-email, join, unsubscribe and no-household pages put
  their content in a `<main>` rather than a plain `div`. Covered by
  `navigation.desktop.spec.ts` and `public.spec.ts`.
- **No scrollbars on touch screens**: `globals.css` sets
  `scrollbar-width: none` (and hides `::-webkit-scrollbar`) on every element
  under `(hover: none) and (pointer: coarse)`, so on a phone or the installed
  PWA, `main`, dialogs and lists scroll without the iOS indicator. Mouse and
  trackpad devices keep their scrollbars. Covered by `touch-scrollbars.spec.ts`.
- **Mobile (below `sm`)**: `src/components/dashboard/bottom-nav.tsx` renders a
  fixed bottom bar with 5 icons: Overview, Inventory, Shopping list, Budget,
  and a "More" dropdown menu holding Meal planning, Household, Profile, the
  language toggle, the theme toggle, the notification bell (as a nested
  submenu — see "Notification center" below), and log out
  (`overflowMobileNavItems`/`primaryMobileNavItems` in `nav-items.ts`). Meal
  planning and Household are in the overflow rather than the primary bar
  because they see lower daily use than inventory/shopping/budget. The
  dashboard `<main>` gets extra bottom padding (`pb-24 sm:pb-8`) so content
  isn't hidden behind the fixed bar.
- On mobile the sidebar is hidden entirely; the `HouseholdSwitcher` instead
  appears in a slim header above the page content (`sm:hidden`), since it
  isn't part of the bottom bar. There is no standalone "+" in the header
  or sidebar: "Create household" is the last item of the switcher's
  dropdown, below a separator, on phone and desktop (UX-46; it used to be
  a bare "+" that read as "add an item" on every page).
  UX-158: with one household the phone header renders no switcher (it
  cost ~90 px above every page's title and offered only "Current" and
  "Create household"), so it shrinks to the status-bar clearance
  (`data-solo-household` in `layout.tsx`) and the page title is the first
  text in `main`. "Create household" is then an item of the bottom bar's
  More menu (`bottom-nav-more-menu.tsx`, reusing `CreateHouseholdDialog`).
  With several households the phone header stays (it is the only way to
  switch) but is one slim row, about 52 px: the "Household" label is
  screen-reader only there and the trigger is a 44 px target showing the
  current name; the compact title bar covers it when it appears. The
  desktop sidebar keeps its switcher and label either way.
  A long household name (the field allows 60 characters) is clamped (two
  lines on a phone, one on desktop) with the full name in its `title` and in
  the dropdown: the trigger `Button` overrides its base `shrink-0
  whitespace-nowrap`, so the chevron stays on screen at 412 and 1280
  px (UX-47, `e2e/ux-47.spec.ts`).
- **One icon treatment (UX-52)**: all five bottom-bar tabs sit on a 28 px
  tile, so their labels share one baseline. Overview and "More" use a neutral
  tile (primary-tinted while active); the others keep their section hue
  (`NAV_ICON_TILE_CLASSES`) active or not, and `PageTitle` draws a short bar
  in the same hue under the large title of the section's own page (`navItemForPath`,
  `NAV_ACCENT_BAR_CLASSES`), so the colour marks the page you're on. Covered by
  `e2e/navigation.mobile.spec.ts`. The bar is drawn only
  for the primary tabs (Inventory, Shopping list, Meal planning), whose hues
  are unique; the palette's four hues are shared in pairs by the eight
  sections, so the More-menu pages get no bar rather than one that reads as
  another section (UX-167, `navAccentColor`, `nav-items.test.ts`).
- **Where you are (UX-27)**: the current page is marked in both layouts
  (`aria-current="page"` plus the active fill). On a phone, What's new,
  Year in review (Squirrel Wrapped) and the notification centre belong to
  the "More" menu, so while one is open
  "More" is the highlighted tab (`isMoreMenuActive` in `nav-items.ts`). The
  bottom bar's labels and the notification badge are 12 px (`text-xs`),
  the M9 exception written into DESIGN.md.
  The bell's own count badge (`size-4.5`), the inventory quick-add bar's
  labels and the bar chart's axis labels are `text-xs` too (UX-163), and
  `src/components/tiny-text.test.ts` fails on any `text-[Npx]` under 12. The collapsed sidebar's
  icon-only controls carry an `aria-label` and a hover/focus Tooltip
  (`components/ui/tooltip.tsx`, Base UI) instead of a `title`, which touch
  never shows; the footer's What's new and notification bell are marked
  active on their own pages like the section links.
  **Icon-only buttons everywhere (UX-41d)**: `Button` (`components/ui/button.tsx`)
  wraps itself in that Tooltip whenever its size is `icon*` and it has a
  string `aria-label`, showing the same text, so the hint and the accessible
  name come from one prop and cannot drift. `tooltip={false}` opts out. The
  popup opens on hover and keyboard focus only (Base UI ignores touch), so phones are unchanged. Covered
  by `e2e/icon-button-tooltips.desktop.spec.ts`.
- **In between (640 px wide and up, but a tablet or a phone in landscape;
  UX-7)**: these get the desktop shell, so it has to hold at 810×1080 and
  863×393 too. The content column next to the sidebar is `min-w-0`, so a
  wide row wraps instead of widening the page. The sidebar is `h-dvh`, and
  the whole aside scrolls at every height while the nav list takes its
  natural height, instead of the nav getting a sliver of inner scroll
  between the household switcher and the footer. The footer rows are
  `sticky bottom-0` where they fit, and scroll with the rest on a short
  screen (the `short:` variant, `max-height: 500px`, defined in
  `globals.css`). Until GAP-35 only `short:` screens scrolled the aside;
  the calendar's tenth section made the nav list too tall for a 720 px
  laptop as well. The aside pads
  `env(safe-area-inset-left)` (content-box, so `w-56`/`w-16` stay the
  content width) and its footer the bottom inset; `main` pads the right
  inset, and the left one on phones where there's no sidebar. The
  inventory page pins itself to the viewport with an inner-scrolling
  table only under `roomy:` (`lg` wide and at least 600 px tall), where
  that leaves room for more than a row; elsewhere the document scrolls and
  the table header scrolls away with it (the table is wider than the
  column there and keeps its own horizontal scroll, which a sticky header
  can't see past). Its header row stays stacked until the page itself is
  90rem wide (UX-188).
  Back-links (`← All shopping lists`, the item catalog's) are
  `inline-flex whitespace-nowrap`, so the arrow stays on the label's line.
- **Home (UX-26, UX-HOME-1..4)**: the first tab is called Home ("Hem"),
  with lucide's `House` icon, in the sidebar, bottom bar and command
  palette ("Go to Home"); the route stays `/dashboard` and the nav key stays
  `overview`. The page (`src/app/dashboard/page.tsx`) answers "what needs
  me now?" in about one phone screen: the greeting, today's date as the
  subtitle (locale-formatted in the user's time zone, server-rendered;
  the heading block is `text-balance`, so a long greeting never strands
  the name on its own line), and three cards. Home has **no primary
  action**: it is a summary that hands off to the feature pages, so
  nothing on it takes the solid `primary` fill or floats in
  `PrimaryAction`. On a phone the cards stack Today, Shopping & pantry,
  Safe to spend; from `lg` Today takes the left column and the other two
  the right. "Add to list" (`src/components/dashboard/home-add-to-list.tsx`)
  is a small outline button in the Shopping & pantry card's header
  (`CardAction`), beside the list it fills. It opens the shopping list's
  own quick-add dialog (`ShoppingItemFormDialog` in create mode, lazily
  loaded, with only the strings it reads, `ShoppingItemFormDialogDict`) in
  place for the list Home adds to; with no active list it isn't shown,
  since the card's "Start a list" row is the next step. The tinted rows
  with an "Add N" button (the pantry's out/low warning, Today's "Missing
  …") wrap: their text keeps at least 11rem and the button drops to its
  own line, right-aligned, rather than squeezing a long (Swedish) line
  into a narrow column. Everything is data the page already loaded or
  existing actions; no schema change.
  **Safe to spend (UX-HOME-4)**: two equal tiles
  (`src/components/dashboard/safe-to-spend-tiles.tsx`), "You" (the same
  number Personal Budget shows, `loadPersonalBudgetPosition`) and
  "Household" (`loadHouseholdSafeToSpend`), each a link to its budget,
  coloured by status with a status word and icon ("On track",
  `CircleCheck`; "Tight", `TriangleAlert`; "Over", `CircleAlert`). With no
  personal categories the "You" tile is a one-row "Set up" link to
  Personal budget; with no household categories the Household tile is
  left out and the remaining tile takes the card's full width.
  Each amount sizes itself to its tile (a container-query `clamp`, at most
  `text-2xl`, at least `text-base`), so a long figure with its currency
  ("−36 692,00 kr" in a half-width tile on a 375 px phone) stays on one
  line instead of wrapping mid-word (`e2e/safe-to-spend-tile-fit.spec.ts`).
  A balance with another member shows under the tiles as the budget pages'
  `HouseholdDebtsList` (what you owe or are owed, unpaid bills, Settle up).
  The card always shows, since the "You" tile is either a number or the
  personal budget's one call to action. The breakdown, projection and month's shared share live on
  Personal budget only.
  **Setup (UX-69, UX-HOME-4)**: the "Get set up" card
  (`src/components/dashboard/getting-started.tsx`) shows in full, above
  the cards, while at most two steps are done (`SETUP_FULL_CARD_MAX_DONE`);
  after that it is a one-line strip below them: a progress ring
  (`progressbar`), "N of 5 set up" and "Next: <step>", the whole strip a
  link to that step (its chevron is hidden on phones, where the room
  beside the X goes to the "Next" line). In the full card every step is a row with a chevron
  and a 14 px description;
  open ones come first, finished (or skipped) ones stay below as ticked
  rows (title only), all under an "N of M done" `progressbar`. The steps are
  household, pantry, shopping list, "Plan this week's meals" (done once the
  household has any meal plan entry) and household budget. There is no
  personal-budget step: the "You" tile's "Set up" is that feature's one
  call to action. When the last step is done the card gives way to a
  one-off "You're all set" mascot moment
  (`src/components/dashboard/getting-started-all-set.tsx`, entrance
  animation `motion-safe:` only), which records the per-browser,
  per-household cookie `getting_started_done_<householdId>` (1 year, via
  `markGettingStartedCelebratedAction`, listed in `cookie-inventory.ts`)
  so it never shows again; it stays until closed or navigated away from.
  Its `X` ("Hide the setup card", on the card and the strip) hides it for
  good via
  `dismissGettingStartedAction` (`src/lib/actions/household.ts`), a
  per-browser, per-household cookie (`getting_started_dismissed_<householdId>`,
  1 year, read by `src/lib/getting-started-dismiss.ts`, listed in
  `cookie-inventory.ts`), the same mechanism as the household step's "Skip
  this step" (full card only). Every step is still reachable from the
  navigation, so hiding loses nothing. Covered by `e2e/overview.spec.ts`
  and `e2e/home.spec.ts`.
- **Opt-in sample data (UX-136)**: a household with no inventory, shopping
  lists, recipes, meal plan entries or tasks sees a "Not sure where to
  start?" card on Home (`src/components/dashboard/sample-data-card.tsx`,
  last on the page, outline button so the page keeps one primary) with
  "Try with sample data". `seedSampleDataAction`
  (`src/lib/actions/sample-data.ts`) then inserts, in one transaction and in
  the viewer's language (`dashboard.sampleData.content` in both
  dictionaries): six pantry items (one low, one out, one expiring), one
  default shopping list of three items, three recipes whose ingredients link
  to the pantry rows, four dinners in a single planner week (from today when
  four days of the week remain, otherwise next week) and three tasks (two
  repeating, one dated). It refuses when the household already has any of
  those kinds of data. Everything seeded carries one batch id in a nullable
  `sample` text column (migration `sample_data_tag`, on `InventoryItem`,
  `ShoppingList`, `ShoppingListItem`, `Recipe`, `MealPlan`, `MealPlanEntry`
  and `HouseholdTask`; null for everything a person makes). While any tagged
  row exists the card turns into "You're looking at sample data" with
  "Clear sample data" (`clearSampleDataAction`), which opens a confirm dialog
  first (`clear-sample-data-button.tsx`, the shared `ConfirmDialog`) saying
  that sample rows the person has edited or completed go too and that it
  can't be undone, then deletes by that column
  alone, scoped to the session household, children first. A sample list or
  week plan that has since gained a row of the person's own is kept and
  untagged instead of deleted; a pre-existing empty `MealPlan` for the week
  is reused, never tagged, and keeps existing when cleared. What the card
  shows is decided by `loadSampleDataState` (`src/lib/sample-data-state.ts`);
  the rows are built by the pure `buildSampleData` (`src/lib/sample-data.ts`).
  Covered by `src/lib/sample-data.test.ts`,
  `src/lib/actions/sample-data.test.ts` and `e2e/sample-data.spec.ts`. The
  landing page's "example data" claim is not restored by this item.
- **Home "Today" card (UX-70, UX-HOME-3)**: the first card on Home
  (`src/components/dashboard/today-block.tsx`, fed by
  `src/app/dashboard/page.tsx`). It holds, in order:
  - **Tonight**: the household's `DINNER` plan entries for today's UTC
    date (planner dates are UTC midnights), by recipe or free-text name,
    as the hero line in the heading face, with "N portions" for a single
    planned recipe. "Start cooking" (outline) opens the recipe's cook mode
    when a planned recipe has steps, through
    `/dashboard/meal-planning?tab=recipes&recipe=<id>&cook=1` (`COOK_PARAM`;
    `RecipeManager` opens that recipe's cook dialog on arrival and strips
    the param). With nothing planned it reads "Nothing planned yet." with
    "Plan dinner" to the planner. No "planned by" line: plan entries don't
    record who planned them. Note the two clocks: Home's date subtitle is
    today in the user's time zone, while "Tonight" is today's UTC date (the
    planner's convention), so for a few hours around midnight (evenings west
    of UTC, early mornings east of it) the subtitle and Tonight can name
    different days. The planner's UTC dates are deliberate and unchanged.
  - **Missing ingredients**: what tonight's recipes need that the pantry
    hasn't got, from the planner's own calculation
    (`loadMissingIngredients`, narrowed to `DINNER` by its optional
    `mealType`), minus what is already pending on the list Home adds to
    (by inventory item, else by name): "Missing coriander and lime" (a
    locale list, three names at most, then "N more") with "Add N", which
    submits those rows to `addMissingIngredientsToShoppingListAction`
    (a new dated list when there is no active one) and toasts with "Open
    list".
  - **Leftovers**: up to three prep batches with portions left, soonest
    eat-by first ("3 of 4 portions left · Eat by Mon 2 Nov"), each a link
    to the Prep tab (formerly Home's separate Meal prep card).
  - **Tasks**: the open tasks assigned to you plus the unassigned ones
    (another member's are left out), yours first, oldest first within each
    group, up to 5, then a "N more tasks" link to `/dashboard/tasks`.
    Unassigned ones carry an "Anyone" hint. Each has a checkbox
    (44 px target on phones) that calls `toggleTaskCompletedAction`
    optimistically: it shows ticked at once and stays in place, struck
    through, so nothing moves under the thumb (also after the save
    revalidates the page and the server list drops it: the block keeps
    ticked rows locally, at their old place); a failed save puts it back
    with a toast, and the "Done" toast offers Undo. A recurring task counts
    as open again once its interval has passed (`isTaskOpen`). No initials:
    the card only lists your own and unassigned tasks.
  The household safe to spend moved to the Safe to spend card and the
  expiring count to Shopping & pantry's "Use soon". Covered by
  `e2e/overview-today.spec.ts`, `e2e/home.spec.ts` and
  `src/lib/household-safe-to-spend.test.ts`.
- **Public pages (UX-28)**: the token-link pages (join, shared shopping
  list, reset password, verify email, unsubscribe) show every invalid or
  finished state in one `StatusCard` (`src/components/auth/status-card.tsx`):
  brand mark, tinted icon, title, message and a 44 px recovery link.
  `/reset-password/<token>` checks the link first
  (`getUsablePasswordResetEmail`, `src/lib/reset-token.ts`) and shows
  "Link expired" with a link to `/forgot-password` rather than the form;
  `resetPasswordAction` still validates on submit. The live form carries the
  account email as a hidden `autocomplete="username"` input (UX-67) so
  password managers update the right login. The privacy page lists
  cookies as a definition list per entry (a table clipped "Purpose" to a few
  characters on phones). The legal body is set in `foreground` and served in
  the visitor's language (UX-66, below); "Terms of service" and "Privacy
  policy" are sentence case; signup's button reads "Create your household" like its title; the
  landing hero tightens its padding in `max-height: 500px` (landscape
  phones) so "Get started free" stays on screen. Covered by
  `e2e/public-pages.spec.ts`.
- **Landing page (UX-58, fridge-door redesign)**: `src/app/page.tsx`
  leads with the product, framed as a fridge door. The hero greets
  "Dear household," in handwriting (Caveat, loaded only here through
  `src/components/landing/handwriting.ts`) over "Take everything off the
  fridge.", with "fridge" in `primary` on a honey underline. Beside it
  (below it on a phone) `FridgeDoor` (`src/components/landing/fridge-door.tsx`)
  draws the door: the brand spelled in bobbing letter magnets with the
  BrandBadge as a magnet, then `PhonePreview`
  (`src/components/landing/phone-preview.tsx`, the tokens-drawn shopping
  list in a phone frame, one `role="img"` with a descriptive label) hanging
  first so it's in the first screen at any size, flanked from `sm` by a taco
  note and a budget note, then a ruled shopping list, a "Bins out — WHOSE
  TURN??" sticky note and a receipt. The notes are the household's own
  scribbles (`landing.fridge`, written per language rather than
  translated) and pure decoration: each is `aria-hidden` and nothing on the
  door but the phone is announced. They're paper in both themes: the
  `note-*` tokens (and the `night-*` ones below) hold one value in light
  and dark, and only the door's `fridge`/`fridge-handle` enamel changes;
  every ink/ground pair is in `globals-contrast.test.ts`. A deep purple
  "night" band then re-homes three notes beside the feature that replaces
  each (shopping list → shopping lists, the bins note → chores, the
  receipt → budgets); the other three features (pantry, meals, scanning)
  are pinned cards under "Also on the door, now in your pocket", so every
  part of the app is still named. "How it works" follows unchanged, and the
  closing call to action is a yellow sticky note ("Note to self: Get the
  household in order."). Motion (the magnets' bob, notes straightening on
  hover) runs only under `motion-safe`. The copy claims only what's true: no
  "example data" (a new household starts empty; sample data is an opt-in on
  the overview, UX-136) and no "less than a minute" (signup waits on email
  verification). Covered by `e2e/landing.spec.ts` (the preview at least 40%
  on screen without scrolling, every feature named, the headline and the
  notes hidden from screen readers, the three re-homed notes, the sticky
  note leading to sign-up, the Swedish preview and headline).
  UX-173: from `lg` the hero's text column is top-aligned (`lg:items-start`)
  rather than centred against the tall fridge door, so at 1280x720 "Get
  started free" sits inside the first screen (it was at ~y 885);
  `landing.spec.ts` asserts the button's bottom edge is within 720 px on
  `desktop`.
- **AI band on the landing page**: between the feature cards and "How it
  works", a tinted `primary` panel tells non-technical visitors that
  Squirrel works with their AI assistant (the MCP server above): "Just ask
  — Works with your AI assistant.", what it can do in plain words (Claude,
  ChatGPT or another assistant; pantry, list, dinner, chores, spending, as
  you, in your household), three connect steps that match the Profile's
  "AI assistants" card and the consent page (open Profile → AI assistants,
  add the link as a connector, sign in and Allow; disconnect any time),
  and the word "MCP" only in one footnote for the technically minded.
  Beside it from `lg` (under it on a phone) `AssistantChat`
  (`src/components/landing/assistant-chat.tsx`) draws an example chat in
  the app's tokens, one `role="img"` with a descriptive label like
  `PhonePreview`. Copy is in `landing.ai`. Covered by `e2e/landing.spec.ts`
  (the heading, the chat's label, the three steps, the footnote, no
  horizontal overflow).
- **404 and invalid-link titles (UX-65)**: `src/app/not-found.tsx` is a
  Server Component that checks the session. A logged-out visitor gets the
  `StatusCard` (brand mark, compass icon, "Page not found") with a "Go to
  Squirrel" link to `/`; a signed-in user keeps the in-app card with "Back
  to dashboard". Copy is in the `notFound` dictionary section. The failed
  states of `/verify-email/<token>` and `/unsubscribe/<token>` are titled
  by outcome ("Link expired" and "Link not valid") instead of the page's
  label. On `/verify-email/<token>` the title follows the cause (UX-142):
  `verifyEmailAction` returns a `code` (`invalid`, `rateLimited`,
  `generic`) next to `error`, and the client takes the title and message
  from the `auth.verifyEmail` dictionary by code, so a rate-limited
  visitor sees "Too many attempts" with a "try again later" message, not
  "Link expired". Covered by `e2e/public-pages.spec.ts` and
  `e2e/item-catalog.spec.ts` (signed-in 404).
- **Signup to first login (UX-61)**: after `/signup` submits, the card is
  titled "Check your inbox" and names the address (or "Account created"
  when the verification email failed to send, with the red warning kept),
  not "Create your household". `SignupForm` renders the whole card so its
  title can follow the step. A good `/verify-email/<token>` link ends on
  "Email verified" with a primary "Log in" button (a signed-in visitor gets
  "Go to dashboard" instead). `verifyEmailAction` returns the account's
  `email`, and `resetPasswordAction` redirects to
  `/login?reset=success&email=…`; `/login` reads `?email=` and pre-fills
  the field (`loginPath()` in `src/lib/login-path.ts` builds the URL). The
  signup card's "Log in" link carries the address too. Covered by
  `e2e/ux-61.spec.ts`.
- **The "account created" view (UX-195)**: the confirmation that replaces
  the form after `/signup` and after `/join/<token>` (`SignupForm`,
  `JoinSignupForm`) ends in a stand-alone "Log in", which is a
  `StatusCardLink` (44 px, M3) to `loginPath(email)` in both, so the
  address just typed is already in the login form (M4). When the first
  verification email failed to send, the red warning icon and the
  "couldn't send … try resending it below" text show only until "Resend
  verification email" has answered: after that the view shows the mail
  icon and the resend's message alone, never both. Covered by
  `e2e/ux-195.spec.ts` (`en` and `sv`). Submitting the form and pressing
  Resend are each a server round trip (the sign-up's bcrypt hash and
  transaction, then the failed send), so the spec waits up to 20 s for
  each answer, not Playwright's 5 s default: a nightly `mobile` run in
  `sv` once ran past the default on both tries right after the join
  form's submit (MAINT-134).
- **Signing in from the verification link (UX-135).** ⚠️ Auth. A visitor
  with no session who opens `/verify-email/<token>` is signed in by it and
  lands on `/dashboard?welcome=1`, where `WelcomeToast` shows "Welcome to
  Squirrel, {name}" once and drops the flag from the address (no new
  cookie). `verifyEmailAction` does the usual checks (rate limit, unknown,
  used, expired, already verified, all unchanged) and then calls
  `signIn("verification-link", …)`. That second Credentials provider in
  `src/lib/auth.ts` takes the raw token as its credential: it must be
  unused, unexpired and belong to a still-unverified account, and it is
  spent in one transaction (`redeemEmailVerificationToken` in
  `src/lib/email-verification.ts`, shared with the plain verify path), so
  a replay gets nothing. It has its own per-token rate limit because Auth.js
  also exposes it at `POST /api/auth/callback/verification-link`. A
  visitor who is already signed in (the dashboard banner's link) keeps the
  plain verify, with no session swap. An expired, used or unknown token
  behaves as before. Covered by `e2e/verify-link-sign-in.spec.ts` and the
  unit tests in `src/lib/auth.test.ts` and `src/lib/actions/auth.test.ts`.
- `src/app/dashboard/layout.tsx` is the one place that calls
  `getDictionary()`/`getLocale()` for the whole dashboard shell and passes
  `dict`/`locale` down into `Sidebar`, `BottomNav`, and `HouseholdSwitcher`;
  individual dashboard pages fetch their own `dict` for their own content
  (see "Internationalization" on why each Server Component fetches
  independently rather than prop-drilling from one root call).

- **Phone keyboards (DESIGN.md M4)**: every `type="number"` input also sets
  `inputMode`: `decimal` for money and fractional quantities (`step="any"`
  or a cent step), `numeric` for whole counts (portions, servings, calories,
  day-of-month). The last text, number or password field of a form carries
  `enterKeyHint` (`go` for auth and password forms, `done` for dialogs and
  settings forms), so the phone's Enter key submits instead of showing a
  bare return key. Textareas and date inputs are left alone (Enter is a
  newline, dates use the native picker). Auth and profile fields already
  carry `autoComplete` (`email`, `current-password`, `new-password`,
  `name`, `tel`). Covered by `e2e/input-keyboards.spec.ts`.
- **Large titles and a thumb-zone primary action (UX-40, DESIGN.md M2,
  M7)**: every dashboard page sets its H1 through `PageTitle`
  (`src/components/dashboard/page-title.tsx`). On a phone it starts large
  (30 px) and scrolls away with the page; once it has gone above `main`
  (an `IntersectionObserver`, phone shell only), a compact copy is
  portalled over the top bar's household switcher (or, for a
  single-household user whose bar is empty, over the top of the page,
  with its own bottom rule, UX-158) (the empty
  `COMPACT_TITLE_SLOT_ID` slot in `layout.tsx`), so the title stays on
  screen without a second bar. While it is up, `PageTitle` measures how far
  the bar reaches into `main` and sets it as `--compact-title-overlap` on
  `main`; the phone sticky bars (the planner's week bar, the inventory
  search, the shopping list's add bar) stick at
  `top-[var(--compact-title-overlap,0px)]` instead of `top-0`, so they sit
  below the compact title rather than underneath it (they were all but
  hidden for single-household users, worst in the iOS PWA where the bar
  also carries the safe-area inset). Tapping it ("Back to top") moves focus to
  the H1 and scrolls `main` to the top, which brings the switcher back.
  It fades in via `@starting-style`, with no transition and an instant
  scroll under `prefers-reduced-motion`, and is only in the DOM while
  collapsed. The page's primary action is wrapped in `PrimaryAction`
  (`src/components/dashboard/primary-action.tsx`): on a phone it floats
  bottom right, 0.75rem above the bottom bar and the safe area, as a
  48 px pill (a long label wraps within the pill at 200% text; above 150 %
  it is the icon alone, UX-160); from
  `sm` it stays in the header where it was. The first-visit cookie notice
  (a slim strip on phones, UX-57: the dashboard reserves its height via
  `--cookie-notice-h`, so the button rides above it, and public pages pad
  the body by `--cookie-notice-space`, which is not published over
  `/dashboard` (the shell scrolls inside itself, so the document must not
  grow); both are set by `CookieNotice` and removed on dismissal, covered by `cookie-notice-room.mobile.spec.ts`, which also holds the message to under three line-heights with 44 px "Läs mer" and dismiss targets: the link's hit area comes from inline vertical padding, not `touch-target`, so it doesn't stretch its line, UX-148)
  still shares the bottom edge, so e2e specs that tap a primary action on
  a phone call `dismissCookieNotice` first, and `expectTargetsApart`
  doesn't pair the floating button with the content scrolling under it.
  Used for
  "Add item" (inventory), "Add task", "New list" (shopping lists), "Add
  transaction" (household budget) and "Invite member"; secondary actions
  (the inventory ⋯ menu, "Register receipt") stay in the header. `main`
  adds 4.5rem to its bottom padding while it `has-[[data-primary-action]]`,
  so the last row scrolls out from under the button. Pages without a
  page-level primary action (meal planning, personal budget, profile, …)
  only get the large title, and so does the shopping list detail page,
  whose bottom slot belongs to shopping mode's Next up dock (UX-37), so it
  has no floating button. Covered by `e2e/large-title.spec.ts`.
- **Wide lists on phones (UX-139, DESIGN.md "Spacing, radius and
  layout")**: below `sm`, every list, card and card-like panel on a
  dashboard page reaches to 6px from each screen edge instead of sitting
  in `main`'s 16px gutter, which gives each row ~20px more for names.
  Headings, labels and running text stay on the gutter. The `list-bleed`
  utility (`src/app/globals.css`) sets negative side margins of
  `max(6px, inset) - max(16px, inset)`, so a landscape notch's safe area
  still wins. A rule in the same file gives it to every top-level `Card`
  inside the dashboard's `main` (`data-app-main`), except nested cards,
  `w-full` cards and grid cells. Lists, hand-built panels, card grids and
  the list-shaped loading skeletons carry the class themselves.
  `e2e/ux-139.spec.ts` checks the edges on the shopping list, inventory
  and budget, and that two stat tiles in one row don't overlap.
- **One primary action per view (UX-24, DESIGN.md Hierarchy)**: only the
  page's main call to action is a solid `default` Button. Profile's four
  save buttons (display name, Swish number, email, password) are `secondary`
  until their form differs from what is saved (`useFormDirty`,
  `src/components/shared/use-form-dirty.ts`); after a failed save that kept
  what was typed they stay solid. On Household, "Invite member"
  is the primary; "Add note" and "Turn on calendar feed" are `secondary`,
  and the role badge is `secondary` for the owner and `outline` for members.
  Each possible-duplicates group's "Merge" is `secondary`.
  UX-153: the Tasks "Everyone / Mine" switch is a `Tabs` track; the household
  budget setup card's "Add income" is `secondary`; the personal budget's
  "Add transaction" is `outline` and inline (it doesn't float) while there
  are no personal categories (UX-178), so the starter-set card's "Add N
  categories" is the one solid button then. `e2e/one-primary-action.spec.ts` counts the
  `bg-primary` buttons on Tasks and both budget pages.
- **Back closes dialogs (UX-11, DESIGN.md M7)**: every `Dialog`
  (`src/components/ui/dialog.tsx`, so `ConfirmDialog` and every sheet
  too) pushes a same-URL history entry while it's open, so Android's back
  button, a back swipe or the browser's back closes the sheet instead of
  leaving the page and losing the form. Closing it from the UI (X,
  Cancel, Escape, a submit) calls `history.back()` when its entry is still
  the current one, so no extra back step is left behind. The mechanics
  are in `src/components/ui/dialog-history.ts`: one `popstate`
  listener, added before the router's own (the root layout renders
  `DialogHistoryListener` so the module loads with every page), keeps the stack of open dialogs (a back closes only
  the top one), stops Next.js's router from seeing a pop that stays on the
  same URL, keeps its marker through the router's same-URL state
  replaces, and steps forward again if the app navigated (e.g. the merge
  dialog's `router.replace`) before its own `back()` landed. A dialog
  whose owner refuses to close (one that stays open while saving) gets a
  fresh entry. A dialog that opens while another's own `back()` is still on
  its way (a sheet handing over to its confirm) waits for that back to land
  before pushing its entry; pushing sooner made the back land below both
  entries and the repairing `forward()` pop the new dialog (MAINT-23).
  When the app *pushed* a page before the back landed (the command palette
  closes, then `router.push`es the command's page), the closed dialog's
  entry is still there between the page and the new one, and one
  `forward()` only reaches it: the palette closed and the app stayed where
  it was. So the repair steps forward once more from that entry, and the
  back counts as pending (new dialogs wait, `<html>` stays marked) until
  the repair has landed (MAINT-103). Normally the back lands some 15 ms
  after it is called and the router pushes about 100 ms after Enter, so
  this only showed on a loaded machine; `command-palette.spec.ts` holds
  the palette's `back()` until the router's push to get that order every
  time. Once the app has navigated under a pending back, its further
  `pushState`/`replaceState` calls wait until the repair has landed and
  are applied there, and the router, already on that page, isn't handed
  the pop: the tasks page strips the palette's `?add=1` with a
  `router.replace` right away, and on a loaded machine that replace came
  mid-repair, rewrote the entry under the palette and left the repair to
  land on, and the router to restore, the `?add=1` entry (MAINT-113;
  the spec also holds the repair's first `forward()` until that replace).
  The router isn't handed the repair's last pop even when nothing was
  held: it never saw the back, so it's still on that page, and its
  restore pre-empts the navigation in flight. The tasks page's strip only
  writes the URL once the server answers, so a repair landing while that
  request was out had the restore discard it and the page stayed on
  `?add=1` (MAINT-118; the spec holds the repair's last `forward()` until
  the strip's request is sent and slows its answer).
  If no popstate of the back or its repair arrives for 1 s after a write
  is held, the back is given up on: the held writes are applied where the
  browser is and later ones go straight through, so a lost popstate can't
  freeze the URL for the rest of the session.
  `DialogHeader` has `pr-10` so a long title stays clear of
  the close button. Covered by `e2e/back-closes-dialogs.spec.ts` and
  `dialog-history.test.ts`.
- **Back restores the scroll position (UX-193, DESIGN.md M7)**: Back or
  Forward to a dashboard page lands where the reader left it, within a
  pixel, not at the top. The browser can't do this here: on a phone only
  `main` scrolls, which no browser restores, and on a desktop Back first
  commits the route's `loading.tsx` skeleton, a screen tall, so the
  restored document offset is clamped to the top and nothing scrolls
  again when the page streams in (measured on Profile, but every
  dashboard page has the shell and a skeleton, so it is fixed for all of
  them). `ScrollRestoration` (`src/components/dashboard/scroll-restoration.tsx`,
  rendered once in the dashboard layout) drives
  `src/components/dashboard/scroll-memory.ts`: the offset of whichever
  scrolls (`main` or the document) is written to the current entry's
  `history.state` under `__squirrelScroll`, next to Next's router state,
  once a scroll has been still for 150 ms and again on any click (a link
  may be about to push the next entry). It is per history entry, lives
  only in the tab's session history, and is not a cookie or web storage,
  so it is not in the storage inventory. The router rewrites the entry's
  state on every commit, so the key is registered with
  `keepHistoryStateKey` and `dialog-history.ts`'s `replaceState` wrapper
  carries it over on same-URL replaces, as it does its own marker (one
  wrapper, installed before the router's patch, so the router's stays
  outermost for `expectRouterPatched`).
  When React commits another page (pathname or search changed; a
  dialog's entry closing or a hash change is left alone) and its entry
  remembers an offset, which only an entry the reader came back to does
  (a link pushes a fresh one), the offset is put back once the skeleton
  (`data-page-skeleton` on `PageSkeleton` and the dashboard's
  `loading.tsx`) is gone and the content is tall enough, retrying as
  content streams in. That covers both ways Back arrives: React renders
  a page the router still has cached inside the router's own `popstate`
  listener, and one it has to fetch commits later, skeleton first. It
  stops when the offset is reached, when the reader scrolls, taps or
  presses a key, or after 15 s. Scrolls that aren't the reader's (the
  browser's own attempt between a Back and its commit, the skeleton
  clamping while the restore waits) aren't remembered, and the offset is
  read from whichever scrolls, since on a phone the document fires
  scroll events too while staying at 0. `ScrollToHash` stands down on
  such a page. Not restored: the first page of a load (a reload is left
  to the browser, which on a phone restores nothing), and state the page
  itself forgets, so Back to Profile shows its "About Squirrel"
  disclosure closed again and a position at the very bottom lands that
  much higher. Covered by `e2e/ux-193.spec.ts` (Profile, with and
  without a hash, cached and fetched again behind a held skeleton),
  `scroll-memory.test.ts` and `dialog-history.test.ts`. The spec opens
  the About disclosure only once React owns its summary and the router
  has patched history: clicked straight after `gotoRevealed`, the
  `<details>` was found closed again in the hash variants and the What's
  new link never showed (MAINT-104, fixed in #1456; 240/240 with
  `--repeat-each=30` on both projects). `ux-76.spec.ts` and
  `notifications-empty-state.spec.ts` wait the same way before they open
  Profile's Danger zone.
- **Bottom sheets stay reachable (UX-12, DESIGN.md M2)**: on phones
  `DialogFooter` is `sticky bottom-0`, so Save stays in the thumb zone in
  a long form (the recipe form, add/edit item, receipts) instead of
  scrolling out of view, and it swaps the translucent desktop strip for
  opaque `bg-popover` so scrolled content doesn't show through. The
  sheet itself rides above the keyboard two ways: Android gets
  `viewport.interactiveWidget: "resizes-content"` in
  `src/app/layout.tsx` (the layout viewport shrinks above the keyboard),
  and iOS — which ignores that key — gets `useKeyboardInset`
  (`src/components/ui/keyboard-inset.ts`), which writes the
  `visualViewport` gap to `--kb-inset` while a dialog is open and
  `DialogContent` lifts its `bottom` by it. Gaps under 150px read as
  closed (animation transients, rounding, browser toolbars — never a
  keyboard), and window `resize`/`orientationchange`/`focusout` recompute
  the value so a missed keyboard-close event self-heals instead of leaving
  the sheet lifted. Lifting alone left the field being typed in hidden on
  iOS, so two more pieces keep it visible. The sheet's max height is
  `min(85dvh, --kb-visible − safe-area top − 1rem)`, where `--kb-visible`
  is the visual viewport's height while the keyboard is up (unset, so
  `100dvh`, otherwise): iOS keeps `dvh` at full height behind the
  keyboard, so a lifted sheet still 85dvh tall pushed its top (and the
  field) off the screen, and the visible height, not `100dvh − inset`,
  also holds when iOS pans the view down. From `sm` up the centred modal
  keeps plain `85dvh`. And when the keyboard opens or grows (its height
  without the pan offset, so a pinch-zoom pan never counts), or focus
  moves to another field while it's up, the focused field inside the
  dialog is scrolled back into view, since iOS scrolled for it against
  the sheet as it was before the lift. The reveal waits for the sheet's
  max-height transition to finish (capped at 500ms) and scrolls the body
  by hand (`revealScrollDelta`), keeping the field above the sticky,
  opaque footer instead of under it. The footer's stick offset negates
  its full-bleed negative margin (`position: sticky` constrains the margin
  box), so the footer sits exactly at the sheet bottom instead of that
  margin above it.
  Covered by `e2e/sheet-keyboard.mobile.spec.ts`,
  `e2e/sheet-footer.mobile.spec.ts` and `keyboard-inset.test.ts`.
- **Native-grade bottom sheets (UX-34, DESIGN.md M2/M7)**: every `Dialog`
  is a Base UI **Drawer** (`src/components/ui/dialog.tsx`; Drawer is
  Dialog plus gestures, sharing its Title/Description/Close, focus trap and
  dismissal), so Base UI's own pointer handling does the work instead of a
  hand-written one:
  - **Drag to dismiss** on phones: the sheet follows a touch drag from the
    grabber pill, the header or anywhere in its body once the body is
    scrolled to the top. A flick (velocity) or a pull past half the sheet
    dismisses; anything less springs back. Pulling up past the top
    rubber-bands. The backdrop fades with the drag. A dismissing drag
    closes through `onOpenChange` like the X does, so the UX-11 history
    entry goes with it. From `sm` the centred modal doesn't drag
    (`data-base-ui-swipe-ignore`). The X, Escape and back still close.
  - **Snap points for long forms**: `<Dialog longForm>` (the recipe form,
    add/edit inventory item) gets half and full snap points on phones. It
    opens full; a drag down rests at half (to peek at the page behind) and
    a further drag dismisses. At half, the sticky footer is lifted by the
    snap offset (`--drawer-snap-point-offset`, copied to an inheriting `--sheet-snap-offset` since Base UI registers its own with `inherits: false`), so Save stays on screen.
    From half, the grabber button steps it back up to full.
  - **Full screen**: on phones any sheet, long form or not, can be swiped
    up to cover the whole screen (`data-full-screen` on the popup: height
    `100dvh` minus the keyboard inset, no top corners, the status-bar inset
    as top padding). `DialogContent` reads the swipe from its own touch
    events, since Base UI only drags a sheet down: a swipe up of at least
    48 px that scrolled nothing goes full screen. A sheet whose body
    scrolls keeps scrolling under a swipe up, and goes full screen once
    it's at the end of the body or from the grabber, which never scrolls.
    The same goes for any scroller under the finger (a long textarea, a
    chip row): only a swipe that moved none of them counts, a mostly
    sideways drag never does, and touches from anything portalled out of
    the sheet (a Select's list, a nested sheet) are ignored.
    From full screen, a swipe down from the top of the body steps back to
    the normal sheet. A flick or long drag that Base UI would dismiss on is
    cancelled in `Dialog`'s `onOpenChange` (reason `swipe`) and steps back
    too, so the sheet goes down one size at a time and a second swipe
    closes it. A drag that would settle a long form at half goes to the
    normal sheet instead. The X, Escape, back and an outside tap still
    close straight from full screen. The grabber of every phone sheet is a
    button ("Expand sheet" / "Collapse sheet") that steps through every
    size a drag reaches, as iOS's grabber does for VoiceOver (M7): a long
    form goes half → normal → full screen → half, any other sheet normal ↔
    full screen. Covered by `e2e/sheet-full-screen.mobile.spec.ts`.
  - **Background scale-down**: `SheetIndent`
    (`src/components/ui/sheet-indent.tsx`, wrapping the page in the root
    layout) shrinks the page to 94%, drops it below the status bar and
    rounds its top corners over a black ground while any sheet is open,
    growing back as the sheet is dragged down. Phones only. The wrapper has
    no transform at rest, so it never becomes the fixed bottom bar's
    containing block.
  - **Focus without the keyboard**: a touch open focuses the sheet itself
    (screen readers read its title; the first swipe or Tab reaches the
    first field), so the on-screen keyboard doesn't pop over the sheet
    before it's read. A mouse or keyboard open focuses the first field, or
    the field the dialog's `initialFocus` names. An open with no pointer of
    its own (a menu item, a handle) counts as touch on a coarse-pointer
    device (`sheet-focus.ts`).
  - The sheet is a grabber row above a scrolling body
    (`data-slot="dialog-body"`), the only scroller in the dialog.
  - Under `prefers-reduced-motion` the sheet jumps to rest instead of
    animating and the page behind doesn't scale.

  Covered by `e2e/native-sheets.spec.ts` and `sheet-focus.test.ts`. The
  spec's `touchDrag` stamps CDP timestamps on its touch events so a
  flick's release velocity (Base UI dismisses at >= 0.5 px/ms) doesn't
  depend on how loaded the machine is.
  Every test that measures or probes the sheet first waits for its
  open animation to finish (`getAnimations()` on the dialog): the sheet
  is visible, and `data-expanded`, from its first frame, about 200px
  below where it rests, and climbs there over the 150ms open. The
  grabber hit-area test read the grabber mid-slide and probed after the
  sheet had settled more than the hit area's 16px of slack higher, so
  the probe landed on the body on a loaded runner (MAINT-135, reproduced
  by slowing animations to 0.2× over CDP).

### Command palette (UX-41a)

`src/components/dashboard/command-palette.tsx`, mounted once in the
dashboard layout. `Ctrl+K` / `⌘K` toggles it; there is no button, and it is
never the only way to anything (every command is also a nav link or a page
button). It is the shared `Dialog` holding a combobox input over a listbox
(`aria-activedescendant`, focus stays in the input), so Escape, the focus
trap and the X work like every other dialog.

- Commands are static (`command-palette-commands.ts`): quick actions first
  ("Add task", "Add to shopping list"), then "Go to <section>" for each
  `navItems` entry. Labels come from `dict.commandPalette` and `dict.nav`.
- Typing filters: every word must appear in the label, any order, case
  insensitive. Up/Down move the highlight (wrapping), Enter runs it, a
  click runs it. The count is announced in a live region; no match shows
  "No matching commands."
- "Go to" commands navigate. The two quick actions navigate with `?add=1`:
  on `/dashboard/tasks` the create `TaskFormDialog` opens, and
  `/dashboard/shopping-list?add=1` redirects to the active list the
  household is filling (the default "Next shop" first) where
  `SmartAddBar` takes focus. Both strip the param afterwards. With no
  active list the shopping command lands on the overview.
- It stores nothing in the browser (`cookie-inventory.ts` unchanged).

#### Household search (UX-41b)

From two characters on, the palette also searches the household. After a
250 ms pause in typing it calls `searchHouseholdAction(query)`
(`src/lib/actions/search.ts`), and the hits show under the matching
commands in groups: Inventory, Recipes, Shopping lists, Tasks and Budget
categories (at most five each, name contains the text, case insensitive,
empty groups left out). Hits and commands are one list of options, so the
arrows, Enter, the click and the live count work the same on both.

- The action calls `requireHousehold()` and scopes all five queries by that
  household; the client sends only the text. The text is Zod-validated
  (trimmed, 2 to 80 characters); anything else, or a non-string, is an empty
  search. It is rate limited to 120 a minute per user (`search:<userId>`);
  past that the palette says "Too many searches." and keeps the commands.
  Archived shopping lists are not searched.
- A hit opens its row: an inventory item and a shopping list their own page,
  a recipe the Recipes tab searched down to it (`?tab=recipes&recipe=<id>`),
  a budget category Transactions filtered to it, and a task the task list
  (tasks have no page of their own). Links are built in
  `src/lib/household-search.ts`.
- A reply for an older query is dropped, and a failed search silently
  leaves the commands. "No matching commands." waits for the answer.

Covered by `e2e/command-palette.spec.ts`,
`command-palette-commands.test.ts` and `src/lib/actions/search.test.ts`
(tenancy scoping, validation, rate limit).

### Single-key list shortcuts (UX-41c)

`src/components/dashboard/keyboard-shortcuts.tsx`, mounted once in the
dashboard layout beside the palette. On the shopping list pages, Inventory
and Tasks (`isShortcutPath`), for people at a keyboard:

| Key | Does |
| --- | --- |
| `n` | New: clicks the page's add button (Tasks, Inventory) or focuses the shopping list's add field |
| `/` | Focuses the page's search field (Inventory; Shopping and Tasks have none, so nothing happens) |
| `j` / `k` | Highlights the next / previous row (an inset ring, no wrapping; the first press lands on the first row) |
| `x` | Ticks the highlighted row: a task done, a shopping item bought, an inventory row selected |
| `?` | Opens the "Keyboard shortcuts" overlay listing these |

- The page owns the meaning of each key by marking its controls:
  `data-shortcut="new"`, `data-shortcut="search"` and `data-shortcut-row`
  (the row's first checkbox is what `x` clicks). The component knows no
  feature, and an unmarked or hidden control is skipped.
- Ignored while typing in a text field, combobox or editable element, with a
  modifier held (Ctrl+K stays the palette), with any dialog, alert dialog,
  menu or listbox visible (a page left behind stays in the document,
  hidden, under Cache Components, so a hidden one doesn't count), and on a touch-first device (`(hover: hover) and
  (pointer: fine)` must match). Held-key repeats are ignored.
- Never the only way to anything (M7): each key has a visible button, field
  or checkbox. No mobile UI, and nothing is stored in the browser
  (`cookie-inventory.ts` unchanged).
- Strings are in `dict.shortcuts` (en and sv). The key logic is in
  `keyboard-shortcuts-logic.ts`.

Covered by `e2e/keyboard-shortcuts.desktop.spec.ts` and
`keyboard-shortcuts-logic.test.ts`.

The shortcut listener lives in the dashboard layout and a page's checkboxes
in the page's own client component, and the two hydrate separately: the
highlight can appear before the row's `onChange` is attached, and an `x`
that clicks the checkbox then flips only the native input (MAINT-90, the
shopping spec). The spec therefore waits for `expectHydrated` on the
highlighted row's checkbox before pressing `x`. `expectHydrated` waits for
the hydration to be committed, not only rendered: React sets an element's
`__reactProps$…` key while it renders a hydration, and the shopping page
hydrates as its own Suspense boundary (its `loading.tsx`) in slices, so
on a loaded run the key was there while the boundary was still
uncommitted and React dropped the click (MAINT-120, reproduced at 8×
CPU throttling). The helper also requires the element's fiber to be
mounted by the same test React's event system uses
(`getNearestMountedFiber`: no uncommitted ancestor still flagged
Placement or Hydrating, and a path up to the HostRoot).


## Releases & What's new

Every change reaches `master` through a pull request, and every release
bumps the app's version and adds a user-facing note. Nobody edits the
version or the notes by hand.

- **Release train.** Feature PRs target `next`, the default branch, and
  are squash-merged there without releasing. To ship, a `release/<date>`
  branch is cut from `next` (the autopilot reviewer's daily run, or the
  **Cut release** workflow) and merged into `master` through one release
  PR, with a merge commit. That PR is the only place the e2e suite runs on
  GitHub, so a day's PRs share one browser run instead of one each (plus
  a re-run every time a branch was brought up to date with `master`, the
  previous flow that used up the Actions minutes in October 2026).
  `release.yml` reads the shipped PRs from the merge commit's second
  parent (`scripts/release.ts train-prs`, which picks the "(#N)" out of
  each squash commit's subject, and asks GitHub by SHA for any commit
  without one, failing the run if it can't), takes the biggest bump among their titles
  and joins their release notes, oldest first, into one entry. A PR with
  no Swedish note would contribute its English one to the Swedish text,
  which is why the preview check now requires both (below). Then it
  merges `master` back into `next`. When `next` moved on meanwhile, that
  merge commit is the new tip of `next`, so it carries no `[skip ci]`: the
  next release branch is cut at it, and the marker on a PR's head commit
  stops every `pull_request` workflow (CI and the preview) from running
  on that PR. A hotfix PR straight into `master`
  still releases on its own, as below.
- **CI tiers** (`.github/workflows/ci.yml`): PRs into `next` run lint,
  typecheck, unit tests and build; PRs into `master` swap the build for
  the e2e jobs. Those run the `desktop`, `mobile`, `landscape` and
  `tablet` projects split across three runners (`--shard`, each with its
  own Postgres and build), since one runner took 32 minutes for the
  tests while the build is about one. The required `End-to-end
  (Playwright)` check is a small job that passes only when all three
  shards did, so the rulesets don't name shards. The `iphone` (WebKit)
  project isn't in the release gate: `.github/workflows/e2e-nightly.yml`
  runs the whole suite with WebKit on `next` at 02:17 UTC (and by hand
  from the Actions tab), and the autopilot reviewer reads its latest
  result before shipping. Draft PRs skip e2e. Docs-only
  PRs (`*.md`, `docs/`, `.claude/`, `.agents/`) skip both, and a skipped
  job counts as passing for the required checks. A new push cancels the
  PR's running workflow, and nothing runs on push, since every commit
  reaching `next` or `master` was already checked on its PR. The
  Playwright browsers and `.next/cache` are cached between runs.
- **Migration drift and tooling pins** (MAINT-12). A `Migration drift`
  job in `ci.yml` (same code-changed condition as the fast job, not a
  required check) starts a Postgres service, runs `prisma validate` and
  `prisma migrate deploy`, then `prisma migrate diff
  --from-config-datasource --to-schema prisma/schema.prisma --exit-code`.
  Any difference between what the migrations build and `schema.prisma`
  fails it, which catches a schema edit committed without its migration.
  Node is pinned to 24, the active LTS (DEPS-15; Node 22 leaves
  maintenance on 2027-04-30). `.nvmrc` (`24`) is what every
  `actions/setup-node` step reads through `node-version-file`;
  `package.json` `engines.node` is `24.x`, so Vercel builds and serves on
  the same major CI tests on instead of picking whatever `>=` allows, and
  `@types/node` is `^24`. The Vercel project's own Node.js Version
  setting (Project → Settings → Build and Deployment) is the owner's to
  set to 24.x to match (DEPLOYMENT.md, "Migrations"), so the dashboard
  and `engines` don't disagree.
  Moving to the next LTS touches those four places together, plus the
  dependabot comment below. `.github/dependabot.yml` opens
  weekly `chore(deps)` PRs for npm and GitHub Actions, minor and patch
  bumps grouped, majors separate. It skips `@types/node` majors (they
  follow the Node pin), ESLint majors until `eslint-config-next`'s
  plugins support ESLint 10 (MAINT-12), and any TypeScript `>=6.1.0`,
  which is past `typescript-eslint`'s upper bound (it accepts
  `>=4.8.4 <6.1.0`) and would fail `npm ci`. TypeScript itself is pinned
  `~6.0.3` in `package.json` for the same reason (DEPS-13): `^6` would
  admit a 6.1. Both follow that bound and widen when it moves.
  It also skips majors of `prisma`, `@prisma/client` and
  `@prisma/adapter-pg`, which stay on 7 (DEPS-23); their 7.x minors and
  patches still arrive in the grouped PR. `prisma` 8.0.1 became npm's
  `latest` on 2026-12-22 while the other two still had 7.10.1 as theirs,
  and it's a different product rather than a drop-in major: its CLI has
  no `generate`, `validate` or `migrate` (it has `contract`, `db` and
  `migration`), which `postinstall`, `ci.yml` and production's
  `migrate deploy` (`scripts/vercel-build.mjs`) all need, and its client
  is a new set of packages (`@prisma/orm-postgres` and others). The
  `^7.10.1` ranges in `package.json` already keep 8 out of an ordinary
  install or `npm update`; only a PR that rewrites them could bring it
  in, so don't run `npm install prisma@latest`. The ignores cover version
  updates only: Dependabot can still open a security PR for a major, and
  one that moves Prisma to 8 is to be closed, not merged. Prisma's
  [security policy](https://github.com/prisma/orm/blob/HEAD/SECURITY.md)
  supports the latest 7.x release "until eighteen months after release
  8.0 was published". Release 8.0 starts at 8.0.1 (there is no 8.0.0), so
  that is until about 2028-06-22, and the move to 8 (every model,
  migration and query) has to be its own project before then.
  `@types/bcryptjs` is gone:
  `bcryptjs` 3 ships its own types.
  The fast CI job also runs `npm audit --omit=dev --audit-level=high`:
  only what ships, and only high or critical advisories, so the moderate
  advisories that wait on upstream (today `glob`'s under Sentry, DEPS-24)
  don't turn every PR red. It runs through
  `node scripts/audit.ts`, which reads `npm audit --json` and fails on any
  such advisory except those in `src/lib/audit-allowlist.ts` (DEPS-10).
  An entry there is for a high advisory with no patched release to move
  to, so neither `npm audit fix` nor an `overrides` pin clears it. Each
  names the GHSA id, why shipping with it is safe, and an expiry date
  (about three months out) from which CI fails on it again. The first,
  picomatch's ReDoS (GHSA-fc5q-39xc-vjpf), was deleted once npm audit
  stopped reporting it, so the list is empty for now. The script also
  prints entries whose advisory is gone, to be deleted. Effect's
  `Schema.TemplateLiteral` ReDoS (GHSA-7589-6fvf-x4pw, effect ≤3.22.0)
  did have a patched release, so it's cleared by an `overrides` entry
  instead: `@prisma/config` pins effect 3.20.0 exactly and Prisma 7.10.1
  is the last 7.x release, so the override lifts effect to `^3.22.5`
  under it. Drop it once a Prisma release depends on a patched effect.
  Then
  `npm run knip`, configured in `knip.jsonc`, fails on files nothing
  imports, on unused or unlisted dependencies, and on exports, types and
  duplicate exports no other file imports. Its framework plugins
  find the entry points; the config adds the two they miss
  (`e2e/auth.setup.ts`, matched by a Playwright regex, and
  `prisma7.config.ts`) and ignores `@prisma/client` (imported only by the
  gitignored generated client) and `server-only` (resolved by Next.js).
  The export and type checks came later (MAINT-92): the first run found
  about 120 exports and types nothing else imported, cleaned up one
  feature at a time, so a symbol used only in its own file isn't
  exported and one used nowhere is deleted. `npm run check` runs knip
  alongside lint, typecheck and tests.

- **PR title = release type.** Titles follow Conventional Commits
  (`type(scope)!: description`). `feat` → minor, `fix`/`perf`/`revert` →
  patch, any type with `!` → major. `refactor`, `docs`, `test`, `ci`,
  `chore`, `build` and `style` merge without a release. PRs are
  squash-merged into `next`, so the title is also the commit message
  there, which is how the release train finds each PR again.
- **PR body = release note.** `.github/pull_request_template.md` has a
  "Release note" section with `### English` and `### Svenska` headings. An
  empty English note falls back to the title's description. An empty
  Swedish note is stored as `null` and the app shows the English one.
  Neither should happen any more: a releasing (`feat`/`fix`/`perf`) PR
  fails the Release preview check until both sections are written
  (`missingReleaseNotes`), because v0.77.0 shipped an English paragraph
  in its Swedish note from a PR that wrote neither. That paragraph was
  translated in `releases.json` afterwards, the one hand edit to the
  notes.
  Each note runs to the next heading or `---` rule, so the attribution
  footer after a PR body's closing `---` never ships as part of the
  Swedish note (BUG-4).
- **Before merge**: `.github/workflows/release-preview.yml` fails the check
  on an invalid title and keeps one PR comment up to date with the exact
  note users will see: on a PR into `next`, the bump it adds to the next
  release; on the release PR, every PR it ships with the version and the
  combined note (its own title isn't checked); on a hotfix, its version.
- **After merge** into `master`: `.github/workflows/release.yml` runs
  `scripts/release.ts apply` on the latest `master`. That bumps
  `package.json`/`package-lock.json`, prepends an entry to
  `src/lib/release-notes/releases.json`, commits
  `chore(release): vX.Y.Z [skip ci]`, tags `vX.Y.Z` and creates a GitHub
  Release. The bump happens after merge, not inside the PR, because
  bumping in each PR would make every pair of open PRs conflict on the
  version line. Concurrent merges retry from the newest `master` instead
  of using a concurrency group, which would cancel queued runs.
- **While GitHub Actions was paused** (`ci_gate: local`, 2026-09-26 to
  2026-10-04, see AUTOPILOT.md) `release.yml` couldn't run, so each
  releasing PR ran the same `scripts/release.ts apply` itself as its last
  commit before merge. Those versions have no git tag or GitHub Release
  yet; BACKLOG.md's INFRA-6 lists them for a backfill. v0.39.9 to
  v0.42.0 (#81, #92, #91, #94) were merged before that stopgap existed
  and were cut together in #93 alongside its own v0.42.1. Actions came
  back while the stopgap was still in force, so #135, #134 and #140 were
  each released twice: an in-PR version (v0.47.5, v0.47.7, v0.48.3)
  and a workflow one (v0.47.6, v0.47.8, v0.48.4). Only the workflow
  versions are tagged, and the in-PR ones aren't backfilled, since that
  would publish a second Release for the same PR. Releases are back to
  after-merge only. The stopgap was used once more, 2026-10-12 to
  2026-10-13, when the Actions minutes ran out (v0.58.0 to v0.61.0, also
  in INFRA-6). Making the repository public ended it: public
  repositories get GitHub's standard runners free.
- The pure logic (title parsing, bump, note extraction) lives in
  `src/lib/release-notes/release-calc.ts` with tests. It has no imports
  because `scripts/release.ts` runs it under Node's built-in type stripping
  without `npm ci`, which is also why `tsconfig.json` sets
  `allowImportingTsExtensions`.

**In the app**: `releases.json` is bundled into the build, so the notes
always match the deployed code with no DB table or GitHub API call.
`src/lib/release-notes/index.ts` exposes `RELEASES`, `CURRENT_VERSION` and
the locale fallback.

The history is server-only (PERF-23): it is ~135 KB, and the release
workflow rewrites it on every release, so a client chunk holding it would
be re-downloaded by every user after each release. The dashboard layout
(a Server Component) passes `CURRENT_VERSION` to `Sidebar` and `BottomNav`
as a `version` prop, and the cookie name and lifetime a Client Component
needs live in `src/lib/release-notes/cookie.ts`, which doesn't import the
JSON. `client-bundle.test.ts` fails when any `"use client"` module reaches
`releases.json` through its imports.

- `/dashboard/whats-new` lists the releases, newest first, with version,
  date and the note in the user's locale. A note wraps at any width
  (`break-words`), so a URL or long Swedish compound in it can't push the
  page sideways on a phone (BUG-4).
  The page opens with a "Back to overview" link, the first focusable
  thing in `main`, so the phone scroll region passes axe's
  `scrollable-region-focusable` (UX-175; `e2e/whats-new-a11y.mobile.spec.ts`).
  Only the newest 10 releases render (UX-190): with all of them as cards
  the page was ~138 000 px tall on a phone, and a member arriving from the
  unread dot wants the last few changes. Below them a "Show older updates"
  link (outline button style, 44 px on phones) goes to `?all=1`, which
  renders the whole history, and jumps to the first older release's anchor
  (`#release-<version>`) so the reader carries on where they were. A link
  rather than a `<details>` or a client toggle, so the server doesn't send
  hundreds of unread cards and it works before hydration. The public
  `/whats-new` does the same. Covered by `e2e/whats-new-older.spec.ts`.
  After the link's soft navigation the link that had focus is gone, and
  Next 16 scrolls to the hash target without focusing it, so focus fell
  to `<body>`. On `?all=1` a small Client Component
  (`src/components/whats-new/focus-release-anchor.tsx`) moves focus to the
  release the hash names when nothing else has focus, so a keyboard or
  screen-reader user carries on from the first older release (UX-192,
  M10). Each release card is focusable from script only (`tabIndex={-1}`:
  not a tab stop, and no focus ring since it isn't interactive).
  Also UX-175: `Button` and `Badge` transition explicit properties
  (`color, background-color, border-color, box-shadow, transform`) rather
  than `transition-all`, and the phone inventory bulk bar uses a
  scale shadow (now `shadow-popover`) instead of a raw-rgb one.
- The desktop sidebar footer has a "What's new · vX.Y.Z" link, and the
  mobile "More" menu has the same item. Both show a dot while the newest
  release is unseen. Opening the page writes the `last_seen_release`
  cookie (preference, 1 year) and refreshes the layout to clear the dot.
  Signing up writes the same cookie with the current version (UX-74), so a
  brand-new account starts caught up and its first dashboard shows no dot.
- Profile has an "About Squirrel" disclosure with the version and a link to
  the page (see "Profile sections" below).
- **Public**: `/whats-new` shows the same list (`ReleaseList`,
  `src/components/whats-new/release-list.tsx`, shared with the dashboard
  page) to anyone, logged in or not, like `/privacy`, under "The latest
  version is X.Y.Z." It never writes `last_seen_release`: that cookie only
  clears a member's unread dot. Every page with the public footer
  (`LegalFooter`: landing, login, signup, join and the token pages) links
  to it as "What's new · vX.Y.Z", so a visitor sees which version they're
  looking at and that the app is being worked on. Covered by
  `e2e/whats-new-public.spec.ts`.

**Legal footer spacing (UX-178)**: on a phone the footer links get their
44 px hit area from `px-2` padding instead of `touch-target`'s `min-width`
(`min-w-0`), so a short word like Swedish "Villkor" no longer pads on one
side; every text-to-text gap is 24 px (padding plus the 8 px gap between targets). From 40 rem the gap stays 8 px.
Covered by `e2e/legal-footer-spacing.mobile.spec.ts`.

**Household tabs (UX-174)**: `/dashboard/household` was ~3 000 CSS px of
stacked cards on a phone, so it is three tabs (`HouseholdTabs`, the shared
pill `Tabs`): **Members** (the landing tab: member list and pending
invites), **Notes** (the shared board) and **Settings** (rename, shopping,
inventory sync, currency, budget month, calendar feed and the danger
zone). The open tab is `?tab=members|notes|settings` (`parseHouseholdTab`,
`src/lib/household-url.ts`), unknown values land on Members, and the
panels stay mounted (`hidden`) so a half-typed note survives a look at
Settings. The danger zone's "Go to the members" link opens Members. Covered
by `e2e/ux-174.spec.ts`.

**Profile sections (UX-76)**: `/dashboard/profile` is four sections, each an
`h2` region, instead of eleven loose cards: **Account** (display name,
email and password as one card with a divider between the three forms, each
keeping its own Save), **Preferences** (the Language and
Appearance controls of UX-51, then the Swish number), **Notifications** (push, weekly
digest, tonight's dinner, install app) and **Data & privacy** (Export my data; the "About
Squirrel" version and "Danger zone" account deletion behind native
`<details>` disclosures, `ProfileDisclosure`). "Log out" (the same
`LogoutButton` as `no-household`, so the push subscription is dropped
first, SEC-5) is the last element. One column on phones; from `lg` up
the sections sit in two columns, row by row, so the DOM order is the phone
order. The display-name card no longer repeats "Display name" as its own
heading. `e2e/ux-76.spec.ts` covers it.

**Dropped requests on the Profile, Home and the menus (UX-225, M8/M5)**: a
save that never arrives (offline, a flaky mobile connection) leaves the page
and its navigation on screen instead of reaching an error boundary, and says
`errors.requestFailed`:

- **Forms** wrap their action in `guardFormAction` (UX-210) and show the text
  as an error line: the display name, email, password and Swish number, a new
  AI assistant token, quiet hours, and "Resend verification email" on the
  Profile and in the banner. `useKeptFormValues` (UX-13) keeps the name, the
  new email, the Swish number and the token's name for a retry; passwords
  clear. A token made just before stays on screen when the next one fails,
  since it can't be shown again.
- **The delete-account dialog** stays open with the password typed and the
  error under it. A delete that works redirects, so its catch calls
  `unstable_rethrow` first.
- **Taps** go through `settleOptimisticAction`: an error toast, and the
  control goes back to the saved value. That covers the four notification
  opt-ins, the language (Profile, sidebar, More menu and the signed-out
  footer), dismissing one or all notifications in the bell, "Mark all as
  read", and "Add N" for tonight's missing ingredients. Home's "Try with
  sample data" and the setup card's "Skip this step" and "Hide the setup card"
  are forms in Server Components, so they use `ToastingActionForm`
  (`src/components/dashboard/toasting-action-form.tsx`), which does the same.
- **Log out** (`useLogout`) toasts and the user stays signed in. The device's
  push subscription, offline list, queued ticks and any shared receipt photo
  waiting to be read (GAP-117) are cleared before the request is sent, so a
  logout that fails still loses them.

`e2e/ux-225.spec.ts` aborts the Server Action requests for each, except quiet
hours, which need a push subscription the e2e browser doesn't have.

**Profile jump bar (UX-178)**: below `lg`, a row of four chips under the
title (Account, Preferences, Notifications, Data & privacy, reusing the
section headings) jumps to each section. Plain hash anchors (`#profile-<key>`)
in a `nav` named `profile.jumpBar`, 44 px targets, wrapping rather than
scrolling sideways so Swedish fits at 320 px; the headings carry `scroll-mt-4`.
Hidden from `lg`, where both columns are on screen. `e2e/ux-178.mobile.spec.ts`
covers it.

## Notification center

A bell icon in the nav (desktop sidebar, mobile bottom nav's "More" menu —
see "Navigation & responsive layout" above) opens a panel of **persisted**
alerts for the active household, backed by a `Notification` table
(`prisma/schema.prisma`). This replaced an earlier fully live-computed
design (no table at all, alerts re-derived from scratch on every render) —
that design couldn't distinguish "this item happens to be at zero right
now" from "this item just ran out," and had no way to dismiss anything.
The current model fires an alert once, at the moment a specific trigger
happens, and it stays until a user dismisses it.

Exactly eight triggers exist — nothing else creates a notification:

- **Out of stock**: an existing `InventoryItem`'s quantity crossing from
  `> 0` to `<= 0`. `recordOutOfStockTransition` (`src/lib/notifications.ts`)
  is called, with the item's before/after quantity, from every Server Action
  that can *decrease* an already-existing item's quantity —
  `adjustQuantityAction`, `markItemEmptyAction`, `updateInventoryItemAction`,
  `bulkUpdateFieldAction` (when editing the `quantity` field),
  `markMealEntryCookedAction` (per ingredient, inside its `$transaction`),
  and `togglePurchasedAction`/`toggleItemViaShareTokenAction` (un-marking a
  shopping-list item that was already put away puts its quantity back
  down). It only fires on the crossing itself — a
  further decrease while already at zero, or a decrease that doesn't reach
  zero, is a no-op — and it's deduped against any already-active
  (undismissed) alert for the same item. Nor does it fire while the item
  is ticked off a shopping list but not put away yet (incoming stock, see
  "Put away" under the data model): the last carton running out at home
  while two more are in the car isn't news. Every one of these call sites
  also runs AUTO-8's `addToDefaultListOnLowStock`, which fires one step
  earlier (into *low*) and adds to the default list rather than alerting —
  see "Always-on default list (AUTO-8)".
  - **Deliberately never fires on item creation.** `createInventoryItemAction`,
    `quickAddInventoryItemAction`, `addStarterKitItemsAction`, every
    find-or-create-linking path (meal-planning ingredients and shopping-list
    items), and `createInventoryItemFromShoppingListItemAction` all can
    create a brand-new `InventoryItem` at quantity 0 (e.g. an ingredient
    auto-linked the moment a recipe is saved, or a manually added item left
    at its default) — none of them call `recordOutOfStockTransition`. A new
    item starting empty is not a depletion event, and flagging it would just
    be noise every time someone adds a recipe or a pantry item.
- **Meal not logged**: a past `MealPlanEntry` whose `consumedAt` is still
  null — a nudge that "mark as cooked" was probably forgotten. Synced by
  `syncMealNotLoggedNotifications` (`src/lib/notifications.ts`), which finds
  entries with `date` before today, `consumedAt: null`, and no `Notification`
  row yet, and creates one for each. The `Notification.mealPlanEntryId`
  unique constraint makes this fire **at most once per entry, ever** — once
  created, dismissed or not, it's never recreated, so ignoring it doesn't
  turn it into a repeating nag.
- **Expiring soon**: an in-stock `InventoryItem` (`quantity > 0`) with
  `expiresAt` set, within `EXPIRY_WARNING_DAYS` (3) of that date or already
  past it. Synced by `syncExpiringSoonNotifications`, which finds qualifying
  items and creates an `EXPIRING_SOON` `Notification` for each. Deduped like
  out-of-stock (an application-level check for an existing undismissed alert
  for the same item), not a DB unique constraint like meal-not-logged — a
  unique constraint on `inventoryItemId` would permanently block a future
  alert for an item that gets re-stocked with a new expiry date after the
  old alert was dismissed. Includes items whose `expiresAt` is AUTO-7's
  estimate, not just a real date — the bell and push copy soften to
  "probably" for those (`ExpiringSoonNotification.estimated`) rather than
  skipping them.
  - **Runs on a schedule, not on read**: both syncs above used to run
    inline inside `getActiveNotifications` on every notification-bell fetch
    — meaning opening the bell could trigger an unbounded number of
    `Notification` writes and push sends on what should've been a pure
    read. They now run only from `GET /api/cron/sync-notifications`
    (`src/app/api/cron/sync-notifications/route.ts`), which runs the syncs
    only for households with something to act on
    (`findHouseholdIdsWithSyncCandidates` in `src/lib/notifications.ts`: one
    `household.findMany` per trigger, with the same predicate as that
    trigger's sync, unioned), so a run's cost follows the work, not the
    number of households. The route exports `maxDuration = 60` and logs
    `durationMs` and the household counts on every authorised run (PERF-13);
    something external must hit this route on a schedule (see
    DEPLOYMENT.md's "Scheduled jobs" section for the Vercel/Railway/Render
    setup). It's protected by a `CRON_SECRET`-checked bearer token, since
    unlike `/api/health` it both writes data and sends push notifications;
    an unset `CRON_SECRET` fails closed (every run is a logged `401`), so it
    must be configured in production before the route is deployed. The
    check compares in constant time
    (`src/lib/timing-safe-equal.ts`'s `timingSafeStringEqual`, shared with
    `/api/cron/weekly-digest` and `digest-unsubscribe-token.ts`) rather than
    `!==`, so a wrong guess can't be narrowed down from response timing.
    `getActiveNotifications` itself is now a pure read (`prisma.notification.findMany`
    only) with no side effects. **User-facing effect:** a new
    meal-not-logged or expiring-soon notification now appears with a delay
    of up to the cron interval (up to 24 hours on Vercel Hobby's daily
    schedule, 15 minutes on the suggested Railway/Render schedule), rather
    than instantly the next time someone opens the bell. Out-of-stock and
    list-cleared alerts are unaffected: they're still created synchronously
    by the action that causes them.
  - **Failure isolation and bounded concurrency**: households are synced
    ten at a time (`BATCH_SIZE`), not all at once, so in-flight queries
    don't grow with the household count and exhaust the Prisma pool. Each
    household's two syncs, and the households within a batch, are settled
    independently (`Promise.allSettled`), so one failing household (or one
    failing sync within it) never stops the others, and the route never
    responds while any sync is still in flight. Each failure is logged with
    its household id. The response is always `200` once the household list
    was read, with `{ status: "ok" | "partial_failure", householdsSynced,
    householdsFailed, failedHouseholdIds }`; only a failure to list
    households returns `500 { status: "error" }`. Error details never go in
    the response body.
- **Put away your shopping**: ticked shopping-list rows that were never put
  away (`ON_PUT_AWAY` mode), a few hours after the trip. Synced by
  `syncPutAwayReminders` from the same `/api/cron/sync-notifications` run
  as the two syncs above (a third `allSettled` entry per household), so the
  same delay applies: `PUT_AWAY_REMINDER_DELAY_HOURS` (3) is the earliest
  it can go out, and on Vercel Hobby's daily 06:00 UTC run it lands the
  next morning. Which lists qualify is the pure, unit-tested
  `selectPutAwayReminders` (`src/lib/shopping/put-away-calc.ts`): a
  waiting row ticked at least 3 hours ago, within `INCOMING_MAX_AGE_DAYS`,
  and *after* the list's `ShoppingList.putAwayRemindedAt`, where a row is
  dated like incoming stock (its tick, else when a receipt priced it). That last rule
  is what makes it at most once per list per trip — the default list lives
  across many trips, so a flag that stayed set would silence every later
  one, while no flag would nag on every run. A receipt-priced row nobody
  ticked goes to whoever applied the receipt. The trip is claimed with an
  `updateMany` that only matches while `putAwayRemindedAt` still holds the
  value the run read, so overlapping runs can't both send. A
  `PUT_AWAY_REMINDER` bell row (linked to the list, deduped against an
  undismissed one) is filed, and the push ("Put away your shopping? N
  items from Next shop") goes to whoever ticked the triggering rows
  (`ShoppingListItem.checkedOffByUserId`, via
  `sendPushToHouseholdMembers` in `src/lib/push.ts`, still scoped to
  current members and quiet hours) — or the whole household when any was
  ticked from a share link. Both link to the list with `?putAway=1`, which
  opens the put-away dialog. `putAwayItemsAction` dismisses the bell row
  once nothing on the list is waiting.
- **Tonight's dinner** (GAP-57, opt-in, off by default): one `TONIGHTS_DINNER`
  entry per household per day listing the meals planned for that day that
  aren't cooked yet ("On the menu today: Lasagna, Salad"), linking to that
  week in the planner. Synced by `syncTonightsDinnerNudge` from the same
  `/api/cron/sync-notifications` run, so on the daily 06:00 UTC run it is
  a morning nudge. It is the only trigger with a setting: each user has
  `User.tonightsDinnerNudge` (default `false`), toggled from the
  Notifications section of the Profile page ("Tonight's dinner",
  `setTonightsDinnerNudgeAction`, included in the data export). The sync
  does nothing unless at least one household member has it on, and stays
  silent when nothing is planned for the day or every entry is already
  cooked (`consumedAt` set). Once-a-day is the `Notification` unique on
  `(householdId, tonightsDinnerDate)`: the create is the claim, so a repeat
  or racing run (or a dismissed entry) sends nothing more that day. The
  meal names are snapshotted on the row (`mealNames`). The bell entry is
  household-wide like every other kind, but the push goes only to the
  opted-in members (`sendPushToHouseholdMembers`, quiet hours apply).
  Covered by `e2e/tonights-dinner-nudge.spec.ts`.
- **Tasks due today** (GAP-74, opt-in, off by default): one `TASK_DUE`
  entry per household per day listing the open tasks that are due today or
  overdue, each with its assignee ("Take out bins (Anna)"), linking to
  Tasks. Built like Tonight's dinner: `syncTaskDueNudge` runs from the same
  `/api/cron/sync-notifications` job, gated on `User.taskDueNudge` (default
  `false`; Profile, Notifications section, "Tasks due today",
  `setTaskDueNudgeAction`, included in the data export), and does nothing
  unless a member has it on and at least one task qualifies. "Open" and
  "due" are the Tasks page's own rules (`isTaskOpen`, `getTaskDueDay`), so
  completed, ticked-repeating and skipped tasks are left out. "Today",
  "due" and "open" are worked out on the household's local day, the one
  the Tasks page shows, not the UTC date. The cron runs once, at 06:00
  UTC, which is 07:00 or 08:00 in Sweden: a daily chore ticked at 00:10
  local time (22:10 UTC the evening before) is not due again until the
  next local midnight, so it stays out of that morning's push. West of UTC
  the 06:00 UTC run is still the evening before (22:00 at UTC-8), and a
  push about a nearly-over day is no use, so the dated day is never
  earlier than the UTC date at run time: there the nudge lists the coming
  local day, with "open" judged as of its local midnight, so a daily chore
  ticked earlier that evening is included, as it will be open by morning.
  The Tasks page's zone is a browser cookie the cron can't read, so the
  sync uses the zone the opted-in members' browsers reported when
  subscribing to push (`PushSubscription.timeZone`): the one most of their
  devices share (the newest device breaks a tie), unknown names skipped,
  UTC when none has reported one. `taskDueDate` is that day. The cron's
  candidate filter looks one day past the UTC date for dated tasks, since
  a zone east of UTC can already be on the next day. Once a day is the `Notification` unique on
  `(householdId, taskDueDate)` (the create is the claim; a repeat run or a
  dismissed entry sends nothing more). The task titles are snapshotted on
  the row (`taskLines`), but the assignee is stored only as a user id
  (`taskAssigneeIds`, parallel to `taskLines`, `""` for unassigned), never
  as a name: notification rows are never deleted, so a stored name would
  stay in everyone's history after the member left the household or
  deleted their account. `resolveTaskDueAssignees` looks the names up when
  the bell or the history page reads the rows, among the household's
  current members only (one `householdMember.findMany` scoped by
  `householdId`), so a renamed member shows their new name and someone
  who has left or deleted their account shows as "former member"
  (`notifications.taskDueFormerMember`). Entries filed before the ids were
  stored had the bracketed name stripped by the migration's backfill and
  show those tasks as unassigned. Tasks are visible to every member, so the bell
  entry is household-wide; only the push is per member: each opted-in
  member with at least one listed task assigned to them gets one naming
  only their own tasks (`sendPushToHouseholdMembers`, quiet hours apply).
  No push for unassigned tasks, no "assigned to you" instant ping and no
  per-member bell rows. Covered by `e2e/task-due-nudge.spec.ts` (`en` and
  `sv`).
- **List cleared** (good news): a `ShoppingList`'s unpurchased item count
  crossing from >0 to 0 — `recordListClearedTransition`, called from
  `togglePurchasedAction`/`deleteShoppingListItemAction` and their
  share-link equivalents. Links to that list.
- **Price jump** (GAP-9): a price just recorded in `PriceHistory` that's
  materially above what the household usually pays for that item. Every
  price-competitor app surfaces this; Squirrel already had the data but
  never looked back at it. It's a bell alert rather than an in-list chip
  because it's a "something's actually wrong" case (a price-tag error, a
  store quietly raising a price) worth interrupting for.
  - **Where it fires**: `recordPriceSpikes` (`src/lib/notifications.ts`) is
    called by every action that writes `PriceHistory` —
    `togglePurchasedAction` (checking an item off with a price in
    `ON_CHECK` mode, including one the user just corrected by hand),
    `toggleItemViaShareTokenAction`, `putAwayItemsAction`,
    `applyReceiptScanAction` and `registerReceiptAction` — with every row
    that action wrote, **after** its transaction commits. After, so a
    rolled-back purchase never leaves an alert behind and the comparison
    reads committed history; as one batch, because receipt scans write
    their rows in parallel and a per-row check-then-create could let two
    lines for the same item both pass the dedupe. It never throws — the
    prices are already saved, so a failure is logged and swallowed. The
    whole check (its three queries plus the push) is scheduled with
    `after()` (`next/server`, PERF-9), so the check-off response doesn't wait
    on it and the invocation still stays alive until it finishes. That makes
    `recordPriceSpikes` a synchronous scheduler returning `void`: callers
    don't `await` it.
  - **What "materially above" means** — the pure, unit-tested
    `detectPriceSpike` (`src/lib/price-spike.ts`), every constant exported
    from there:
    - **Per unit, like for like.** `PriceHistory.price` is a line total, so
      buying two packs doubles it without the price moving. Every price is
      divided by its line's `quantity`, and prior rows only count when their
      `unit` matches the new line's (case/whitespace-insensitive) or
      converts into it via `src/lib/units.ts` (500 g vs 1 kg). This is why
      GAP-9 added `PriceHistory.quantity`/`unit` (migration
      `price_spike_notifications`, all four writers fill them in). Rows from
      before that have neither and are ignored, so an item only becomes
      eligible after 3 comparable purchases recorded since the migration —
      a deliberate trade for never guessing a pack size.
    - **Baseline**: the median of the item's most recent 10 comparable
      prior prices (`PRICE_SPIKE_TRAILING_WINDOW`) from the last 365 days
      (`PRICE_SPIKE_MAX_AGE_DAYS`), needing at least 3
      (`PRICE_SPIKE_MIN_PRIOR_PRICES`). The median so one past sale or
      spike doesn't drag it; the window and age cap so a price that has
      risen and stayed up becomes the new normal, and year-old prices don't
      turn ordinary inflation into an alert.
    - **Relative AND absolute**: the new unit price must be ≥ 1.25× the
      median (`PRICE_SPIKE_MIN_RATIO`) *and* the extra cost on this
      purchase — (unit price − median) × quantity — must be ≥ 10 in the
      base currency (`PRICE_SPIKE_MIN_EXTRA_COST`, SEK). The ratio alone
      would fire on a 10 kr item going to 13 kr; the floor alone on normal
      variance of an expensive item. Measuring the floor in money on this
      purchase rather than per unit keeps it meaningful for per-gram units.
    - **One decision per item per action**: several lines for the same item
      in one receipt (a duplicate line, a discount line) are pooled into one
      purchase (total price ÷ total quantity), so they yield at most one
      alert, and a discount pulls the effective price down the way it did
      at the till.
  - **Dedupe**: no new alert for an item with an undismissed `PRICE_SPIKE`,
    or with *any* `PRICE_SPIKE` created in the last 14 days
    (`PRICE_SPIKE_COOLDOWN_DAYS`), dismissed or not. Un-checking and
    re-checking the same purchase writes a second `PriceHistory` row at the
    same price; without the cooldown, dismissing the first alert would
    just invite an identical second one.
  - **Display**: the rounded percentage is stored on the row
    (`Notification.priceIncreasePercent`, set only for this kind) so the
    bell reads "Milk cost 40% more than usual" without re-deriving the
    median on every read. It links to the cost analyzer
    (`/dashboard/budget?tab=insights`), where the item's price trend and
    per-store comparison give the context to judge it, and uses a
    `TrendingUp` icon. The push (English, like every other push) says the
    same and excludes the acting user, per the rule above; quiet hours
    apply as for every push (`sendPushToHousehold`). A share-link visitor
    has no account, so a jump they record pushes every member. There are
    no per-kind notification settings to respect — none exist for any
    kind except the opt-in Tonight's dinner and Tasks due today nudges above.
- All of these triggers are intentionally narrow. The old design's "low stock" alert
  (anything at or below its threshold, not just at zero) and "meal-plan gap"
  alert (an upcoming day with nothing planned) are gone — neither is a
  concrete, one-time event, so under the current model neither fits.

**Dismissal is the only way an alert clears.** Unlike the old design, a
notification does *not* disappear on its own when the underlying condition
resolves (e.g. restocking an out-of-stock item) — clicking it is what
clears it. Clicking a notification in the bell (`notification-bell.tsx`,
a Client Component) calls `dismissNotificationAction`
(`src/lib/actions/notifications.ts`) to set `dismissedAt`, then lets the
entry's own `Link` navigate as before. `dismissNotificationAction` scopes
its `updateMany` to the caller's household and an undismissed row, so a
stale id or a double-click is a harmless no-op, and calls
`revalidatePath("/dashboard")` so the bell's count reflects the dismissal
immediately even when the click doesn't leave the current page (e.g.
dismissing a second out-of-stock alert while already on
`/dashboard/inventory?status=out`).

- **Where it's computed**: `src/app/dashboard/layout.tsx` — the one place
  that already calls `getDictionary()`/`getLocale()` for the whole dashboard
  shell — also calls `getActiveNotifications(household.id)` once per request
  (a pure read, no syncing — see above) and passes the resulting list down
  into both `Sidebar` and `BottomNav` as a `notifications` prop, the same
  pattern used for `dict`/`locale`. The read is capped at the newest 100
  unread alerts and skips retired `RESTOCKED` rows in the query (PERF-41),
  since it runs on every dashboard navigation and an alert only clears by
  dismissal. The badge shows "9+" above 9 either way, and "Dismiss all"
  clears every unread row, listed or not. Covered by `e2e/perf-41.spec.ts`.
- **UI**: `src/components/notifications/notification-bell.tsx` exports two
  presentational shapes sharing one alert-list renderer: `NotificationBell`
  (a standalone `DropdownMenu` for the sidebar, styled like the theme/language
  toggle buttons it sits alongside) and `NotificationMenuItem` (a
  `DropdownMenuSub` nested inside the bottom nav's existing "More" dropdown,
  at the same tier as the theme/language toggle items there). Both show a
  small red count badge (`NotificationCountBadge`) when there's at least one
  alert: on the bell icon in the sidebar, and after the "Notifications"
  label in the "More" submenu's row, where the 18 px badge used to cover the
  16 px bell (UX-189). The mobile "More" trigger also shows the same
  badge on its `MoreHorizontal` icon so the count is visible without opening
  the menu. An empty list shows a "You're all caught up!" message instead of
  an empty panel. Each row is a link plus an icon-only ✕ "Dismiss" item that
  clears the alert without leaving the page or closing the menu. On touch
  screens the ✕ is at least 44 × 44 px and 8 px from the row's link
  (DESIGN.md M3, UX-189); with a mouse it keeps its denser size. Covered by
  `e2e/ux-189.spec.ts`. The message wraps in full at every width (UX-226,
  "200% text size").
- **Clicking an alert navigates**: an out-of-stock alert links to
  `/dashboard/inventory?status=out`; a meal-not-logged alert links to
  `/dashboard/meal-planning?week={weekStartKey}` (the week containing that
  entry's date), reusing that page's existing `?week=` param; a price-jump
  alert links to `/dashboard/budget?tab=insights` (the cost analyzer). The inventory
  page/`InventoryClient` reads an `initialStatus` prop from the `status`
  search param (`src/app/dashboard/inventory/page.tsx`) so the status filter
  can be preset on navigation.

**History page**: `/dashboard/notifications` (linked from a "View all
notifications" footer row at the bottom of both the sidebar dropdown and the
mobile "More" submenu, below a separator) shows every notification the
household has ever received, dismissed or not — the same rows the
`Notification` table already keeps (`dismissedAt` marks a row read rather
than deleting it), just never queried without that filter until now.
`getNotificationHistory` (`src/lib/notifications.ts`) fetches up to 200 rows
regardless of `dismissedAt` and maps them through the same row→item logic
`getActiveNotifications` uses (extracted into `toNotificationItem`), plus
each row's `createdAt`/`dismissedAt`. It doesn't sync the meal-not-logged/
expiring-soon triggers itself — neither does anything else on the read
path anymore; that's `/api/cron/sync-notifications`' job (see above).
`NotificationsHistory` (`src/components/notifications/notifications-history.tsx`,
a Client Component) renders the list — an unread (undismissed) row gets a
tinted background and a small dot, reusing the bell's own
href/label/icon mapping so a given notification reads identically in both
places — and a "Mark all as read" button that calls
`dismissAllNotificationsAction` (`src/lib/actions/notifications.ts`), a
household-scoped `updateMany` sibling to `dismissNotificationAction` that
clears every currently-active alert in one go. Clicking an individual
still-unread row dismisses just that one (same as the bell) before letting
the link navigate; an already-read row is just a link. With no rows at all
(UX-3) the page says "No notifications yet." plus one sentence naming what
produces one, so a new household doesn't read the empty page as broken.
Since UX-191 that sentence names the common always-on triggers from the
list above (something running out or about to expire, a price jump, a list
all checked off, shopping to put away). It is not the whole list: "Meal
not logged" has no setting either, so it is always on, and is left out
only to keep the sentence short. The opt-in ones (tonight's dinner, tasks
due today) are left out, since a member who hasn't turned them on would
never get them, and it never promises invite notifications.
Under the subtitle a "Notification settings" link (UX-191, 44 px tall on
phones via `touch-target`) goes to `/dashboard/profile#profile-notifications`,
the Profile section holding the push, weekly digest, tonight's dinner and
tasks-due switches, so a member tired of a nudge finds the switch where
the nudge shows up. Profile renders `ScrollToHash`
(`src/components/dashboard/scroll-to-hash.tsx`), which scrolls the
hash's target into view on mount: a client-side link first commits
Profile's loading skeleton, so Next's own hash scroll finds no heading
on a slow load and would leave the page at the top. On Back it stands
down: the reader's own scroll position is put back (UX-193, see "Back
restores the scroll position" under Navigation & responsive layout),
and only a Back to an entry with no remembered position falls back to
the section the hash names. A malformed hash (`#%`) is ignored, never
an error.

## PWA install & push notifications

Two independent, opt-in cards on `/dashboard/profile`, both following
`node_modules/next/dist/docs/01-app/02-guides/progressive-web-apps.md`'s
patterns (per AGENTS.md's instruction to read this build's own docs rather
than trust training data). `src/app/manifest.ts` is the app's manifest
(name "Squirrel", `display: "standalone"`, theme/background colors, and
192/512/512-maskable icons).

- **Status-bar strip on iOS 26**: Safari 26 ignores `theme-color`, and in a
  Home Screen app the `apple-mobile-web-app-status-bar-style` tag too. It
  paints the status-bar strip from a `position: fixed` element touching the
  top edge, and with none it blurs a soft edge out of the page background.
  The phone header is a static flex child, so the app showed a light haze
  across the top in both themes. `src/app/dashboard/layout.tsx` renders a
  decorative, phone-only fixed strip (`data-slot="status-bar-backdrop"`,
  `bg-background`, the header's colour, `max(1px, safe-area-inset-top)`
  tall, under the z-50 dialogs) for iOS to sample. It takes pointer events:
  WebKit finds the edge's element by hit testing, and the first version's
  `pointer-events: none` hid it from that, so the blur stayed and smeared
  the compact title. The phone header is also `sticky top-0` (it never
  moves, since its column doesn't scroll) as a second, full-height fixed
  or sticky box at the edge.
  `e2e/status-bar-backdrop.mobile.spec.ts` pins its position and colour,
  that `elementFromPoint` at the top edge lands on it, and the sticky
  header.
  Chromium can't reproduce the blur itself, so the effect is checked on a
  device.

- **Home-screen shortcuts** (GAP-68): the manifest declares `shortcuts` for
  Shopping list, Meal plan and Tasks (`/dashboard/shopping-list`,
  `/dashboard/meal-planning`, `/dashboard/tasks`), each with a
  `name`/`short_name` and the 96 px `public/icon-96.png`, so long-pressing
  the installed icon jumps straight there. Android Chrome/Edge only; iOS
  ignores them. The names are **English only**: `manifest()` is a static
  route that doesn't read the locale cookie. `src/app/manifest.test.ts`
  asserts every shortcut URL starts with `/dashboard/` and has an icon.
  Nothing new is stored in the browser, so `cookie-inventory.ts` is
  unchanged.

- **Share to Squirrel** (GAP-67, GAP-117): the manifest declares a
  `share_target` (a multipart POST to `/api/share-target`, params `title`,
  `text`, `url` and one image field, `receipt`), so an installed Squirrel
  appears in the phone's share sheet. **Android Chrome and Edge only**: iOS
  Safari has no Web Share Target. A shared link or text is sent on (303) to
  `GET /dashboard/share`, which apps installed with the older GET manifest
  still open directly. A shared photo goes to the receipt dialog (see
  "A shared receipt photo" below). The GET handler
  (`src/app/dashboard/share/route.ts`) sends a logged-out sharer through
  `/login?next=…` and back, then redirects via `resolveShareTarget`
  (`src/lib/share-target.ts`): an http(s) `url` (or a `text` that is just one
  link, which is where Android often puts it) opens Meal planning's Recipes
  tab with "New recipe" open and the "Import from a URL" field filled in;
  any other `text` goes to the active shopping list (the default one first,
  as with `?add=1`) with "Import list" open and the text in the paste box.
  The `title` is ignored, a non-http(s) `url` is treated as absent, input is
  capped at 4 000 characters, and the target is always one of those two fixed
  paths with the shared value as an encoded query param, so it can't be an
  open redirect; a share with nothing usable lands on `/dashboard`. It only
  pre-fills: nothing is fetched, parsed or added until the user confirms, and
  the `importUrl` / `pasteText` param is stripped once the dialog opens. With
  no active shopping list the text is dropped and the overview shows. A
  shared link or text stores nothing in the browser. Covered by unit tests
  (`share-target.test.ts`, `share/route.test.ts`, `manifest.test.ts`) and
  `e2e/share-target.spec.ts` (en/sv, desktop and mobile); the OS share sheet
  itself needs a real Android device.

- **A shared receipt photo** (GAP-117): the POST is answered in one of two
  places. Both reply with a 303, so the browser follows with a GET, and both
  let the photo win when text comes with it.
  - **The service worker** (`src/lib/service-worker.js`, "Shares from other
    apps") keeps the photo in its own cache, `squirrel-shared-receipt-v1`,
    and opens `/dashboard/shopping-list`, through the login page if needed.
    `LazyRegisterReceipt` looks for a waiting photo on every visit to that
    page, not from a URL flag, so a share interrupted by a login, a reload or
    no signal still turns up. The Register receipt dialog opens on the photo
    with a "Read receipt" button, and nothing is sent to the scan before that
    tap. The photo is deleted when its lines have been read, when the dialog
    is closed or another photo or typing by hand replaces it
    (`src/lib/shopping/shared-receipt.ts`), and when the user signs out:
    by logging out, changing the password or deleting the account
    (`src/lib/sign-out-cleanup.ts`; the last two only once the server has
    done it, so a wrong password keeps the photo). A failed read keeps it
    until the dialog closes, and the error offers "Read receipt" again. The
    cache is listed in `cookie-inventory.ts`, and so on the privacy page.
  - **The route handler** (`src/app/api/share-target/route.ts`) answers when
    no worker runs. It reads no session and stores nothing, so a photo is
    lost: it opens `/dashboard/shopping-list?sharedPhoto=lost`, which shows a
    message to pick it there and strips the param. It sits outside
    `/dashboard` because `proxy.ts` would redirect a logged-out POST to the
    login page and drop its body. A photo over Vercel's request size limit
    gets Vercel's error page.

  After a login, `loginAction` goes straight to the page a shared link or
  text opens (`skipShareRedirect` in `share-target.ts`). Redirecting it to
  `/dashboard/share` showed that page without the shared value, which lost a
  logged-out share with the GET manifest too.

  The worker can't import, so it repeats the names and the 4 000-character
  cap from `share-target.ts`; `service-worker.test.ts` checks that both send a
  link or text to the same place. PDFs and recipe photos aren't accepted.
  Covered by `api/share-target/route.test.ts`, `service-worker.test.ts` and
  `e2e/share-receipt.spec.ts` (with and without the worker, logged in and
  out).

- **Launch splash** (`PwaSplashScreen`, `src/components/pwa/pwa-splash-screen.tsx`,
  `.pwa-splash-*` in `globals.css`): only in an installed app
  (`display-mode: standalone`); a browser tab never shows it. Android draws
  its own static splash from the manifest first; iOS has none, so this one
  covers the blank screen there. It's CSS, so it plays before React loads,
  on the motion tokens: the badge (centred on `#0a0a0a`, as Android's left
  it) crouches, hops 16 px and lands with a squash over a soft glow, the
  "Squirrel" wordmark rises in as it lands (~0.65 s), then a circle opens
  from the middle onto the app while the badge grows and fades. The exit
  waits for a 1.4 s cap so the splash always leaves without JavaScript; once
  the app has hydrated and the intro is done, `exitWhenIntroDone`
  (`src/lib/pwa-splash.ts`) starts it early, so a quick launch is over in
  about a second. With reduced motion there is no intro and the splash
  disappears at once at the same moment. Covered by `pwa-splash.test.ts`
  and `e2e/pwa-splash.spec.ts`, which serves the app's CSS with the
  standalone condition rewritten to `all`, since Playwright can't launch an
  installed app. Nothing is stored in the browser.
- **Install** (`InstallAppCard`, `src/components/profile/install-app-card.tsx`,
  following the guide's "InstallPrompt" example): a three-state card —
  already installed (`display-mode: standalone` matched) shows a static
  "installed" message; iOS (Safari has no `beforeinstallprompt` event) shows
  manual add-to-home-screen instructions instead of a button; everywhere
  else shows a real install button once the browser fires
  `beforeinstallprompt` (captured and replayed via `prompt()`), or generic
  fallback copy before/if it never does. iOS detection covers desktop-mode
  iPadOS too (UX-29): since iPadOS 13 an iPad reports a Mac UA by default,
  so `isAppleMobile` (`src/lib/platform.ts`, unit-tested) also accepts
  `platform === "MacIntel" && maxTouchPoints > 1`. The standalone-mode and iOS checks
  are both read via `useSyncExternalStore` rather than `useState`+`useEffect`,
  since they're browser-only values that would otherwise mismatch between
  the server-rendered HTML and the client's first hydration pass.
- **Push notifications** (`PushNotificationsCard`,
  `src/components/profile/push-notifications-card.tsx`): a subscribe/
  unsubscribe toggle for real device/OS push, on top of the in-app bell
  above — not a replacement for it. Subscribing registers
  `src/lib/service-worker.js` (`navigator.serviceWorker.register(new URL(...,
  import.meta.url), { scope: "/", updateViaCache: "none" })`, which Next
  bundles as a hashed, same-origin static asset with automatic cache-busting
  on every build) and calls `pushManager.subscribe()` with the
  `NEXT_PUBLIC_VAPID_PUBLIC_KEY` application server key, then persists the
  resulting endpoint/keys via `subscribeToPushAction`
  (`src/lib/actions/push.ts`) into the `PushSubscription` table — **scoped
  to the user, not the household**, since a subscription belongs to one
  browser and a user can belong to multiple households.
  `subscribeToPushAction` upserts by `endpoint` (re-subscribing the same
  browser, e.g. after clearing its permission, just refreshes the keys
  rather than hitting the unique constraint); `unsubscribeFromPushAction`
  deletes scoped to `{ endpoint, userId }`, so a stale or foreign endpoint
  is a harmless no-op. Without `NEXT_PUBLIC_VAPID_PUBLIC_KEY`/
  `VAPID_PRIVATE_KEY` set (see `.env.example`), the card just reports the
  feature unavailable and every server-side send is a silent no-op — same
  fails-gracefully pattern as `RESEND_API_KEY` in `src/lib/email.ts`.
  - **Input validation (SEC-3)**: `subscribeToPushAction` is the only place
    an `endpoint`/keys pair enters the database, and `sendPushToHousehold`
    later POSTs to that endpoint verbatim, so a Zod schema in
    `src/lib/actions/push.ts` rejects anything that isn't a real browser's
    Push API response before it's stored — a client-supplied endpoint that
    isn't validated is a blind SSRF vector into this server's own network.
    The endpoint must be an `https:` URL, ≤1024 characters, whose host
    matches (by suffix, never by substring) one of the actual push
    services' delivery hosts: a subdomain of `googleapis.com`
    (`fcm.googleapis.com`, Chrome/Edge) or of `google.com` — Chrome has been
    observed handing out endpoints on `jmtNN.google.com` too, and since
    Google doesn't publish that host as fixed the way the others below do,
    the whole of `google.com` is allowlisted rather than a regex on one
    seen-in-the-wild shape; it's Google's own public multi-tenant edge, so
    this is broader than the other entries without reopening the
    internal-network SSRF this list exists to block — a subdomain of
    `push.services.mozilla.com` (Firefox), a subdomain of
    `notify.windows.com` (legacy Edge/WNS), or a subdomain of
    `push.apple.com` (Safari, including `web.push.apple.com`). `keys.p256dh`
    and `keys.auth` must each decode (as base64url, padding tolerated) to
    exactly 65 and 16 bytes — the fixed sizes the Web Push protocol defines
    for the ECDH public key and auth secret. A subscription that fails
    validation throws, which the card's existing subscribe try/catch
    already surfaces as a generic error.
  - **Per-user cap (SEC-3)**: `subscribeToPushAction` caps a user at 10
    stored subscriptions. The cap is only checked when the endpoint is
    brand new (an update to an already-stored endpoint never grows the
    count); at the cap, the **oldest** row is evicted rather than the
    subscribe being rejected — someone hitting the cap is almost always a
    PWA reinstalled often (each install is a new endpoint), and the oldest
    row is the one most likely already dead, so evicting it is friendlier
    than leaving the device in front of them unable to get push. Both the
    existence check and the eviction run inside the same `$transaction` as
    the upsert, so concurrent subscribes from the same user can't both
    slip past the count.
  - **Stale browser subscriptions (SEC-14)**: `pushManager.getSubscription()`
    only proves the *browser* still holds a subscription. A password
    reset/change (SEC-5) deletes the user's `PushSubscription` rows, but
    every other signed-in device keeps its browser-side subscription, which
    then receives nothing. The card therefore reconciles the browser's
    endpoint against the `subscriptions` rows the profile page loads
    (`resolveSubscriptionState`, `src/lib/push-subscription-state.ts`): no
    matching row shows "Unsubscribed" with the Enable button, and one tap
    re-subscribes (the browser hands back its existing subscription and
    `subscribeToPushAction` upserts the row). It doesn't silently recreate
    the row, since the reset deliberately revoked push. A subscription this
    card saved itself counts as confirmed until the refreshed rows arrive.
  - **Delivery**: `sendPushToHousehold` (`src/lib/push.ts`) fans a payload
    out to every push subscription belonging to every member of a
    household. It's called from the same triggers as the in-app
    notification bell above (`recordOutOfStockTransition`,
    `recordListClearedTransition`, `recordPriceSpikes`,
    `syncMealNotLoggedNotifications` and
    `syncExpiringSoonNotifications` in `src/lib/notifications.ts`), and
    nothing else sends a push. The three action-driven triggers
    (`recordOutOfStockTransition`, `recordListClearedTransition` and
    `recordPriceSpikes`) run the send inside `after()` (`next/server`,
    PERF-9): it starts once the response has gone out and the platform keeps
    the invocation alive until it settles, which a bare
    `void sendPushToHousehold(...)` did not guarantee. It is not awaited
    because some call sites run inside a Prisma `$transaction`, and holding
    that open for a network call isn't worth it — Push API delivery has no delivery
    guarantee either way, so losing a send if the surrounding write later
    rolls back is an acceptable trade. The two cron-driven syncs **await**
    it instead: they have no surrounding transaction, and the cron route
    responds as soon as they resolve, at which point a serverless platform
    may freeze the invocation and drop any send still in flight. They
    send through the batch form, `sendPushesToHousehold(householdId,
    payloads)` (PERF-39), which reads the household's subscriptions and
    applies quiet hours once for the whole run instead of once per alert,
    and still sends one push per alert. Each sync inserts its rows in one
    `createManyAndReturn` and pushes only for the rows that came back: for
    meal-not-logged that's `skipDuplicates: true` on the
    `mealPlanEntryId` unique key, so an entry a racing sync already filed
    gets no second push. A 404/410 response (the browser revoked/expired that
    subscription) deletes the `PushSubscription` row so delivery stops
    retrying it, once per subscription however many of a batch's sends
    bounced off it; any other error is just logged. Each send passes
    `{ timeout: 10_000 }` (SEC-3) so one slow or unreachable push service
    can't hang its socket indefinitely and, since every subscription's send
    runs under the same `Promise.all`, hold up the rest of the fan-out.
  - **Quiet hours** (GAP-14): each `PushSubscription` row carries optional
    `quietHoursStart`/`quietHoursEnd` (0-23, local hour) and `timeZone`
    (the browser's IANA zone from
    `Intl.DateTimeFormat().resolvedOptions().timeZone`). They live on the
    subscription rather than on `User` because they're per device: a phone
    can be silenced overnight while a laptop keeps notifying.
    `sendPushToHousehold` drops any subscription for which
    `isWithinQuietHours` (`src/lib/quiet-hours.ts`, pure and unit-tested)
    is true at send time. The window is half-open `[start, end)` evaluated
    in the stored zone, and may wrap midnight (22 → 7 silences 22:00-06:59).
    It fails *open*, so the push is sent: either hour null, start equal to
    end, an out-of-range hour, or a missing or unrecognised zone all mean
    "not quiet". A subscription created before quiet hours existed has no
    zone and keeps working exactly as before. Only the OS push is
    suppressed. The `Notification` row is already written and the bell
    shows it as usual, and a suppressed push isn't queued for later, since
    a stale "out of stock" push at 07:00 is noise.
    - **Capturing the zone**: `subscribeToPushAction` stores the zone sent
      by the card (an unrecognised one is stored as null rather than
      failing the subscribe), and every quiet-hours save re-captures it, so
      an older subscription gains one and a device that changed zones
      follows along.
    - **UI**: once this browser is subscribed, `PushNotificationsCard`
      shows `PushQuietHoursForm`
      (`src/components/profile/push-quiet-hours-form.tsx`): two hour
      selects ("From"/"Until", 24-hour `HH:00` labels, defaulting to
      22:00-07:00), a save button, and a "Turn off quiet hours" button when
      a window is set. Only the browser knows its own endpoint, so the
      profile page passes the user's own subscriptions (endpoint plus the
      two hours, never the keys) and the card matches on the endpoint from
      `pushManager.getSubscription()`. Equal hours are blocked in the form
      with a hint.
    - **Actions** (`src/lib/actions/push.ts`): `setPushQuietHoursAction`
      (form action) and `clearPushQuietHoursAction` (click action) both
      scope by `requireUserId()` and write with `updateMany({ where: {
      endpoint, userId } })`. The endpoint is the only client-supplied
      identifier, so an endpoint belonging to another user matches zero
      rows and nothing is written; the save reports that as an error. The
      save validates both hours as integers 0-23 (a missing field is
      rejected, not coerced to midnight), rejects equal hours, and rejects
      an unrecognised zone, since saving a window that would silently never
      apply is worse than an error.
  - **Showing it**: `src/lib/service-worker.js` only implements two
    listeners — `push` (shows the notification via
    `registration.showNotification`, with `{ title, body, url }` as sent
    and a monochrome `badge.png` — Android tints badge pixels, so the
    full-colour app icon would render as a blob) and `notificationclick`
    (closes it, then focuses the already-open tab — steering it to `url`
    when same-origin — and only opens a new window when none exists,
    mirroring `notificationHref()` in `notification-bell.tsx`). It also has
    a small `fetch` handler, but no app shell and no data caching (real
    offline support is `INFRA-5` in BACKLOG.md): a failed full-page
    navigation gets a tiny "You're offline" page instead of the browser's
    error, and requests under `/_next/static/` go cache-first (below).
  - **Hashed static assets (PERF-28)**: Next names every file under
    `/_next/static/` by content hash, so a cached copy can never be stale.
    The worker keeps successful same-origin GETs for them in
    `squirrel-static-v1` and answers from it before touching the network,
    so an installed app's cold launch doesn't re-download the ~325 KB gz of
    JS/CSS once the OS (iOS especially) has evicted the HTTP cache. Pages,
    RSC payloads, API routes, Server Actions, Range requests and
    non-200 responses are never cached. Only production builds turn this on:
    `ServiceWorkerRegistration` posts `{ type: "static-cache", enabled:
    NODE_ENV === "production" }` to the worker on every load and the worker
    persists the answer (the registration URL can't carry a flag: Next gives
    the worker root scope only when `register(new URL(...))` is passed
    untouched). `next dev` chunk names aren't content hashes, so with the
    flag off (also the default) the worker passes those requests through and
    developers never get stale code. With no manifest to prune against,
    the cache is capped at 400 entries (oldest dropped first); `activate`
    deletes `squirrel-static-*` caches under any other name. Covered by
    `src/lib/service-worker.test.ts` and `e2e/sw-static-cache.spec.ts`.

### Platform polish (UX-29)

- **iOS push prompt.** On iOS/iPadOS 16.4+ outside standalone mode the card
  says "Add Squirrel to your Home Screen to get notifications" instead of
  "not supported in this browser" — Web Push arrived on iOS with 16.4 and
  only works for Home Screen web apps. The decision lives in pure
  `pushAvailability` (`src/lib/platform.ts`, unit-tested), which the card
  feeds from `navigator`/`matchMedia("(display-mode: standalone)")` (plus
  legacy `navigator.standalone`) via `useSyncExternalStore`.
- **Theme colour.** The root layout sets per-scheme `viewport.themeColor`
  (light/dark page ground from `globals.css` `--gradient-end`) for first
  paint; once hydrated, `ThemeColorSync` sets both to the page's colour
  (UX-51);
  `manifest.ts`'s single `theme_color` carries the dark value, the app's
  default theme, instead of the old fixed brand purple.
- **Tap highlight and reduced motion.** `globals.css` sets
  `-webkit-tap-highlight-color: transparent` (every control already answers
  a touch with its own `active:` state, DESIGN.md M5) and a global
  `prefers-reduced-motion` rule collapsing animations/transitions to
  instant (0.01ms, so `transitionend` listeners still fire).
- **Client ids.** Client-side ids use `newUid` (`src/lib/uid.ts`):
  `crypto.randomUUID()` where available, a v4-shaped fallback otherwise —
  the former throws in insecure contexts such as plain-HTTP LAN testing.
- **Speech errors.** `mapSpeechRecognitionError`
  (`src/lib/shopping/voice-transcript.ts`, unit-tested) maps the
  recognizer's `service-not-allowed` (service unreachable, nothing the user
  could allow) to the "unavailable here" toast rather than the
  "microphone blocked" one. iOS date values were already pinned to
  `text-align: start` in `globals.css`, so that half of the item needed no
  change.

### Screen-reader and small-screen semantics (UX-31)

- **Unread notifications** on the history page render a decorative
  `aria-hidden` dot plus an `sr-only` "Unread" inside the link, so the word is
  part of the link's accessible name (an `aria-label` on a role-less `<span>`
  is ignored by screen readers).
- **Long names** (shopping lists, recipes, members, items, notifications and
  similar) use `line-clamp-2 break-words sm:line-clamp-1` instead of
  `truncate`: two wrapped lines on phones, where the `title` tooltip never
  shows on touch, one ellipsised line from `sm` up. Task titles keep the two
  lines on every touch screen (UX-227, "Compact rows"). The due rows in the
  budget's Needs attention card are the unclamped case (UX-216): they wrap in
  full with `break-words` at every width, since two lines can't hold a long
  name at 320 px and the row has nowhere to open the rest. A shared row's
  "View in … Budget" link wraps the same way, so a long household name stays
  inside the card. The other budget components and the inventory table rows are not yet covered; they belong to
  other in-flight work.
- **Delete household** confirm field sets `autoCapitalize="off"`,
  `autoCorrect="off"`, `spellCheck={false}` and `enterKeyHint="done"` (Enter doesn't delete), compares
  trimmed text against the trimmed name, and has a Cancel button.
- **Invite by email** is a real `<form>`, so Enter on the email field sends.
- **Household-data text fields** carry `autoComplete="off"` (M4), so the
  "New list" name no longer autofills the user's own name. `enterKeyHint` is
  set on the last field of the recipe-import, add-category and stock-scan
  "new item" inputs.
  (UX-147) The budget dialogs follow suit: every text and number field in
  the category add/edit, recurring-item, planned-bill, transaction, Clear
  debt and shared "Log payment" dialogs sets
  `autoComplete="off"`, and the last field of each form sets
  `enterKeyHint` (`done`; earlier fields `next`). When a split adds its
  fields at the end, the field before it (the recurring dialog's Due day, the
  planned bill's Amount, the transaction's Description) is `next` while the
  split is on, and only the last split field is `done`. Covered by
  `e2e/budget-form-autofill.spec.ts` and, for "Log payment",
  `e2e/ux-222.spec.ts`.
- **`src/app/dashboard/error.tsx`** is a segment boundary below the dashboard
  layout: a feature crash replaces only the page content, so the sidebar or
  bottom bar stay usable. When `navigator.onLine` is false it says the page
  needs a connection instead of "something went wrong". Its language is the
  page's own (`getDocumentLocale()`), so an account set to Swedish on another
  device gets it in Swedish (UX-237).
- **Password change** form includes a hidden `autoComplete="username"` input
  holding the account email so password managers file the new password
  correctly.

Covered by `e2e/ux-31.spec.ts`. The error boundary's language is covered by
`e2e/ux-237.spec.ts`, which breaks `Intl.DateTimeFormat` in the page to make a
render throw.

### Swipe row actions (UX-35)

Shopping list rows (on an active list), task rows, the inventory phone
cards and the compact budget transaction rows answer a horizontal swipe,
Todoist-style. Built as one shared wrapper,
`SwipeRow` (`src/components/shared/swipe-row.tsx`), with its maths in
`src/lib/swipe-row-calc.ts`. No gesture library.

- **Swipe right** past 40% of the row runs the row's primary action:
  tick (or untick) a shopping item, complete (or reopen) a task. A
  coloured underlay with the action's name fills in
  behind the row as it moves. On Android `navigator.vibrate(10)` buzzes
  once as the swipe crosses the 40% line; iOS has no vibrate API and gets
  the visual only.
- **Swipe left** past half the tray's width leaves a tray open with
  **Edit** and **Delete**. Any touch outside the row, or a tap on it,
  closes the tray.
  - Edit opens the row's usual edit dialog.
  - Delete hides the row at once and shows a "Deleted "…"" toast with
    **Undo** for 5 seconds. The delete only reaches the server when the
    toast closes (times out or is swiped away), the page is hidden, or the
    row unmounts. Undo just shows the row again, so no restore action
    exists (`src/components/shared/deferred-delete.ts`,
    `use-undoable-delete.ts`). If the browser is killed inside the
    window, nothing was sent and the row is still there. On the shopping
    list, deleting an aisle's last pending row hides that aisle's header
    too until Undo restores the row (UX-84): the rows report their hidden
    state up through `onHiddenChange`.
- **Every swipe duplicates a tap path** (DESIGN.md M7), and the swipe
  works by clicking the row's own button: the elements marked
  `data-swipe-primary` and `data-swipe-edit`. So a swipe gets the same
  optimistic update, rollback toast and disabled state as a tap.
- **One delete, one Undo (UX-49).** Every way to delete a task, shopping
  item, inventory item, planned meal, recipe or transaction hides the row
  at once and shows the same Undo toast, never a "This can't be undone"
  confirm: the swipe, the desktop trash icon, the ⋯ menu's Delete, and the
  Delete in a task's, meal's or transaction's sheet (which closes
  first), and in a recipe's Edit form (UX-165: the recipe sheet has no
  Delete, so nothing destructive sits beside its sticky Cook). The inventory item page's Delete leaves the page at once. Tasks,
  shopping items, inventory items and transactions leave the list at tap
  time (`local-row-changes`, or the transaction list's own removed set), so
  aisle headers, section counts and the "Next up" dock follow at once, and
  the delete is sent through `startUndoableDelete`
  (`src/components/shared/start-undoable-delete.ts`) when the toast closes;
  meals and recipes hide their own row with `useUndoableDelete`. Undo
  just brings the row back. The inventory item page's Delete uses
  `startUndoableDelete` too. A meal's toast reads "Removed "…""; the
  other deletes read "Deleted "…"". Household, budget category, recurring
  template, planned bill, shopping list and account deletes keep their
  confirms.
- **Archiving a shopping list (UX-49)** shows "List archived" with Undo
  (`archiveListWithUndo`, `src/components/shopping/archive-list.ts`; Undo is
  the ordinary unarchive, which doesn't make the list the default again).
  On the lists overview Archive/Unarchive and Delete sit together in each
  card's ⋯ menu instead of two adjacent icons; Delete there keeps its
  confirm because it takes the list's items with it.
- **No action shows twice on a phone.** Below `sm`, a swipeable row
  doesn't also show Edit and Delete icons: they sit behind the row's ⋯
  menu instead. Shopping rows get `RowActionsMenu`
  (`src/components/shared/row-actions-menu.tsx`), which clicks the row's
  own `data-swipe-edit` and `data-row-delete` buttons, kept mounted but
  `max-sm:hidden`; the inventory card's existing ⋯ menu gained Edit. From
  `sm` up the icons show as before, and the ⋯ is hidden unless the row
  also offers "Move to list…" (GAP-82, below) or "Mark urgent" (GAP-86, on
  every unbought row), which have no icon of their own: then it shows at
  every width, between the edit and delete icons, so delete stays last.
  An unticked shopping row on a touch screen keeps the phone's way up to
  `lg` (UX-219): only the ⋯, no icons beside it. Task rows have no ⋯ at all (UX-106):
  the edit sheet has a Delete button instead.
- **Touch only.** Mouse and pen are ignored, so desktop is unchanged.
  `touch-action: pan-y` leaves vertical scrolling to the browser, the
  swipe only takes over once the finger has moved 8 px more sideways than
  down, and from then on the page doesn't scroll under it (a non-passive
  `touchmove` listener cancels the scroll, which iOS Safari otherwise
  started whenever the finger drifted mid-swipe), and a swipe that starts within 20 px of either screen edge is left
  to the OS back gesture. Under reduced motion the snap back is instant
  (the global rule from UX-29).

- **Inventory cards** swipe left only. A right swipe used to add one, but
  the card's own + button beside it is the easier tap.
- **Budget transaction rows** swipe left only (no primary action to run
  on a right swipe). The whole row is the edit button (`data-swipe-edit`),
  so Edit opens the edit sheet; Delete has Undo as above. The row's named
  Delete is "Delete transaction" inside that sheet, with the same Undo
  (UX-49).

Covered by `e2e/swipe-rows.mobile.spec.ts` (touch is driven through
Chromium's DevTools protocol, since Playwright has no touch-drag API) and
the unit tests beside `swipe-row-calc.ts` and `deferred-delete.ts`.

### Offline shopping list (UX-36)

The shopping list survives a dead zone in a store. Ticks (UX-36) and adds
from the smart add line (UX-36b) work offline; price edits, item edits,
deletes and every other page stay online-only, so money stays online
(decided 2026-10-15 and 2026-11-23, see PRODUCT.md).

- **Reads**: `src/lib/service-worker.js` serves a navigation to
  `/dashboard/shopping-list/<id>` network first and keeps the last good
  response (status 200, not a redirect) in the `squirrel-shopping-list-v1`
  Cache Storage bucket, keyed by path, at most 5 lists. With no network the
  copy is served instead of the "You're offline" page; with none cached the
  old fallback still shows. Other pages, RSC fetches, API routes, Server
  Actions and auth are never cached.
- **Queue**: with `navigator.onLine === false`, or while ticks are already
  waiting (so they go in order), a tick (a row's checkbox or the Next up
  dock) goes into a queue instead of calling `togglePurchasedAction`. The
  row moves at once like any tick, and a chip ("3 changes waiting to sync",
  `role="status"`) shows under the back link. The queue is one entry per row
  holding the wanted state (`src/lib/shopping/offline-tick-queue.ts`): last
  write wins, and an entry equal to the server's own value is dropped.
  It's kept in `localStorage` (`shopping.offlineTicks`, listed in
  `cookie-inventory.ts` and on the privacy page) so a reload keeps it, read
  through `useSyncExternalStore` (`offline-tick-queue-store.ts`).
- **Replay**: on the `online` event, and on opening a list with entries
  left over, each entry is sent in order through `replayTickAction(itemId,
  purchased)`. That action toggles only when the row differs from the wish,
  so a repeat or a row someone else already ticked is a no-op, and a row
  deleted meanwhile (or foreign to the household) answers `{}`, skipped
  silently. A request that never arrives stops the replay and keeps the
  rest; an answer with an error drops that entry with the "couldn't save"
  toast. The page is then refreshed to show what the server holds. An entry
  queued while a replay runs is sent in the same pass.
- **Adds** (UX-36b): with no connection, or while anything is already
  queued, rows typed in the smart add line (typed, picked from the
  dropdown or spoken; the barcode scan needs the server and stays online)
  join the same queue under the same `localStorage` key, one entry per row
  in the order typed (`{ kind: "add", key, listId, row }`; `key` is local
  to the queue and never sent). They show at once under the add line as
  read-only pending rows (`OfflinePendingAdds`: dashed, a "Waiting" badge,
  in a list named "Waiting to be added") and in the chip's count. The
  replay sends each through `smartAddShoppingListItemsAction(listId,
  [row])`, the online add's own action, so its "already on the list"
  dedupe is the merge rule: the same name added offline on two phones, or
  one already on the list, ends as one row. An add the server refuses (its
  list completed or deleted meanwhile) is dropped with a toast naming it
  ("“Milk” wasn't added to the list", the reason underneath).
- **Logout** (`useLogout`) deletes the cached list and clears the queue
  (`src/lib/shopping/offline-cache.ts`) before it asks the server, so one
  that never arrives has cleared both too (UX-225). Changing the password and
  deleting the account sign the user out as well, and clear both once the
  server has done it (`src/lib/sign-out-cleanup.ts`).
- Covered by `e2e/shopping-offline.spec.ts` (offline tick, chip, back
  online, persisted after reload; an offline add shown pending and in the
  chip, saved once after reload, with a name already on the list deduped;
  offline reload of a visited list) and the `replayTickAction` and queue
  unit tests.

### Dropped requests on the shopping list (UX-234)

The offline queue above only starts when the browser knows it's offline. In
a shop it often says it's online while requests don't arrive, so any other
request on a list or the overview that never gets through leaves the page or
dialog on screen, with what was typed and every button usable again (M5, M8).

- **What it says.** Mostly `shoppingList.saveFailedToast` ("Couldn't save
  that. Check your connection and try again."). A lost request and a lost
  answer look the same, so where a repeat would count twice the message is
  true either way and asks to check first: `addUnconfirmed` for the add line,
  its barcode scan and the Add item form (Home's included), since a repeat
  tops up the row; `listUnconfirmed` for New list, Use template and "Start
  next list", since each call makes another list. Nothing is resent or queued
  by itself.
- **The add line** puts the text back unless something new has been typed.
- **Taps** go through `settleOptimisticAction`. A buy-again chip comes back.
- **Undo and Change on a toast** use `undoToastAction`: the error toast
  carries the same button. The Undo of a move that merged two rows is the
  exception (`moveItem.undoUnconfirmed`): repeated, it would take the amount
  off twice, so it asks to check both lists and has no second Undo.
- **Completing a list** whose answer was lost can be retried: the retry says
  it was already completed and has no Undo (see "Completing twice logs once").
- **Dialogs stay open with their values.** Forms use `useDialogFormAction`
  and `useKeptFormValues`; dialogs that save from a button (edit item, Move
  to list, Match all, Put away, the amount to log) use `useDialogError`.
  Closed before the save fails, they toast instead. The complete-list
  confirm, the amount to log and "New category" now close once saved, not on
  the tap. Share shows its own error line, and opening it again retries.

`e2e/ux-234.spec.ts` drops the request for these, except the barcode scan and
the two "Change" buttons, and the answer for the add line, New list, Use
template, a merge's Undo, completing a list and its Undo.

### Browser floor (UX-29)

The minimum browser is whatever renders the design tokens: `oklch()` and
`color-mix()`, i.e. Safari/iOS 16.4+ or a current Chrome, Edge or Firefox.
`BrowserFloorNotice` (`src/components/pwa/browser-floor-notice.tsx`,
rendered in the root layout) probes exactly those two features via
`CSS.supports` and shows an update banner below the floor — nothing at or
above it. Covered by `e2e/ux-29.spec.ts` (with `CSS.supports` stubbed off),
alongside the theme-color metas, tap highlight, reduced motion and both
Apple-mobile cards.

## Weekly digest email (GAP-27)

An opt-in email, sent once a week, summarizing each household the recipient
belongs to. It reuses the in-app recaps' own calculators rather than
approximating them, so the email never disagrees with the app.

- **Opt-in, per user, off by default** (`User.weeklyDigestEnabled`): email
  is a higher-commitment channel than the bell or push. Toggled from the
  "Weekly digest email" card on `/dashboard/profile`
  (`WeeklyDigestSetting`, `setWeeklyDigestEnabledAction` in
  `src/lib/actions/digest.ts`, session user only). Only **verified**
  addresses (`emailVerifiedAt` set) are ever mailed; the card says so when
  the toggle is on for an unverified address. A member of several
  households gets one digest per household.
- **Schedule**: `GET /api/cron/weekly-digest`, triggered by `vercel.json`'s
  second cron (`0 16 * * 0`, Sunday 16:00 UTC, so the Monday-start week is
  nearly over) and protected by the same `CRON_SECRET` bearer check as
  `/api/cron/sync-notifications` (see DEPLOYMENT.md, "Scheduled jobs").
  With `RESEND_API_KEY` unset the route is a successful no-op and reads
  nothing. Households are processed `DIGEST_BATCH_SIZE` (10) at a time with
  `Promise.allSettled`, so one failing household doesn't stop the rest, and
  only households with at least one opted-in, verified member are loaded.
- **Content** (`src/lib/weekly-digest-content.ts`, pure): each section appears
  only when it has something to say, and **no email is sent at all** when
  every section is empty.
  - *Meals*: distinct recipes on the menu over the last 7 days, via
    `computeMealVarietyRecap` with a 7-day window (the in-app card uses 30;
    a weekly email shouldn't re-announce the same dinners four times).
  - *Done this week*: `computeWeeklyTaskRecap`'s completer groups, with the
    Tasks page's guardrail intact (names and titles, never counts or a
    ranking). Unattributed completions show as "Someone".
  - *Use it up*: in-stock items classified by `getExpiryStatus` (the
    inventory badge's own thresholds) as past their date or expiring within
    `EXPIRY_WARNING_DAYS`, estimated dates marked "(estimated)".
  - *Household budget*: this month's household "Remaining after expenses
    and savings" headline and its healthy/tight/over line, computed exactly
    as the Budget page does (`computeTemplateStatuses` +
    `computeSafeToSpend` over the same 12-month lookback, and the same
    due and overdue planned bills, see "Planned bills"). It comes from
    `loadHouseholdSafeToSpendResult` (`household-safe-to-spend.ts`), the
    loader behind Home's `loadHouseholdSafeToSpend` too (MAINT-144), so the
    email and Home show the same number whatever day the budget month
    starts on. Left out when the household has no categories, or nothing
    logged or due this month.
  - Lists are capped at 10 entries with "…and N more". All user-entered
    text is HTML-escaped.
- **Language**: each recipient's stored account locale (`User.locale`, the
  same preference the app UI follows), falling back to English for an
  unrecognised value.
- **Idempotency** (`WeeklyDigestSend`, unique on user + household +
  `weekKey`, the week's Monday in UTC): the cron claims a row *before*
  sending, so a retried or duplicated invocation in the same week hits the
  unique constraint and skips that recipient. A failed send releases its
  claim so the next run retries. If the process dies between claim and
  send, that person misses one week rather than getting a duplicate. A
  week with nothing to say records nothing. Rows older than 35 days are
  pruned on each run.
- **Unsubscribe without logging in**: every email carries a signed token
  (`src/lib/digest-unsubscribe-token.ts`, HMAC-SHA256 over the user id,
  keyed on `AUTH_SECRET` with a purpose prefix, stateless and non-expiring;
  no new env var). It's used two ways:
  - The `List-Unsubscribe` / `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
    headers (RFC 8058) point at `/api/digest/unsubscribe/[token]`. Its POST
    unsubscribes immediately, which is what the mail client's own
    Unsubscribe button sends. Its GET only redirects to the page below,
    because mail scanners prefetch links and a mutating GET would switch
    people off unasked.
  - The footer link opens `/unsubscribe/[token]` (public), which
    auto-submits a Server Action on load (`unsubscribeFromDigestAction`,
    same pattern as `/verify-email/[token]`). One click in the email is
    enough, and nothing changes during render.
  The route won't send anything if `AUTH_SECRET` is missing, since every
  email must carry a working unsubscribe link.

## Conventions

- A date input's default for "the user's own calendar day" comes from
  `toLocalDateKey` / `todayLocalDateKey` in `src/lib/local-date.ts` (local
  time zone). Meal-planning's `toDateKey` is the UTC day, for dates stored
  at UTC midnight; don't use it for a wall-clock "today".
- Server Actions live next to the routes that use them
  (`src/app/dashboard/<feature>/actions.ts`) or in `src/lib/actions/` when
  shared across routes (auth, household). Every action re-derives the
  household from the session via `requireHousehold()` — never accepts a
  household id from the client. Every export of a `"use server"` file is a
  client-callable endpoint, so each must be named `…Action` or be one of the
  token-gated readers allowlisted in `src/lib/use-server-exports.test.ts`
  (`getShoppingListByShareToken`, `getInvitationForDisplay`); helpers that
  take a household id (`resolveShoppingExpenseCategory`,
  `isHouseholdStepSkipped`) live in plain server modules under `src/lib/`.
  That test fails `npm test` otherwise.
- Actions bound to a `<form>` follow the `(prevState, formData) =>
  Promise<ActionState>` shape (`ActionState = { error?: string }`) for use
  with `useActionState`. Actions triggered by a plain click (toggle, delete,
  quantity +/-) are called directly from a `useTransition` callback instead.
- **Ticking is instant (UX-14).** The taps people make in a row, often on
  weak in-store signal, show at once and never wait on (or grey out
  behind) an earlier save, so ticking three items shows all three straight
  away. A re-tap before the server answers undoes the first. Each tap has
  one owner:
  - *Shopping-list ticks* (`ShoppingRow`, and the Next up dock): the
    list's tick overlay in `ShoppingListClient`
    (`src/lib/shopping/tick-overlay.ts`, see UX-37 under "Shopping mode").
  - *Task ticks* (`TaskItemRow`) and the shopping list's, the task list's
    and inventory's confirmed deletes: the list's local marks
    (`useLocalRowChanges`, see UX-33 under "Motion and view transitions").
  - *The share page's checkbox* (`SharedRow`) and *the inventory −/+
    stepper* (`QuantityStepper`): a per-row `useOptimistic` in the row's
    own `useTransition`, the stepper going through the server's own
    `nextQuantityAfterDelta`. Neither moves a row.

  The list-level owners are plain state rather than `useOptimistic`:
  React 19 entangles concurrent async transitions, so an optimistic tick
  only rolled back once every save in flight had settled. In both, each
  save settles on its own: a failure puts its row back at once, and a
  success holds until the next server list, which then wins. A ticked row
  moves at tap time. On an `ACTIVE` shopping list it animates out of its
  aisle into "In the cart"; a task glides to "Completed". So the move
  follows the tap and isn't counted as layout shift, however slow the save.
  Every tick's save goes through `settleOptimisticAction` (`src/components/shared/`):
  when the action returns `{ error }`, or the request never arrives
  (offline, a dropped connection, which used to reach the error boundary),
  it toasts and the row goes back. Next's redirect signal is re-thrown, so
  an expired session still lands on login. The steppers are named
  "Decrease {name}" / "Increase {name}". Covered by
  `e2e/optimistic-ticking.spec.ts`, which holds every Server Action
  request, ticks three rows, checks all three before any answer, then
  releases and reloads, and by `e2e/shopping-mode.spec.ts` and
  `e2e/motion.spec.ts`.
- **A failed submit keeps what the user typed (UX-13).** React 19 resets an
  uncontrolled `<form action>` once the action settles, even when it came
  back with `{ error }`. Forms whose fields are uncontrolled use
  `useKeptFormValues([...names])` (`src/components/shared/use-kept-form-values.ts`):
  its `onSubmit` records the listed fields' values as the form is
  submitted, and each field reads `defaultValue={kept.values.x ?? fallback}`,
  so the reset lands on what was typed. It's client-side, so the actions'
  return types are unchanged. The names are an allowlist and never
  include a password: password fields still clear after an error (so the
  reset-password form, which has nothing else, is unchanged). A dialog
  calls `kept.reset()` when it reopens. Used by signup, login, forgot
  password and the first household's name (UX-210), the switcher's create
  dialog (UX-220), the invite sign-up
  form, the display-name, new-email, Swish number and token-name forms on
  the Profile (UX-225), add/edit
  item (quantity, low-stock threshold, expiry, use-within). The budget
  and meal-planning dialogs cancel the reset instead (`keepFormOnReset`, UX-222,
  UX-237; see "Dropped requests on the budget pages"). After a *successful* "save & add another", the
  add-item dialog calls `kept.keep(["quantity", "lowStockThreshold"])`:
  those carry into the next item, while expiry and use-within go back to
  blank (so AUTO-7 can still estimate the next item's expiry). Covered by
  `e2e/form-errors.spec.ts`.
- **A half-filled signup survives a reload (UX-211, DESIGN.md M8).** On a
  phone the usual mid-signup interruptions (the inbox, a password manager,
  a call, Android discarding the tab) used to end in an empty form. `/signup`
  and the invite sign-up at `/join/<token>` keep a draft in `sessionStorage`
  under `auth.signupDraft` (`SIGNUP_DRAFT_STORAGE_KEY`) through
  `useSessionDraft(key, names)` (`src/components/shared/use-session-draft.ts`):
  every input saves the listed fields, and right after hydration each saved
  value fills its field if it's still empty. The names are an allowlist
  (`displayName`, `householdName`, `email`; the invite form has no
  household), so neither password is ever stored, and a stored value under
  any other name is ignored on restore. The key is typed to
  `DraftStorageKey` in `src/lib/cookie-inventory.ts`, whose `StorageKind`
  now includes `"sessionStorage"`: the entry is necessary storage, and the
  privacy page's card labels it "Session storage" / "Sessionslagring" and
  says what's kept, never the password, and that it lasts until the
  account is created or the tab closes. The form clears it as soon as the
  account exists (`status: "verification-sent"`). Restoring writes the DOM
  value instead of `defaultValue`, so it leaves `useKeptFormValues`'s
  reset values alone. Covered by `e2e/signup-draft.spec.ts` and
  `use-session-draft.test.ts`.
- **Signup and login errors sit next to the field (UX-59).** Both forms
  are `noValidate` and check in the browser first
  (`src/components/auth/signup-form.tsx`, `login-form.tsx`): a missing
  name, bad email, password under 8 characters or a password mismatch is
  worded in the page's language under its field (`FieldError`, `role="alert"`),
  the field gets `aria-invalid` and `aria-describedby`, and focus goes to the
  first one. A blocked submit never runs the action, so nothing is reset:
  a mismatch keeps the first password. The signup password field always
  shows "At least 8 characters". Server rejections come back with a
  `field` (and `code: "email-taken"`) in `SignupState`: the error shows
  under that field and takes focus. A taken email also offers Log in
  (prefilled with the email) and Forgot password links. A wrong login
  password is shown under the password field, which takes focus; the email
  is kept. Server messages come back in the request's language (UX-16, MAINT-7). Covered by
  `e2e/auth-field-errors.spec.ts`.
- **Inventory item form errors sit next to the field (UX-183).** The
  add/edit item dialog (`src/components/inventory/add-item-dialog.tsx`) is
  `noValidate` and checks name and quantity in the browser first: an empty
  name or quantity is worded in the page's language under its field
  (`FieldError`, `role="alert"`), the field gets `aria-invalid` and
  `aria-describedby`, and focus goes to the first. A blocked submit never
  runs the action, so nothing typed elsewhere is reset; the message clears
  as soon as the field is edited. The rest of the app's forms still use
  bare `required` (follow-up in BACKLOG.md). Covered by
  `e2e/inventory-field-errors.spec.ts`.
- **Budget dialog errors sit next to the field (UX-183b, first slice).**
  Add/edit transaction, recurring item and planned bill/income
  (`transaction-dialog.tsx`, `recurring-template-dialog.tsx`,
  `planned-expense-dialog.tsx`, on both budgets) are `noValidate` and use
  `useRequiredFields` (`src/components/shared/use-required-fields.ts`, the
  UX-183 pattern as a hook): a missing name, amount, category (the chips) or
  date is worded in the page's language under its field (`FieldError`,
  `role="alert"`, `budget`/`personalBudget` `nameRequired`, `amountRequired`,
  `categoryRequired`, `dateRequired`), the field gets `aria-invalid` and
  `aria-describedby` (on the chip group for the category), focus goes to the
  first, and editing a field clears its message. A blocked submit never runs
  the action, so nothing typed is lost. The recurring item and planned bill
  dialogs check their category combobox the same way (UX-207): the message
  sits under it, the combobox input and its group get `aria-invalid`, and
  picking a category clears it, so a missing category no longer takes a
  round trip to come back at the foot of the sheet. Covered by
  `e2e/budget-field-errors.spec.ts`. The other budget forms and the rest of
  the app still use bare `required` (follow-up in BACKLOG.md).
- **Profile and password-reset form errors sit next to the field (UX-183b,
  second slice).** The display name, email and password forms
  (`src/components/profile/`) and the forgot and reset password forms
  (`src/components/auth/`) are `noValidate` and use `useRequiredFields`: a
  missing (or all-space) display name, new email, current password, new
  password, confirmation or reset-request email is worded in the page's
  language under its field (`FieldError`, `role="alert"`, the forms'
  `nameRequired` / `newEmailRequired` / `currentPasswordRequired` /
  `newPasswordRequired` / `confirmPasswordRequired` / `emailRequired` keys),
  the field gets `aria-invalid` and `aria-describedby`, focus goes to the
  first, and editing a field clears its message. A blocked submit never runs
  the action, so nothing typed is lost. Format, length and match rules are
  still the server's, which words them in the user's language. Covered by
  `e2e/profile-auth-field-errors.spec.ts` (the reset form with a token the
  spec inserts).
- **Task and household form errors sit next to the field (UX-183b, third
  slice).** The task add/edit dialog (`tasks/task-form-dialog.tsx`), the
  create-household dialog (`household-switcher-menu.tsx`), the no-household
  page's create form (`create-first-household-form.tsx`), the owner's rename
  card (`rename-household.tsx`) and the invite sign-up form
  (`join-signup-form.tsx`) are `noValidate` and use `useRequiredFields`: a
  missing task title, household name, display name, email, password or
  confirmation is worded in the page's language under its field (`FieldError`,
  `role="alert"`; the `tasks.titleRequired`, `household.switcher.nameRequired`,
  `household.rename.nameRequired`, `auth.noHousehold.householdNameRequired`
  and `auth.join.*Required` keys), the field gets `aria-invalid` and
  `aria-describedby`, focus goes to the first, and editing a field clears its
  message. The task dialog's Add / Save button is no longer disabled while the
  title is empty (it still is for a one-person rotation), so the message can
  appear. A blocked submit never runs the action, so nothing typed is lost.
  Covered by `e2e/household-tasks-field-errors.spec.ts` (all but the
  no-household form, which needs a user with zero households).
- **Meal planning form errors sit next to the field (UX-183b, fourth
  slice).** The recipe form (`recipe-form-dialog.tsx`: name and portions),
  the save-week-as-template dialog (`plan-template-dialogs.tsx`: name), Add
  to plan, Move meal and the bulk Move dialog (date) are `noValidate` and use
  `useRequiredFields`: a missing field is worded in the page's language under
  it (`FieldError`, `role="alert"`; `mealPlanning.recipeNameRequired`,
  `servingsRequired`, `dateRequired` and `mealPlanning.templates.nameRequired`),
  gets `aria-invalid` and `aria-describedby`, focus goes to the first, and
  editing a field clears its message. The recipe form only checks on its
  first step; the ingredient-review step submits what step one validated.
  `missing-diet-badges.tsx` has no form field (it only renders badges).
  Covered by `e2e/meal-planning-field-errors.spec.ts` (recipe form and
  template dialog; the date fields can't be emptied through a controlled date
  input, so they share the hook untested).
- **An empty custom meal name is flagged under the field (UX-204).** In the
  Add and Edit meal sheet (`meal-entry-dialog.tsx`), choosing "Custom meal…"
  and tapping Add or Save with no name no longer posts: the form is
  `noValidate` while the custom source is chosen and `useRequiredFields`
  checks `freeformName`, so `mealPlanning.customMealNameRequired` ("Enter a
  name for the meal") shows right under Meal name (`FieldError`,
  `role="alert"`), the field gets `aria-invalid`, `aria-describedby` and
  focus, and the ingredients and note typed so far stay. Typing a name,
  switching the dish or closing the sheet clears it. Before, the server's
  form-level "Choose a recipe or enter a meal name" landed under the note
  field, below the fold of the sheet on a phone. With a recipe chosen the
  form keeps the browser's own check of the portions number; submitting with
  nothing chosen still gets the server's form-level message. Covered by
  `e2e/meal-planning-field-errors.spec.ts`.
- **Inventory unit dialog errors sit next to the field (UX-183b, fifth
  slice).** The item page's Change unit dialog (`change-unit-dialog.tsx`:
  new unit and factor) and Add/Edit conversion dialog
  (`item-units-and-usage.tsx`: unit and amount) are `noValidate` and use
  `useRequiredFields`: a missing field is worded in the page's language under
  it (`FieldError`, `role="alert"`; `itemPage.errors.emptyUnit`/`factor` and
  `itemPage.conversionDialog.unitRequired`/`amountRequired`), gets
  `aria-invalid` and `aria-describedby`, focus goes to the first, and editing
  a field clears its message. Their Save buttons used to be disabled until the
  numbers made a plan, which left no click to explain what was missing; they
  are now disabled only while saving, and an amount that is filled in but
  unusable shows `conversionDialog.amountInvalid` (Change unit keeps its
  existing preview alert). `ComboField` takes `invalid`/`describedBy` for
  this, and the hook gained `clearField` for a combobox pick. Covered by
  `e2e/inventory-unit-field-errors.spec.ts`.
- **Remaining budget form errors sit next to the field (UX-183b, sixth
  slice).** The Add and Edit category dialogs (`category-manager.tsx`, on both
  budgets: name), Clear debt (`household-balances.tsx`: amount and date) and
  the personal budget's Log payment / shared-expense dialog
  (`log-shared-expense-dialog.tsx`: amount and date) are `noValidate` and use
  `useRequiredFields`: a missing field is worded in the page's language under
  it (`FieldError`, `role="alert"`; `categories.nameRequired`,
  `balances.amountRequired`/`dateRequired`, and the personal budget's existing
  `amountRequired`/`dateRequired`), gets `aria-invalid` and `aria-describedby`,
  focus goes to the first, and editing a field clears its message; closing a
  dialog clears them. A blocked submit never runs the action, so nothing typed
  is lost. (In Log payment an empty amount already disables Log expense,
  since the split no longer adds up, so in practice the date is what gets
  flagged there.) `transaction-list.tsx` has no required field (only a comment
  mentions the word). Covered by `e2e/budget-field-errors.spec.ts`.
- **Shopping form errors sit next to the field (UX-183b, last slice).** The
  list's Rename dialog (`rename-list-dialog.tsx`) and Save as template dialog
  (`list-templates.tsx`) are `noValidate` and use `useRequiredFields`: a
  cleared name is worded in the page's language under it (`FieldError`,
  `role="alert"`; `shoppingList.renameList.nameRequired` and
  `shoppingList.templates.nameRequired`), gets `aria-invalid` and
  `aria-describedby`, takes focus, and editing it clears the message;
  opening or closing the dialog clears it too, since both stay mounted while
  closed. With this, no form in the app relies on the browser's own
  "Please fill out this field." bubble any more: every field marked
  `required` sits in a `noValidate` form that words its own message (UX-59's
  login and signup forms keep their own validation). Covered by
  `e2e/shopping-field-errors.spec.ts`.
- **Invite and reset-password forms check the password in the browser
  (UX-194).** `join-signup-form.tsx` and `reset-password-form.tsx` give
  their `useRequiredFields` rules an `invalid` check (the hook's
  `findFieldProblems`, run only on a field that isn't empty): a password
  under 8 characters, a confirmation that differs and, on the invite form,
  a malformed email (`src/lib/email-pattern.ts`, shared with `/signup`) are
  worded under their field in the page's language (`auth.join` /
  `auth.resetPassword` `passwordTooShort`, `passwordsDontMatch`,
  `emailInvalid`), with `aria-invalid`, `aria-describedby` and focus on the
  first. The submit is blocked before the Server Action runs, so React
  never resets the form and both passwords stay as typed. Both forms show
  "At least 8 characters" under the password field from the start
  (`passwordHint`), and it describes the field. A blocked submit hides the
  last server error line. The server still validates everything; a
  rejection only it can find (a taken email, an expired link) still comes
  back as the one line above the button. Covered by `e2e/ux-194.spec.ts`.
- Auth.js `signIn`/`signOut` calls that redirect must not be wrapped in a
  `try/catch` that swallows the redirect — only catch `AuthError` specifically
  and re-throw everything else (see `src/lib/actions/auth.ts`).
- All new user-facing text goes through the `dict` prop (English + Swedish)
  — see "Internationalization". Don't hardcode strings in JSX.
- **Every action input is bounded (SEC-7).** `next.config.ts`'s 6 MB
  `bodySizeLimit` applies to *every* Server Action, not only the photo
  scans it was raised for, so it's a backstop rather than a limit: each
  action caps its own input. Arrays of rows are capped at 300 — list
  import/paste, templates (`MAX_TEMPLATE_ITEMS`), bulk item create,
  `registerReceiptAction`'s lines and the meal-plan bridge's ingredient
  rows — and sub-recipe rows at 50, since each unique one costs its own
  `wouldCreateCycle` graph walk. `bulkUpdateFieldAction`'s ids are capped
  looser, at 1 000: the inventory table's header checkbox selects every
  item the household has, so that cap has to clear a whole pantry. Every
  free-text field and number has a `.max()` too (120 for names, 20 for
  units, 1 000 000 for prices). A payload over a row-count cap is rejected
  outright; a single row over a per-field cap is dropped where the
  surrounding code already filters invalid rows.
- **Single-use tokens are single-use, and hashed (SEC-8).** Redeeming an
  invite (`acceptInviteAction`, `joinViaInviteSignupAction`), a password
  reset or an email verification claims the row with
  `updateMany({ where: { id, usedAt/acceptedAt: null } })` as the first
  statement of its transaction and aborts on `count === 0`, so two
  concurrent requests can't both redeem it. Reset and verification tokens
  are stored as `sha256(token)` (`hashToken` in `src/lib/token-hash.ts`) in
  the existing `token` column; only the emailed link carries the raw UUID,
  so a read-only DB leak can't be turned into a reset URL. Reset and
  verification tokens issued before this change stopped working (they lived
  an hour, 36 hours for verification; users just request a new link).
  Invitation tokens are hashed the same way (SEC-16): `createInviteAction`
  writes `hashToken(raw)` and returns the raw token, which the invite dialog
  shows and hands back to `sendInviteEmailAction` for the email, or to
  `createInviteAction` to ask whether it still works (UX-241) (the
  pending-invites list and the data export never read the column).
  `getValidInvitation` and `sendInviteEmailAction` hash the token before the
  lookup, and the emailed URL is built from the raw token passed in. The
  data migration `20261215030000_hash_invitation_tokens` hashed every
  pending invite in place (`encode(sha256(convert_to(token, 'UTF8')),
  'hex')`, the same value `hashToken` gives), so links already sent kept
  working; accepted invites kept their old value, since they can't be
  redeemed again. `e2e/invite-join.spec.ts` walks the round trip: the
  owner makes the link, and the invitee opens it in a browser context of
  its own with no session. Clearing the owner's cookies instead isn't a
  logout: the household page's nav-link prefetches were still answering,
  and every response re-sent the Auth.js session cookie (a prefetch's no
  longer does, since BUG-8, but other requests' still do), so one that
  landed after the clear signed the owner back in and `/join` showed the
  signed-in "Join household" form, not the signup (MAINT-136, reproduced
  1 in 30 locally, the trace showing the prefetch's `Set-Cookie`).
- Base UI's `<Select.Value>` (`SelectValue` in `src/components/ui/select.tsx`)
  renders the raw selected `value` as text by default — it does **not** look
  up the matching `SelectItem`'s label. Any `Select` whose `value`s aren't
  already human-readable (e.g. a sentinel like `"__all__"` for "All
  categories") needs an explicit `children` render function on `SelectValue`
  mapping value → label (see `InventoryClient`'s filter selects), or it'll
  silently render the sentinel/id instead of the intended text.
- `SelectValue` is a `block truncate` element (UX-2): a selected label wider
  than its trigger ends in an ellipsis instead of being clipped mid-word.
  `text-overflow` only works on a block box, so don't put `flex` back on
  it; if a value ever needs an icon next to the text, wrap the text in its
  own `truncate` span. Covered by `e2e/select-ellipsis.desktop.spec.ts`.
  A trigger that shows a "label: value" pair should size to its content
  (UX-199) so the ellipsis never eats the value.
- **200% text size (UX-9)**: with the root font-size doubled (Android "Font
  size", iOS Larger Text in the installed app) no page scrolls sideways on a
  phone. Rows of fixed-width siblings wrap (`flex-wrap`: shopping item
  controls, inventory card actions and stepper, meal planner header, landing
  header), grids use `minmax(min(16rem,100%),1fr)` so a column never exceeds
  the screen, user-text buttons (`Merge into <name>`, landing CTAs) opt out of
  `Button`'s `whitespace-nowrap` with `h-auto whitespace-normal`, and
  bottom-nav labels stay on one line and truncate with an ellipsis (UX-150;
  the old `break-words hyphens-auto` split names mid-word, "Overvi/ew"). The
  two long names show `nav.shoppingListShort` / `nav.mealPlanningShort`
  ("Shopping", "Meals"; "Inköp", "Mat") in the bar, with the full name as
  the link's `aria-label`, so nothing is clipped at 320 px (UX-151).
  The inventory phone card's name line wraps to two lines (`line-clamp-2
  break-words`) instead of truncating to one (UX-180), because `title` never
  shows on a touch screen. It switches on with a container query on the row
  (`@max-[14rem]`, a rem threshold so it trips only at large text); at normal
  size the line stays one truncated line, which keeps the eight-rows-per-screen
  rule. The desktop table keeps `truncate` + `title`.
  Guarded in `e2e/text-size.mobile.spec.ts` (20-character name, en and sv).
  The "Get set up" step cards (UX-152) are size containers that stack (icon
  tile above the text, chevron hidden) below 15 rem wide; the threshold is in
  rem, so it only trips at large text, where a title takes at most two lines
  and a card stays under half the screen (`e2e/overview.spec.ts`).
  `BottomNav` publishes its measured height as `--bottom-nav-h` (default in
  `globals.css`: 3.75rem + the capped safe-area inset), and everything docked
  above the bar (floating primary action, bulk bars, shopping mode, the cookie
  strip, `<main>`'s bottom padding) offsets by that variable, never a fixed
  `bottom-` value. Covered by `e2e/text-size.mobile.spec.ts`, which sets
  `html { font-size: 200% }` and runs `expectNoHorizontalOverflow` on every
  route in `e2e/routes.ts`, in English and Swedish.
  **Swedish on budget and shopping (UX-160)**: `PageTitle` sets `hyphens-auto`
  (with `<html lang>`), so "Hushållsbudget" hyphenates instead of breaking
  mid-word. Its H1 is also `min-w-0`: the shopping list and inventory item
  pages put it in a flex row, and a flex item never shrinks below its
  min-content width (which `break-words` doesn't reduce), so one unbroken
  word in a name used to widen the whole page on a phone
  (`e2e/shopping-long-names.spec.ts`). `TextScaleFlag` (dashboard layout) sets `data-large-text` on
  `<html>` while the root font-size is past 24 px (150 % text), read in
  Tailwind as the `large-text:` variant (`globals.css`); a media query can't
  see it. Above that, `PrimaryAction` (always capped at 60 % of the screen)
  drops a trigger that has an icon to a 48 px icon circle, its label kept as
  the accessible name (`font-size: 0`), and the smart-add bar's mic, scan and Add
  buttons become 44 px (px, not rem) so the field keeps its width. On a
  phone above 150 % text `NextUpDock` collapses to ring + count when `main` is
  shorter than three times the dock's expanded height (twice still left a half-covered row
  between the add bar and the dock at 200 %); every row it hides is in the list,
  M7). Covered by the "budget and shopping list at 200% text" specs in
  `e2e/text-size.mobile.spec.ts`: the month switcher stays uncovered, the pill
  stays small, the field stays 220 px+ wide and a list row stays above the
  dock.
  **Inventory title (UX-215)**: the Inventory header is the one that stays a
  row on a phone, with the ⋯ actions button beside the title. Above 150 % text
  it stacks (`large-text:max-sm:flex-col`) and the button drops below, so the
  title has the full width and stays on one line at its full size instead of
  breaking mid-word ("Inventor/y"). Covered in `e2e/text-size.mobile.spec.ts`
  (en and sv).
  **Budget names and amounts (UX-224)**: on the budget Overview and Insights a
  name never gives way to the amount beside it. In the over-limit rows, the
  savings goals, Safe to spend's arithmetic, "at a glance", the donut's key
  and the category rows the name wraps in full (`break-words`, no `truncate`)
  and keeps at least 7rem (`grow basis-28` in a `flex-wrap` row); with less
  room than that the amount drops under it, right-aligned. Safe to spend's
  split legend is two columns only where each is 14rem, so one on a phone. A
  due recurring or planned bill's actions move to their own line when the
  card's list is under 16rem wide (a container query in rem, so it trips at
  large text and not on a 320 px phone at normal text), and that card's "All
  bills & income" link, Insights' Expenses/Income/Savings switch and the bar
  charts' readout wrap rather than run past the edge. The projection's "Today"
  and "Month end" labels become two plain lines at large text. The Safe to
  spend
  figure and the total in the donut's hole size themselves to their box
  (`amountFontSize`, `src/lib/amount-font-size.ts`, shared with Home's
  tiles). Covered in `e2e/text-size.mobile.spec.ts` with a seeded budget, at
  200% text and at 320 px, en and sv.
  **Notifications and Home's warnings (UX-226)**: a notification's message is
  never clamped, on the history page or in the bell. On the history page it
  keeps at least 12rem (`min-w-[min(12rem,100%)]` in a `flex-wrap` row), and
  with less room than that the time and the unread dot drop under it. The
  bell's panel and the phone's "More" menu around it are never wider than the
  screen, so the panel's ✕ stays in reach at 200% text. Home's "Missing …" line and low-stock line keep 11rem, capped at
  their row, so they wrap inside the card instead of being cut off at its
  edge. Covered in `e2e/text-size.mobile.spec.ts` with a seeded alert and
  dinner, at 200% text and at 320 px (en and sv), and in
  `e2e/ux-226.desktop.spec.ts` for the sidebar's bell (`desktop`, `tablet`
  and `landscape`). Both measure what has to be in view in the bell's
  panel against the panel's edges and the screen's (`cutOff`, `e2e/ui.ts`),
  not with `toBeInViewport({ ratio: 1 })`, which a panel on fractional
  pixels can miss by a rounding step (MAINT-141).
  **Toasts (UX-229)**: Sonner's stylesheet sizes a toast in px, so the
  `[data-sonner-toast]` rules in `globals.css` set it again in rem: title,
  description and buttons are `text-body` (14 px at normal text, 28 px at
  200%), and the icon's slot and the gaps grow with them, so the icon never
  covers the message. The text keeps at least 8rem beside the icon, and a
  button with less room than its label next to that drops to its own row,
  right-aligned. Two buttons (Undo + "Plan leftovers") always sit
  below the text, side by side or, at large text, stacked. On touch a button is still at least 44 px. Covered in
  `e2e/text-size.mobile.spec.ts` at normal and 200% text, en and sv.
  **Sign-up, login and invite cards (UX-230)**: the long-labelled buttons
  ("Create your household", "Resend verification email" after signing up,
  joining or an unverified login, "Create account & join", "Join household")
  take
  `wrappingButtonClass` (`src/components/ui/button.tsx`), so the label wraps
  and the button grows, with the usual height as its floor. The login form's
  password label and "Forgot password?" go on separate rows when they don't
  fit side by side. A long name in the invite's title, and a long address or
  household name in the "account created" text, breaks inside the word rather
  than run past the card, which clips. The buttons, the label row, the
  invite's title and a long household name after joining are covered in
  `e2e/text-size.mobile.spec.ts` at 200% text, en and sv.
  **Bulk-add review rows (UX-232)**: the review step of Paste a list, Scan
  multiple, Scan a shelf and the shopping list's Import list shares
  `BulkReviewList`/`BulkReviewRow`
  (`src/components/shared/bulk-review-row.tsx`). Below `sm` the name has a
  line to itself, with quantity, unit (where the flow has one) and a 44 px
  ✕ under it; from `sm` a row is one line. The rows, and Scan multiple's
  queue, have no scroll box of their own: the dialog is the one scroller.
  Scan a shelf's "Not a match" is a real button. The two-way switches
  (Paste text / Upload CSV, and the shelf scan's mode) say which side is on
  with `aria-pressed`. An Import list request that gets lost keeps the rows
  and frees the button. The toast says the import couldn't be confirmed and
  to reload the list before trying again, since a lost answer looks the same
  and a second import would add every row twice. `e2e/ux-232.spec.ts` covers
  all four at the phone's own width and at 320 px, with the AI answer and
  the camera faked, and both kinds of lost import.
  **Recipe form and Cook mode (UX-238)**: in the recipe form the import
  address, name, ingredient unit and sub-recipe fields each keep a minimum
  width in a wrapping row, so with too little room a field or its neighbour
  drops to the next line instead of shrinking to nothing. The section
  headers wrap too, and long button labels wrap inside their button. In
  Cook mode the step timer's buttons wrap their label and lose their indent
  above 150 %, and a finished timer's button drops below its message when
  they don't fit side by side. On phones a step's number then sits above its
  text, which keeps the card's full width. Covered in
  `e2e/ux-238.mobile.spec.ts` at 200% text, 320 and 412 px wide, en and sv.
- Form fields never go below 16 px on touch screens (UX-10, UX-8): iOS zooms
  the page when a smaller field is focused, at any width (an iPad, a phone in
  landscape). `Input`, `Combobox`/`Autocomplete` input groups
  and `Textarea` use `text-base md:pointer-fine:text-sm`, `border-2`, and
  `max-sm:h-11 pointer-coarse:h-11` (44 px) for the single-line ones, so don't override a field with
  `text-sm` or a raw `<input>`. Covered
  by `e2e/form-control-sizes.mobile.spec.ts`, which also runs on the
  `landscape` and `tablet` projects.
- Suggestion rows and combobox buttons are 44 px on touch screens (UX-143):
  `AutocompleteItem` has `max-sm:min-h-11 pointer-coarse:min-h-11` like
  `ComboboxItem`, and `ComboboxTrigger` sets `h-11` there (`h-full` in the
  `h-11` group measured 42 px after the border). Covered by
  `e2e/suggestion-targets.mobile.spec.ts`: the unit picker's rows and the
  Match item toggle.
- Combobox options wrap a long name instead of clipping it (UX-184, M9):
  `ComboboxItem`'s label is `min-w-0 break-words`, so a long recipe, item or
  category name breaks onto more lines inside the list and stays clear of
  the check (`pr-8`). There is no line clamp: the list already scrolls, and
  the ending is often what tells two long recipe names apart. Covered by
  `e2e/ux-184.mobile.spec.ts`: an 80-character recipe name in the add-meal
  sheet's picker stays inside the list on Pixel 7 and at 320 px.
- Comboboxes keep their value readable on phones. An autocomplete field
  shows one 44 px button at a time below `sm`: the chevron while it's
  empty, the clear (×) once it has a value (clearing brings the chevron
  back). Form rows stack below `sm` so a combobox never shares a row with
  more than a short number field: category and location (inventory add
  and edit, the bulk-add review steps, the receipt's new-item draft) take
  a row each, and quantity + unit become a `6rem` quantity beside a unit
  that fills the row, with any third field wrapping under quantity
  (inventory add/edit, shopping edit item, receipt rows). A recipe
  ingredient's name gets its own row above quantity, unit and remove.
  Desktop layouts are unchanged. `e2e/form-field-room.mobile.spec.ts`
  fails if any combobox in those dialogs has under 120 px for its text.

## Loading skeletons

UX-42 (part). Every top-level dashboard feature route (inventory, shopping
list, tasks, budget, personal budget, household, meal planning,
notifications, profile, what's new) has a `loading.tsx` that renders
`PageSkeleton` (`src/components/dashboard/page-skeleton.tsx`): a
header block the height of the real title and subtitle, then a fixed-height
body (`cards`, `rows`, `table` or `narrow`) close to the page's shape. It
shows the moment a tab is tapped, and because the bottom bar's links are
prefetched when they enter the viewport, the skeleton is already on hand.
`src/app/loading-coverage.test.ts` fails when a dashboard feature route has
no `loading.tsx`. The nested detail pages (`shopping-list/[id]`,
`inventory/items`, `inventory/items/[id]`) have one too, with `PageSkeleton`'s
`back` prop adding the "back" link row they carry above the title; the
coverage test walks nested folders.

**Layout shift (UX-42).** `e2e/cls.spec.ts` reads the browser's
`layout-shift` entries (what Lighthouse's CLS is made of, ignoring shifts
within 500 ms of input) on desktop and the Pixel 7 profile, and fails above
0.05, for every dashboard route, two ways. A hard load covers the first
paint. A client navigation from another page with every RSC request
(`_rsc=`) held back 800 ms via `page.route` covers slow-network swaps: a
prefetched route (the bottom bar's links) shows its `loading.tsx` skeleton,
any other keeps the previous page, and either is replaced by the real page.
Every route measures under budget in both. What the spec cannot delay is the
server's own Suspense streaming inside one response, and Lighthouse itself
isn't in the toolchain, so a run against a deployed build stays the final
check. The household page (MAINT-31) has no Suspense boundaries at all:
its note, member list and notes board used to stream in behind fallbacks of
a different height (or none), which under load moved the settings cards
below them past the budget (0.0647), so it now arrives in one piece behind
`loading.tsx`. The inventory page (MAINT-102) is the same: its well-stocked
note, toolbar, manage-items link and table each streamed in behind their own
fallback, and on a loaded machine the browser painted them one at a time.
The note (no fallback) pushed the toolbar and table down a line, then the
real toolbar wrapped onto a second row that its one-row skeleton hadn't held
open and pushed the already-painted table down 36 px (0.298 on desktop). How
the toolbar wraps depends on the language and the data, so no skeleton can
reserve it; the sections all wait on the same cached query anyway, so the
page arrives whole. `src/app/loading-coverage.test.ts` fails if either page
gets a `<Suspense>` again. The two remaining `fallback={null}` slots above
content (shopping list `RepurchaseSuggestionsSection`, the layout's
email-verification banner) stay empty on purpose: each renders nothing in
the common case (no suggestion, an already verified email), so a
fixed-height placeholder would add a gap and a shift to every visit that has
nothing to show. The delayed-navigation measurement showed no shift from
them, so none was added; reserve height for one only if a measurement shows
it shifting.

**Pending buttons keep their width.** `PendingLabel`
(`src/components/ui/pending-label.tsx`) stacks the idle and pending labels
in one grid cell and hides the inactive one with `invisible`, so a submit
button reading "Saving…" is as wide as "Save changes" and nothing beside it
moves; only the visible label is in the accessibility tree. Used by the
text-swap submit buttons across the forms and dialogs;
`e2e/pending-button-width.spec.ts` holds the server action and checks the
width. Buttons that swap a spinner icon rather than text are unchanged.

### Mascot empty states (UX-38)

The squirrel mark (`src/app/icon.png`, the same raster as BrandBadge,
through `next/image`) heads the empty states that mean "nothing here
yet": no shopping lists, an empty shopping list, no inventory items (the
first-run panel, not "no matches"), no recipes, nothing prepped, no tasks,
and the empty notification history. `MascotEmptyState` in
`src/components/brand/mascot-empty-state.tsx` is the dashed box with the
64 px mark on top; each page keeps its own copy as children. The mark has
alt text ("Squirrel mascot" / "Squirrel-maskot", `mascotAlt` in each
feature's dict) because nothing beside it names it. Filter "no matches",
the bell dropdown, the catalog, scan queues and every budget surface stay
text-only: small inline empties would be noise, and money surfaces get no
mascot or celebration (PRODUCT.md Guardrails).

**One empty-state pattern, with the next step inside it (UX-50).** On a new
household every section and tab is the same thing: `MascotEmptyState`, one
line on why the section is worth using, and exactly one primary action
passed as its `action` prop, which places it through `PrimaryAction` (inline
under the copy from `sm`, floating at the bottom right on a phone, so
nothing may sit under it at 412 px). The page's own header `PrimaryAction`
is left out while the section is empty, so there is never a second primary:
Tasks (`AddTaskButton` renders nothing with no tasks; `TasksClient` gets
`emptyAction`), Shopping (the page counts lists; `ShoppingListsOverview`
gets `emptyAction`), Recipes ("New recipe"), Meal prep ("Record prep", which
is now a `PrimaryAction` like its siblings instead of a full-width sticky
bar) and the empty inventory ("Add item"; the quick-add row waits behind
"Or type several in a row", starter kits stay below the box, and the
header's own Add item and FAB only appear once there are items). Cook now
gets the mascot and a link button: "Add a recipe" (to the Recipes tab) with
no recipes, "Update your inventory" with recipes but none close to ready
(`PrimaryAction` styles links as the phone pill too). An empty planner week
is one empty state with "Add first dinner" (the same `MealEntryDialog`,
opened for today or the week's first day) instead of seven "+ Add meal"
cards; its copy names "Copy last week" and "Fill empty days" in the ⋯ menu
and, with no recipes yet, says to add a few first. A brand-new shopping
list hides "Register receipt" until it has a row (the add line is its one
action). Covered by `e2e/empty-states.spec.ts` (fresh empty household,
desktop and mobile, including a check that no control sits under the
floating button) and the planner specs that start from an empty week.
The first-dinner label is kept short ("Add first dinner" / "Lägg till
middag") so it fits on one line inside the phone pill's 60 % width cap at
320 px (UX-181, `e2e/ux-181.spec.ts`).

**The one celebration.** Ticking the last pending item on an `ACTIVE`
shopping list swaps the "All done" ring's tick for the mark, which rises
in once (motion-safe, so a still image under `prefers-reduced-motion`)
and holds. It's decided in the tap (`toggleItem`), not from the cleared
state, so opening a list that's already all ticked or deleting its last
row shows the plain tick. A failed save, or the list leaving the cleared
state, re-arms it. The mark sits over the progress ring as a sibling
because a `progressbar`'s children are hidden from screen readers. No
confetti, sound, haptics or counts. Covered by `e2e/ux-38.spec.ts`
(desktop and mobile).

## Motion and view transitions

UX-33. One set of motion tokens, used two ways: list rows move at tap time
and glide with FLIP animations, and navigations run as React
`<ViewTransition>`s on the browser's View Transitions API. Next 16.3's App
Router has those on by default, with no `experimental.viewTransition` flag
any more. A browser without the API swaps pages instantly.

**Tokens.** `globals.css` defines `--motion-duration-fast` (120 ms, exits),
`-base` (200 ms, entrances), `-slow` (320 ms, morphs) and `-spring`
(400 ms, moves), with `--motion-ease-out`, `-in`, `-in-out` and `-spring` (a
sampled damped spring as `linear()`, about 5% overshoot). They're plain
custom properties, not `@theme` entries, so Tailwind's own `ease-*`
utilities are unchanged. DESIGN.md's "Depth, motion and states" says what
each is for.

**List rows: moved at tap time.** A tick, an untick or a delete changes the
list the moment it's tapped, and the save follows in the background
(`useLocalRowChanges`, `src/components/shared/local-row-changes.ts`). This
replaces UX-14's "the box flips at once but the row stays put until the
server answers". When the server took over 500 ms, that later move counted
as layout shift. Now:
- The list keeps this device's unsaved ticks and deletes as marks and lays
  itself out from the server's rows with them applied
  (`applyLocalRowChanges`). A mark is applied with `flushSync`, so it shows
  on the next frame even from inside a confirm dialog's transition or while
  an earlier save is still pending.
- Each save settles its own mark, outside any transition: React 19
  entangles concurrent async transitions, so a mark dropped in one waited
  for every save in flight. A failure (an `{ error }`, or a request that
  throws) drops the mark at once and the row moves back;
  `settleOptimisticAction` or the confirm dialog toasts why (M5). A
  confirmed delete goes through `settleDelete`, which turns a request that
  never arrives into the save-failed toast instead of the error boundary. A
  success keeps the mark until the next server list arrives, which already
  has the change, so nothing moves. Marks carry a sequence number, so after
  a quick tick then untick only the latest save's answer counts.
- A local tick mirrors the server's write, so nothing changes when it
  answers. `withLocalTick` (`put-away-calc.ts`) sets a shopping row's
  `putAwayAt`/`priceRecordedAt` the way `togglePurchasedAction` does in
  either inventory sync mode, applied to the rows the tick overlay flips,
  so the "Put away" button and badges appear at the tap. `withLocalCompletion` (`task-rotation.ts`) sets the task's
  completer (the page passes the viewer's member id), `completedAt` and a
  rotating task's next assignee. The tasks page's weekly recap is worked out
  in `TasksClient` once, from the list as the page opened (UX-104), so a
  tick never mounts or grows it above the rows under the thumb; it shows
  in the recap on the next visit.
- Used by the task list (tick, delete), the shopping list (delete) and
  inventory (delete). Shopping ticks have their own overlay with the same
  rules (`tick-overlay.ts`, UX-37), so each tap has one owner.

Adding is the exception: the server decides a new item's category, or that
it merges into a row already there, so a new row appears when the server
answers. Rows are kept in creation order, so it lands at the end of its
section, and only what's below it moves.

**List rows: the glide.** `useFlipList` (`src/components/shared/use-flip-list.ts`)
runs after every commit of a list:
- It measures each element with `data-flip-key` against its parent (or the
  list if it changed parent) and plays the difference from where it was
  back on the real element with the Web Animations API (FLIP). Keys pair
  across sections, so a ticked row glides into "Purchased" or "Completed",
  and a completed list's card into its section on the overview.
- It measures in layout pixels, not as drawn (MAINT-100): what
  `getBoundingClientRect` returns is divided by the list's drawn width over
  its computed width (`renderedScale`). On a phone the page behind an open
  sheet is drawn at 0.94 and eases back for 400 ms after the sheet closes
  (`sheet-indent.tsx`), so a row added through a sheet was measured small,
  and at the list's next change every row jumped 6% of its offset (37 px
  for the fourteenth task) and glided back, though nothing had moved. A
  tap whose press and release straddled that jump was released over
  another row and ticked nothing. Only a ratio within 1e-4 of 1 counts as
  rounding: at 1e-3 the tail of the ease back (0.99934) was taken as no
  scale, and every row from the seventh down glided over half a pixel at
  the next tick (MAINT-116).
- A new row rises in. Until it has, it takes no presses: it's laid out at
  its final place at once, which can be over a row that is still drawn there
  ("In the cart" on a trip's first tick, over the last row).
- A removed row's node is put back in its list, absolutely positioned and
  inert, to fade where it was (not table rows, which don't lay out alone).
- Section labels, inventory group rows and the task list itself (below the
  recap) are keyed too.
- The rows hold still under a press (UX-218). A press takes 80 ms or so,
  and a row that kept gliding under it was released somewhere else: a mouse
  ticked nothing, a touch could tick the next row. From `pointerdown` on the
  list every glide pauses where it's drawn, and plays on once the press's
  click has been sent, or 150 ms after the release if none comes. A list
  that changes meanwhile (the ticked row leaving, another member's change)
  keeps its rows where they're drawn and glides them from there afterwards,
  and what it adds rises in only then.
  A scroll or a native drag ends the press (`pointercancel`), as do a long
  press's menu and the window losing focus. The next change after the
  release still starts a row from its laid-out place, as above. Under
  `prefers-reduced-motion` there is no glide to hold: rows jump, and a press
  held across that jump can still miss.
- A new view of the list doesn't animate: inventory passes its search,
  filters and grouping as the hook's `view`, and when that changes the rows
  are re-measured without playing anything (hidden rows haven't gone
  anywhere). More than 20 rows arriving or leaving at once is also treated
  as a different list.

**The tick moment (UX-54).** Completing a shopping row, a Next up dock
row or a task (the tasks page; the swipe has its own buzz) goes through
`src/lib/tick-feedback.ts`: a 10 ms `navigator.vibrate` where the device
has one, the checkbox (or the dock's filled circle) fills with a ~200 ms
spring (`tick-pop` in `globals.css`, played while `data-ticking` is set
on `Checkbox`), and only then (`TICK_MS`, 200 ms) does the optimistic tick
move the row. Unticking is never delayed or buzzed. Under
`prefers-reduced-motion` there is no wait and no spring, but the buzz
still fires. The swipe row's commit buzz uses the same `vibrateTick`.
The dock's UX-78 settle window is `TICK_MS` + 450 ms so the double-tap
guard keeps its length. Covered by `e2e/tick-moment.spec.ts`.

A shopping row leaving its aisle (UX-37's 250 ms drop towards "In the
cart") carries no flip key meanwhile, so it has one animation, not two.
It then arrives in "In the cart" as a new row and rises in there. The
leaving row takes no room in the aisle from the tap on (zero height, drawn
at its own place, with the rows rising into it painted over it), so the
aisle closes up with a
glide at tap time, inside the 500 ms the layout-shift metric forgives;
dropping the row from the DOM after the 250 ms moves nothing (MAINT-39). Since it animates the real element and not
a snapshot, a tap reaches a row at the place it's drawn while it moves, and
the list holds still until the press ends (UX-218, above). A view
transition, which this first used, makes an animating element untappable, and that's the row
the thumb goes to next. Used on the shopping list, the shopping lists
overview, tasks, and inventory (table rows and phone cards).

**Navigations: view transitions.**
- *Tab changes.* `src/app/dashboard/template.tsx` mounts afresh whenever
  the dashboard's child segment changes, so its `<ViewTransition>` fades
  the old page out (fast) and the new one in with an 8 px rise. The phone
  header and bottom bar carry `view-transition-name`s (`app-header`,
  `app-bottom-nav`) and are pinned above the animation: a page's snapshot is
  its whole box, not just what `main` scrolls into view, and would
  otherwise paint over both bars.
- *Shared-element morphs.* `MorphTitle` (`src/components/shared/view-transitions.tsx`)
  gives a list row's title and its detail page's `h1` (`PageTitle`'s
  `morph` prop, which wraps only the large title, never its compact copy
  in the bar) the same name: a
  shopping list card into the list page, and an item catalogue row
  (`/dashboard/inventory/items`) into the item page. Both detail routes have
  a `loading.tsx`, so a navigation usually commits the skeleton first.
  `PageSkeleton`'s `morph` prop gives its title bar the same name
  (`MorphTitleSkeleton` reads the id with `useParams`), so the title flies
  to the header at once and hands over to the real heading when the page
  arrives. The skeleton that shows first is the nearest `loading.tsx` the
  router already knows, which for an item is the catalogue's
  (`inventory/items/loading.tsx`) and for a list the overview's
  (`shopping-list/loading.tsx`), not the detail route's own: the detail skeleton
  follows only once the server's answer reaches the router, and when the
  page was ready by then React commits the page straight over the first
  skeleton, with nothing left to pair the row's title with (MAINT-89: the
  morph was skipped on a loaded phone
  run, often enough to fail the e2e check; MAINT-91 was the same for a
  list card). So both parent skeletons carry the `morph` too;
  `MorphTitleSkeleton` renders it unnamed when the URL has no id (the
  catalogue or the lists overview itself opening). Recipes have no detail page (a recipe opens in a dialog), so
  there is no recipe morph yet.
- The document root is never captured (`:root { view-transition-name:
  none }`). React crossfades the root whenever something outside a
  `<ViewTransition>` changes (a dialog closing in its portal), and while
  that runs the whole page ignores taps. Unnamed content updates at once
  instead.
- React leaves a navigation unanimated when an unrelated update shares its
  render, or when it's tapped while the page is still hydrating. A morph
  also needs both ends on screen. In all these cases the page still
  changes, just without the animation.

**Layout shift.** A tick or a delete moves rows inside the 500 ms the CLS
metric leaves for a response to input, so it measures 0 however slow the
save is. On desktop `html` reserves the scrollbar gutter
(`scrollbar-gutter: stable`), so a list growing past one screen no longer
nudges right-aligned buttons sideways.

**Reduced motion.** `useFlipList` plays nothing under
`prefers-reduced-motion`. The UX-29 rule in `globals.css` doesn't reach the
view-transition pseudo-elements, so a second rule sets their duration and
delay to 0. Every change happens at once.

**Tests.** `e2e/motion.spec.ts` records each FLIP animation (wrapping
`Element.prototype.animate`) and each view transition's animations (wrapping
`document.startViewTransition`), on desktop and mobile:
- `optimistic-ticking.spec.ts`: a failed task tick rolls back at once
  while another is still saving, and an offline task delete brings the row
  back with a toast.
- With every save held at the server well past 500 ms
  (`holdServerActions`, now shared in `e2e/ui.ts`), a shopping tick moves
  the row to "Purchased" before the save answers, the rows below glide, the
  row that slid up takes a tap mid-glide (made in one step in the page;
  `ux-218.spec.ts`, below, makes a real press), and a delete removes and
  fades the row. CLS is strictly
  0, an added row rises in, and a reload shows it all saved.
- A task completed with its save held moves to "Completed" at once.
- Both morphs and the tab fade animate (each navigation retried up to three
  times from where it started, for the reason above).
- Under `reducedMotion: "reduce"` no FLIP plays and view transitions take
  no time.

`e2e/maint-100.spec.ts` (MAINT-100) adds a task through the sheet with
four tasks above it, then ticks a task below them all: the ticked row
glides, and none of the rows above it gets a `flip-move`. It checks its
own rows by their exact labels and deletes the task it added afterwards:
a leftover from an earlier run, ticked by another spec, sits under
Completed and rightly glides (MAINT-111). Its four fillers share one
`createdAt`, under twenty older open tasks: over a list that long Postgres
can return tied rows in a new order on each refresh, which glided two
fillers past each other on the tick until the page ordered ties by id
(MAINT-114). The added task pushes the one to tick down a row, so the
test waits for that glide to finish before ticking (`waitForGlidesDone`
in `e2e/ui.ts`): without the wait, most loaded runs clicked a checkbox
still on its way there, and one desktop run failed (MAINT-129).
`waitForSheetClosed` ends with the same wait, so the specs that tick a
task they've just added (below) never tap it while it glides in.
`renderedScale` is unit-tested.

`e2e/task-tick-undo.spec.ts` (UX-104) ticks each task straight after adding
it through the sheet, so it first waits for the sheet to be gone, its
history `back()` to land and the page behind it to finish easing back to
full size (`waitForSheetClosed` in `e2e/ui.ts`), and for the checkbox to
be hydrated (MAINT-116). On a loaded run a phone tap straddling a frame of
that ease was released off the checkbox, the first tick never happened,
and the task stayed open. `tick-moment`, `dismissed-recaps`, `motion` and
`flows`, which also tick a task they've just added, wait the same way. The
all-caught-up test closes the household's other open tasks one at a time,
each save awaited, and counts only those, never its own row.

Unit tests cover `applyLocalRowChanges`, `withLocalTick` and
`withLocalCompletion`. `e2e/optimistic-ticking.spec.ts` covers the rollback
toast and UX-14's rapid ticks: three shopping items clicked in the same
instant, from inside the page, all count before any save answers, and
share-link rows and the inventory stepper, which don't move a row, are
tapped in quick succession. Its other shopping test and its tasks test
tick row by row, with every save held.

Those two, the failed task tick beside them, and the tests in
`shopping-mode`, `shopping-offline`, `shopping-urgent-item` and
`task-tick-undo` that tap a row just after its list changed, let the glide
end (`waitForGlidesDone`) before the next tap (MAINT-137). Playwright presses and releases the mouse in two steps, and a
row still gliding can slide out from under the pointer in between: the
press lands on the checkbox, the release beside it, and the browser never
clicks the box. That left the third of three quick shopping ticks undone
in 2 of 196 loaded runs, both pressed mid-glide on a hydrated row; with
the wait, none of 140 loaded runs failed. The app has since stopped rows
gliding under a press (UX-218, above); the waits stay, so those specs
test one thing each. Two specs press mid-glide on purpose. `motion.spec.ts`
finds what is drawn at the checkbox's centre and clicks it in one step in
the page. `e2e/ux-218.spec.ts` ticks one shopping item, presses the next
row's checkbox where it's drawn as its glide starts, holds for 80 ms and
releases, and presses it before the rows move and holds it through the
move: the pressed row, and no other, joins the first in "In the cart". On a
two-item list it also presses the last row through the first tick, where "In
the cart" enters over it, and releases during that entrance; and again with
another member's new row entering there, held past its entrance. It stops the rows between finding that place and the press landing there, since
a press sent from the test arrives a few frames late, when another row may be
there. It uses the mouse on both projects and emulated touch on `mobile`; WebKit and
real phones aren't covered. The two "a failed tick rolls back at once"
tests hold the failing save until the second tick shows, not for a fixed
second, so the wait can't outlast it.

## Testing

- **Stack**: **Vitest** — confirmed as the appropriate pick by checking
  `node_modules/next/dist/docs/01-app/02-guides/testing/` (resolved per
  AGENTS.md), which ships a Vitest guide and no Jest/Playwright guide for
  this Next.js version. Installed as `vitest` + `vite-tsconfig-paths` (for
  the `@/*` import alias) only — `jsdom`, `@testing-library/react`, and
  `@vitejs/plugin-react` (which the Next.js guide also lists) are
  deliberately **not** installed yet, since nothing under test today renders
  a component; add them when a future task writes component tests.
  `vitest.config.ts` at the repo root sets `test.environment: "node"` and
  `test.include: ["src/**/*.test.ts"]`.
- **Running tests**: `npm test` runs `vitest run` (single non-watch run, for
  CI/agent use); `npm run test:watch` runs plain `vitest` (watch mode, for
  local development) — the Next.js guide's own example maps `test` to watch
  mode, but a non-interactive definition-of-done check needs a run that
  actually exits.
- **File convention**: tests are colocated `*.test.ts` files next to the
  source file they test (e.g. `src/lib/i18n/format.test.ts`,
  `src/lib/actions/auth.test.ts`) — not a separate `src/**/__tests__/` tree.
  Picked for discoverability (the test sits right next to what it covers)
  and because it matches how the rest of this codebase colocates related
  files (e.g. `actions.ts` next to the `page.tsx` that uses it).
- **What's covered so far** (the first batch; later features add their own colocated tests):
  - `src/lib/i18n/format.ts` — `format()`/`plural()`, pure functions, no
    mocking needed.
  - `src/lib/session.ts` — `requireHousehold()`'s cookie-fallback logic
    (resolve the active household from the `active_household` cookie,
    falling back to the caller's first membership when the cookie is
    missing or stale, plus the zero-session/zero-membership redirects),
    `requireUserWithoutHousehold()`, the `/no-household` page's guard, and
    both guards' password-change revocation (SCALE-H), with
    `src/app/session-expired/route.test.ts` covering the sign-out handler.
  - `src/lib/actions/auth.ts` and `src/lib/actions/household.ts` — the Zod
    schemas in these files (`signupSchema`, `joinSignupSchema`,
    `createHouseholdSchema`) are module-private, so they're exercised
    indirectly through the exported Server Actions that use them
    (`signupAction`, `loginAction`, `createHouseholdAction`,
    `joinViaInviteSignupAction`): each schema's validation-error paths, plus
    one success path per action.
  - MAINT-14 filled in the remaining untested domain modules:
    `src/lib/shopping/put-away.ts` (the quantity math, conditional
    price/expiry/location fields, and PriceHistory recording behind stock
    arriving and being reversed, with its collaborators mocked out),
    `src/lib/settle-departing-member.ts` (money — every other member's
    split marked paid, unconditionally, including a zero-amount split),
    `src/lib/session-revocation.ts` (every branch of `isSessionRevoked`),
    `src/lib/budget-date-utils.ts` and
    `src/app/dashboard/meal-planning/date-utils.ts` (month/week navigation
    across year boundaries, leap days, and the DST transition date, plus
    `isMonthKey`/`isDateKey`'s rejection cases), `src/lib/digest-unsubscribe.ts`
    (token verification failure vs. success, and idempotency), and the
    inventory and shopping-list CSV `export/route.ts` handlers (household
    tenancy scoping, filename generation, column rendering, and formula-
    injection guarding end to end).
  - Meal planning, budgeting and profile have colocated tests of their own
    (`actions.test.ts` next to each feature's `actions.ts`, plus the pure
    calculators in `src/lib/`), added with each feature.
- **Database isolation**: no test in this suite touches the real database.
  Everything under `src/lib/actions/*.test.ts` and `src/lib/session.test.ts`
  mocks `@/lib/prisma`, `@/lib/auth`, `@/lib/session`, `next/headers`,
  `next/navigation`, and `next/cache` with `vi.mock` (and stubs `next-auth`'s
  `AuthError` locally, since the real `next-auth` package's entrypoint
  imports `next/server`, which Vitest's Node environment can't resolve
  outside an actual Next.js build). `npm test` never opens a Postgres
  connection, so it's safe to run against a worktree with no `DATABASE_URL`
  set and never touches the shared dev Postgres from `docker-compose.yml`.
  If a future task adds tests that need real Prisma queries, isolate them
  behind a separate `DATABASE_URL` (e.g. a second `docker-compose` service)
  or wrap each test in a rolled-back transaction — don't run them against
  the shared dev database by default.
- **Cookie/localStorage drift guard** (`src/lib/cookie-inventory.test.ts`):
  scans `src/` for any `*_COOKIE`, `*_COOKIE_PREFIX` (a cookie keyed per id,
  e.g. `household_step_skipped_<householdId>` in
  `src/lib/actions/household.ts`) or `*_STORAGE_KEY` constant and fails if
  its value isn't listed in `STORAGE_INVENTORY`
  (`src/lib/cookie-inventory.ts`), which also feeds the privacy page's
  cookie list (`src/app/privacy/page.tsx`, with a Swedish `purposeSv` and
  `durationSv` per entry). A new cookie or localStorage
  key must follow one of those three naming patterns and get a
  `STORAGE_INVENTORY` entry in the same PR, or the test fails.
- **Dismissed-UI hook** (MAINT-9): `useDismissedLocalStorage(key)`
  (`src/components/shared/use-dismissed-local-storage.ts`) is the one place
  that reads/writes a "dismissed" value in localStorage, for the use-it-up
  chips and the nutrition, variety and weekly-task recaps. It returns
  `[value, setValue]`: `value` is null on the server and first render (no
  hydration mismatch) and when storage is blocked, `setValue` hides the
  card at once and persists best-effort. `key` is typed as
  `DismissedStorageKey`, the `*_DISMISSED_STORAGE_KEY` constants exported
  from `src/lib/cookie-inventory.ts`, so a new dismissal needs an inventory
  entry first. `e2e/dismissed-recaps.spec.ts` covers the dismissal
  surviving a reload.
- **End-to-end tests** (`e2e/`, `playwright.config.ts`): Playwright drives
  a production build (`npm run build`, then `npm run test:e2e` starts
  `next start` itself) against a real Postgres, because the unit suite
  mocks every I/O boundary and so can't tell whether a page actually
  renders or a form actually saves. `e2e/global-setup.ts` seeds, once per
  Playwright worker, a fixed, already-verified household with two owners, one whose account language
  is English and one Swedish, plus a shopping list with two rows
  (`e2e/seed.ts`, fixed ids in `e2e/seed-data.ts`; login is gated on email
  verification, which a test can't click through) and refuses to run
  against a non-local `DATABASE_URL` unless `E2E_ALLOW_REMOTE_DB=true`.
  `e2e/auth.setup.ts` logs every worker's two users in once through the
  real form and saves their sessions for the specs. Signed-in pages take the locale
  from the account rather than the cookie, which is why Swedish needs its
  own user. Spec files run in parallel (`workers: 3`, `E2E_WORKERS` or
  `--workers` to change it) without racing on rows, because each worker
  has its own copy of the seeded household, users and rows: Playwright
  sets `TEST_PARALLEL_INDEX` in the worker before it loads the config and
  specs, and `e2e/seed-data.ts` suffixes every seeded id with it (ids are
  primary keys across the database), so specs keep importing plain
  constants (`E2E_HOUSEHOLD`, `E2E_SHOPPING_LIST`, `STORAGE_STATE`, …)
  and get their worker's. Outside a worker those resolve to worker 0, so
  a test title never contains one (`smoke.spec.ts` titles pages by route
  pattern, and screenshots are named by pattern too). Tests inside a
  file still run in order. A spec names the rows it creates uniquely
  (a name typed into smart-add carries no digit, since smart-add reads a
  trailing `x58` as a quantity; MAINT-83: the never-stocked spec's
  `Napkins <id>` row now and then saved as `Napkins … × 58 pcs` and its
  checkbox never showed),
  with `E2E_WORKER` in inserted ids, since the desktop and mobile runs of
  one file can now run at the same time; and it sets up what it needs
  rather than counting on another spec having run first, and cleans up
  only inside its own `E2E_HOUSEHOLD`. Every later spec on a worker sees
  what an earlier one left in that household, so a spec that plans a meal
  in a far-future week takes a week no other spec opens and deletes that
  week's plan after the test (MAINT-106: `ux-19.mobile.spec.ts` left a meal
  in 2031-03-03, the week `native-sheets.spec.ts` and
  `planner-add-missing.spec.ts` open as empty, and both then timed out
  waiting for an "Add first dinner" that never rendered). "No other spec"
  includes a spec's own other project: desktop and mobile share a worker's
  household and run at the same time, so a seeded `MealPlan` in a week
  another spec also seeds can hit the `(householdId, weekStartDate)` key
  mid-run (MAINT-115: `meal-planning-field-errors.spec.ts` shared four 2032
  Mondays with `week-picks.spec.ts`, and now seeds 2019 weeks instead,
  out of reach of the random far-future weeks other specs pick). A spec
  that wants a random far-off week takes it from `farDay()` in
  `e2e/far-weeks.ts`, never from an offset of its own: each such spec
  owns a fixed band of 300 weeks (the first starts on 2036-01-07, the
  last ends in 2105), absolute rather than counted from today, so the
  bands never overlap each other or drift onto the weeks specs pick by
  hand, which all sit in 2019, 2030-2034 or 2199 (MAINT-117:
  `plan-leftovers.spec.ts`'s random 1-14 years ahead put a cooked dinner
  in `ux-19.mobile.spec.ts`'s 2031-06-02, and ux-19 timed out waiting for
  "Add first dinner"). A new hand-picked week stays out of 2036-2105, and
  a new spec that needs a random far-off week adds its name to the list
  there. A spec that seeds a fixed week also clears that week's plan,
  scoped to its worker's household, *before* the insert as well as after:
  an attempt that times out can be torn down before its cleanup runs, and
  the retry lands in the same household (MAINT-79:
  `meal-plan-templates.spec.ts` hit the `(householdId, weekStartDate)` key
  in its own seed insert). The same goes for the seeded users themselves: a spec that
  changes one (a display name saved through the profile, say) puts it
  back in an `afterEach`, so a failing run restores it too, and waits for
  any save it held before restoring, or the late save would rename the
  user again (MAINT-121: `pending-button-width.spec.ts` saved
  `Width <timestamp>` as the worker's display name and left it, and
  `task-due-nudge.spec.ts`, run later on that worker, failed on the
  assignee in its reminder entry). That took the suite from 10.1
  minutes (`workers: 1`) to 5.6 on 4 cores. More workers don't help:
  the single `next start` process is the bottleneck (4 workers: 5.4
  minutes, with requests queued long enough to time out a 5 s wait). `next start` gets
  `AUTH_TRUST_HOST=true`, without which Auth.js rejects the localhost
  login callback. `.github/workflows/ci.yml` runs it in three `--shard`
  jobs, each with a Postgres service container, on PRs into `master` (the
  release PR, see "Releases & What's new"; `ci_gate: github` in
  AUTOPILOT.md), without the `iphone` project; `e2e-nightly.yml` runs
  all of it, WebKit included, on `next` every night. `npm run ci:local`
  (check + build + e2e) runs the same gate in a working session. In
  Claude Code on the web, `.claude/hooks/session-start.sh` starts the
  image's Postgres 16 and migrates it, so agents can run the suite too.
  It first puts `/opt/node<major>/bin` for the `.nvmrc` major on PATH
  (and on the agent shell's, through `CLAUDE_ENV_FILE`), since the image
  defaults to Node 22 and its npm can't `npm ci` a lockfile written for
  the pinned major.
- **One database and naming helper (MAINT-108)**: `e2e/db.ts` is the
  only way a spec reaches Postgres and names its rows. `withDb(run)` opens
  a connection, runs `run` and always closes it. `unique(label)` is
  `label` plus a `uniqueTag()`: the worker as a letter and nine random
  letters. Letters only, so smart add never reads a quantity in a name,
  and random rather than time-based, because smart add and the
  inventory's duplicate check fold names that share enough letter pairs
  and two runs' timestamps differ only in their last letters.
  `uniqueId(prefix)` is `prefix-w<worker>-<time><random>`, so a cleanup
  can match one worker's rows with `LIKE`. `mondayOf(day)` is the week
  start `getWeekStart` picks. These used to be copied into each spec
  (125 specs opened their own `pg` client, 47 with a local
  `withClient`/`withDb`, and `unique`/`suffix` in eight variants, only
  some with `E2E_WORKER`), so a fix to the pattern had to be made forty
  times. A `no-restricted-syntax` rule in `eslint.config.mjs`, scoped to
  `e2e/**/*.spec.ts`, fails a spec that calls `new Client(` or defines
  its own `withClient`, `withDb`, `mondayOf`, `unique`, `uniqueId`,
  `uniqueTag` or `suffix`.
- **UI test coverage, desktop and mobile**: `playwright.config.ts` runs
  every spec in two projects, `desktop` (Desktop Chrome, 1280×720) and
  `mobile` (Pixel 7, 412 px wide with touch; the always-on phone, since
  only Chromium is installed by default).
  `*.desktop.spec.ts` / `*.mobile.spec.ts` run in only one of them.
  Two more touch projects cover the in-between sizes (UX-7): `landscape`
  (Pixel 7 at 863×393) and `tablet` (810×1080). They run
  `smoke.spec.ts`, `navigation.desktop.spec.ts` and
  `form-control-sizes.mobile.spec.ts` (every page without horizontal
  overflow and with 44 px touch targets (UX-8), every sidebar control
  reachable by scrolling the aside, back-links on one line, 16 px fields),
  and the `ux-*` specs about a layout at those widths that each project's
  `testMatch` names.
  A fifth, `iphone` (WebKit, iPhone 15; UX-32), runs `smoke.spec.ts`,
  `flows.spec.ts`, `form-control-sizes.mobile.spec.ts` (the 16 px
  field-zoom check iOS needs) and `command-palette.spec.ts` to catch iOS
  Safari differences. The palette spec is there for its MAINT-103 and
  MAINT-113 tests, which hold the dialog's `history.back()` until the
  router has pushed, so the repair in `dialog-history.ts` is exercised in
  WebKit's history as well as Chromium's (MAINT-107). Confirmed on
  GitHub: all eight `[iphone] › e2e/command-palette.spec.ts` tests,
  the two repair tests among them, passed on the first attempt (none
  flaky or retried) in every release PR `End-to-end (Playwright)` job
  that ran after #1533 added the spec to `iphone`: #1535 (job
  133885965621), #1542 (133973716804), #1548 (134073930596) and #1555
  (134225144476), 32 of 32 on 2026-11-17 (#1553's e2e job was skipped). WebKit still can't be downloaded in the
  autopilot's build container, so GitHub is where it runs: since
  November 2026 in the nightly full run (`e2e-nightly.yml`), not the
  release PR's sharded gate. It exists
  only when `E2E_WEBKIT=1`: that workflow sets it after `npx playwright
  install --with-deps webkit`, and the `ci:local` gate skips the project
  unless `E2E_WEBKIT=1` is set and WebKit is installed. Without it the
  config prints a warning once and leaves the project out, so runs without
  WebKit don't fail. Locally: `npx playwright install webkit`, then
  `E2E_WEBKIT=1 npm run test:e2e -- --project=iphone`.
  `e2e/routes.ts` lists every page with a concrete URL (dynamic segments
  point at a seeded row, or at a bogus token so the "invalid link" state
  renders), and `src/app/page-coverage.test.ts` fails `npm test` if a
  `page.tsx` is missing from it or it lists a page that no longer exists;
  `/no-household` is the one exemption (unreachable for the seeded user,
  guard unit-tested). `smoke.spec.ts` (signed in) and `public.spec.ts`
  (logged out) visit every listed page in `en` and `sv` on both
  viewports and fail on an HTTP error, the error boundary, a browser
  console error, the wrong `<html lang>`, or horizontal overflow of the
  document or of `main` (which is what scrolls on a phone). The shared
  checks are in `e2e/ui.ts`. `navigation.desktop.spec.ts` walks every
  sidebar entry; `navigation.mobile.spec.ts` walks the bottom bar and its
  "More" menu and checks the last content on a long page isn't hidden
  under the bar. Both read `nav-items.ts` and the dictionary, so moving
  a section keeps them in step. `flows.spec.ts` covers core write paths
  (add and complete a task, create a shopping list and add items).
  `npm run test:e2e:desktop` / `:mobile` run one project, and
  `npm run test:e2e:quick` runs `desktop` and `mobile` only, skipping the
  `landscape` and `tablet` reruns (78 of the ~400 tests) while
  iterating. `ci:local` and CI always run every project.
- **Local check speed**: `npm run check` runs lint, typecheck, unit
  tests and knip at the same time through `scripts/run-parallel.mjs`, which
  buffers each one's output and prints it whole as it finishes (so the
  scripts don't interleave), lets all of them finish so one run reports
  every failure, and exits non-zero if any failed. `npm run lint` keeps an
  ESLint cache in `node_modules/.cache/eslint/` (content-based, so a
  branch switch that only touches mtimes doesn't invalidate it), which
  takes a re-run from ~38 s to ~2 s. Together `check` went from ~92 s to
  ~37 s cold and ~21 s warm.
- **Touch targets (UX-6, UX-8, DESIGN.md rule M3)**: below `sm`, or on any
  touch screen (`pointer: coarse`, so also an iPad or a phone in landscape),
  every button,
  link outside running text, input, checkbox, radio, tab and menu item
  has a 44 x 44 px hit area. `Button` (all sizes), `Input`, the select and
  combobox triggers and menu items grow with paired `max-sm:` and `pointer-coarse:` classes; `Checkbox`
  and `Radio` are drawn by hand so a `::after` can extend their hit area
  past the 20 px control; links and chips use the `touch-target` utility
  (`globals.css`) or a `max-sm:min-h-11 pointer-coarse:min-h-11` row. A mouse
  on a wide screen (`pointer-fine`) keeps the denser sizing; the sidebar's
  links grow to 44 px under a coarse pointer too. `expectTouchTargets(page)` in `e2e/ui.ts` measures every such
  element (passing if its own box, an enclosing label, link or button, or
  an absolutely positioned `::before`/`::after` reaches 44 px) and runs
  in `smoke.spec.ts` on every project but `desktop` (`mobile`, `landscape`,
  `tablet`) for every page, and in `public.spec.ts` for the logged-out
  pages. It also measures `role="option"` rows (the smart-add suggestions).
  `expectTouchTargetsInTabs` clicks through every tab of every tablist and
  measures each panel, since the plain check skips `hidden` panels (most of
  the budget UI); smoke uses it. A link in running text that the check can't
  tell from a lone link (a one-entry comma list) is marked
  `data-running-text`. It checks each page's closed state, so menus and
  dialogs opened later rely on the component classes above.
  **Spacing (UX-19)**: neighbouring targets are 8 px apart on touch
  (`max-sm:gap-2 pointer-coarse:gap-2` on action rows). Category chips
  grow to hold two real 44 px buttons instead of overlapping padded
  icons. `expectTargetsApart(scope)` fails on overlaps or gaps under 8 px
  and is asserted on the meal row, the category chip and the 320 px
  inventory page in `e2e/ux-19.mobile.spec.ts`.
- **Checkbox and date fields**: a checked `Checkbox` is filled with the
  primary colour and shows a white tick (the `checkbox-tick` utility in
  `globals.css`; an inline SVG class got split by `cn()` and left an empty
  outline). Every date/time input drops its native appearance
  (`globals.css` base layer) so iOS Safari honours the field's width
  instead of sizing it to its content and scrolling dialogs sideways; the
  native picker still opens on tap. `e2e/form-controls.spec.ts` pins both.
- **Screenshots for review and the UX scout**: with
  `E2E_SCREENSHOT_DIR` set (`npm run test:e2e:screenshots` defaults it to
  `test-results/screenshots/`), the smoke and public specs also save a
  full-page `<project>-<locale>-<route>.png` of every page. On mobile the
  viewport is grown to `main`'s scroll height for the shot so it doesn't
  stop at the fold. The `ux` scout lens runs this instead of its own
  crawler, so its screenshots and the gate check the same pages. Both
  specs pre-set the cookie notice's `cookie_notice_ack` cookie
  (`dismissCookieNotice` in `e2e/ui.ts`) so the fixed notice doesn't
  cover every screenshot or skew the layout checks;
  `cookie-notice.spec.ts` covers the notice itself (shows on a first
  visit, "Got it" hides it, stays hidden after a reload).
- **Waiting on what the user sees, not on the URL**: the e2e flakes fixed
  in Oct 2026 were all a test acting one step ahead of the page. A tab
  switch that is a `history.replaceState` (BudgetTabs) moves the URL at
  once but renders in a React transition, so a spec
  waits for the tab's `aria-selected` (and, before following a month
  link, for the link's `href`) rather than `toHaveURL` alone. A dialog
  closed from the UI takes its history entry back with an async
  `history.back()` (`dialog-history.ts`), so a reload that follows one
  calls `waitForDialogHistory(page)` from `e2e/ui.ts` first. It waits on
  the `data-dialog-back-pending` attribute that `dialog-history.ts` keeps
  on `<html>` while that back is on its way. Without it the reload races
  the back and comes back `net::ERR_ABORTED`. An optimistic change (a
  ticked shopping row or task) shows before its Server Action has run, so
  a reload meant to prove it saved first waits for that action's response
  (`page.waitForResponse` on a `next-action` POST, registered before the
  click): `smart-add-last-quantity.spec.ts` reloaded on the put-away
  button the tick showed at once and, on a loaded run, came back with the
  row unticked and no button (MAINT-123; `shopping-mode.spec.ts`'s dock
  test counts its four ticks' responses before its reload the same way).
  A scripted
  `router.push` after a dialog closes waits the same way (the cached-page
  test in `flows.spec.ts`, MAINT-101): the back would undo the push and
  leave `dialog-history.ts` to step forward onto it again, which is not
  what that test is about. A push to a page that isn't prefetched keeps
  the old page and URL until that page's server render arrives, which a
  cold WebKit on a loaded runner can take longer than 5 s to get, so the
  same test first waits for the push's RSC request (a push that never
  goes out fails there, by name) and then for the new page's heading
  with 20 s, and only then checks the URL (MAINT-112). Confirmed on
  GitHub: `[iphone] › e2e/flows.spec.ts:61` passed on the first attempt
  (not flaky or retried) in every scheduled **Nightly e2e** run on `next`
  since #1573 landed, ten in a row from 2026-11-19 to 2026-11-28 (runs
  44504835660, 44715652293, 44891404368, 45009178585, 45158993253,
  45394009629, 45603136238, 45805517462, 45985571767 and 46135239385),
  so the push was only slow, never lost. A page that
  strips a hand-off query (the palette's `?add=1`) does it with
  `router.replace()`, which also writes the URL only once that server
  render arrives, so the palette's "Add to shopping list" test waits for
  the add box's focus, then for the replace's RSC request, then for the
  stripped URL with the same 20 s (MAINT-124). Confirmed on GitHub:
  `[iphone] › e2e/command-palette.spec.ts`'s "Add to shopping list" test
  (`:288`, now `:315`) passed on the first attempt (not flaky or
  retried) in every scheduled **Nightly e2e** run on `next` since #1645
  landed, eight in a row from 2026-11-21 to 2026-11-28 (runs
  44891404368, 45009178585, 45158993253, 45394009629, 45603136238,
  45805517462, 45985571767 and 46135239385), so the strip was only
  slow on a cold WebKit, never lost. The palette's "Add
  task" test under a held history entry waits the same way for the tasks
  page's dialog, its strip request and then the stripped URL (MAINT-125).
  So does the test whose replace lands during the repair (MAINT-130). Its
  holds keep the repair's first `forward()` back until the strip's
  replace is written, so the browser stays on `/dashboard` for both
  round trips, and a nightly WebKit run once ran past the default 5 s
  that way: the URL was still `/dashboard` and `<html>` still had
  `data-dialog-back-pending`. Slowing the strip's request by 5.5 s gives
  the same failure in Chromium, and the staged waits fix it. The app's
  repair was correct the whole time. Every palette "Add task" test now
  waits this way, the plain one and the strip-in-flight one (MAINT-118)
  included, through the spec's shared `stripRequested` helper.
  A CSS
  locator (`#id`) also matches the hidden copy Next.js parks outside
  `main` while a reload streams in, so fields are found by role and name
  inside `main` (the item page's "Try it" unit field got its missing
  `aria-label` for that). A row's Edit and Delete go through
  `clickRowAction`, which takes the icon from `sm` up and the ⋯ menu below
  (the landscape and tablet projects are touch but `sm` and up). Not for
  an unticked shopping row on those two projects: it has only the ⋯ there
  (UX-219), so a spec opens the menu itself, as
  `form-control-sizes.mobile.spec.ts` does. A test
  that plans rows in a shared week removes them in an `afterEach`, pass or
  fail, since the desktop and mobile runs and a retry share the household.
  A page measured or asserted straight after `goto` uses `gotoRevealed`,
  which waits for React 19.2's batched Suspense reveals (a cold WebKit
  could still show the tasks page's Add task skeleton after 5 s).
  A test that picks its path by which control is showing (the desktop
  sidebar or the phone's More menu) first waits for one of them with
  `expect(a.or(b)).toBeVisible({ timeout: 20_000 })`, the same 20 s as
  `expectHydrated` because the shell's reveal on a loaded runner can
  outlast the default 5 s (MAINT-86): the dashboard shell streams in
  behind a Suspense boundary with no fallback, so a bare `isVisible()`
  straight after `goto` can read "no sidebar" on desktop and then wait 20 s on the
  phone's More button, which never shows there (MAINT-127,
  `wrapped.spec.ts`'s `openFromNav`).
  A control that sits behind a `loading.tsx` skeleton is first awaited
  with `expectHydrated`, whose 20 s covers the stream plus hydration, even
  when the test only asserts it's there: the planner's "Add first dinner"
  outlasted `toBeVisible`'s default 5 s on a loaded run (MAINT-86, and
  MAINT-94 for the empty-week check in `planner-add-missing.spec.ts`).
  A control inside a streamed Suspense boundary is hydrated last: React
  hydrates the shell first and each dehydrated boundary afterwards at its
  lowest, never-expiring priority. So `ux-184.mobile.spec.ts` waits in the
  order the page settles, each step with its own budget: `gotoRevealed`,
  then `expectRouterPatched` (the shell has hydrated), then
  `expectHydrated` on "Add first dinner". One 20 s poll straight after
  `goto` covered the stream, the reveal and both hydrations, and ran out
  twice in a locked `ci:local` run (MAINT-98).
  `openRowSheet` (a planner meal's or a recipe's sheet) waits for the
  row to be hydrated and for `expectRouterPatched` before it taps, since
  most callers reach it straight after a plain `goto`: on a loaded run
  the Bread row of `recipe-ingredients.spec.ts`'s unit-memory test,
  tapped that way on the phone project, never showed its sheet
  (MAINT-119). That test also waits out the save's `history.back()`
  (`waitForDialogHistory`) before its `goto` to the planner.
  `openRecipesTab` also waits for every streamed boundary to be revealed
  and, when the week shows today's card, for that card to be hydrated
  before it clicks the tab: on a phone late in the week, once another spec
  has planned a meal in the worker's household, hydrating the planner
  scrolls `main` to today, and a click aimed at the tab just before that
  landed on the planner, so the tab stayed unselected (MAINT-126,
  MAINT-85).
  A helper that presses a toggle until a dialog shows checks that the
  dialog is open (`data-open` on the Base UI popup), not just visible. A
  closing sheet stays visible while it slides out, long enough on a phone
  for several more steps to pass. `command-palette.spec.ts` pressed ⌘K
  while the palette wasn't visible, and the palette's lazy chunk could
  land between that check and the press, which then closed it:
  `toBeVisible` passed on the sheet sliding out, the arrow keys and the
  `fill` still worked, and "No matching commands." never came (MAINT-99).
  A check that measures a dialog's contents with a one-shot read
  (`evaluateAll`, `evaluate`) doesn't wait the way a locator assertion
  does, so it polls until what it measures is there. On a loaded
  `ci:local` run `form-field-room.mobile.spec.ts` found no combobox in
  the shopping list's Edit sheet, read straight after the sheet passed
  `toBeVisible`; its helper now polls the measured combobox count
  (`expect.poll`, 20 s) before checking each field's room, and its tests
  wait for the opener to be hydrated before they tap it, as `openAddItem`
  already did: the shopping row's ⋯ and the inventory header's "More
  inventory actions" through `expectHydrated` and `expectRouterPatched`.
  `openRecipesTab` proves only the tab hydrated, so every spec that taps
  "New recipe" after it awaits `expectHydrated` on that button first
  (MAINT-74).
  `clickListSetting` waits for each menu's 100 ms open animation to end
  before it clicks in it. `click()` waits for a moving target by
  retrying, and from its third attempt Playwright scrolls the target
  into view by force. An open menu stops the user scrolling, not a
  script, so on a screen shorter than the page (`landscape`) that
  scrolled the window under the menu, which followed its button away
  from the pointer. The "List settings" submenu opens on hover for a
  mouse, so it never opened, or closed again under the click on
  "Add item" (MAINT-105). The same item's second finding:
  `form-control-sizes.mobile.spec.ts` measures a dialog's fields with
  `evaluateAll`, which doesn't wait, so it first asserts the dialog is
  visible (the recurring-item dialog had not mounted yet and measured
  no fields).
  `expectTouchTargets` and `expectTargetsApart` first wait for
  `SheetIndent`'s transition to end: for 400 ms after a sheet closes the
  page is still scaling back from 0.94, and every 44 px target measured
  42-43 px. A test that holds a Server Action with `page.route` counts it
  as answered on its `response`, not when `route.continue()` resolves
  (that's when the request is sent, so a reload could beat the save).
  A spec that holds, aborts or mocks a Server Action with `page.route` sets
  `test.use({ serviceWorkers: "block" })`: while the app's service worker
  is around, a fresh page's action now and then skips the route, so a save
  meant to fail went through (MAINT-138, about one run in fifteen), and a
  held language change never reached the route and waited out the 30 s test
  timeout (MAINT-93).
  A test that goes offline on `/dashboard` or `/dashboard/tasks` first
  waits for the `time_zone` cookie: without it `TimeZoneCookie` refreshes
  the page once, and an RSC refresh that fails offline makes Next fall
  back to a full browser navigation, which destroyed
  `sw-static-cache.spec.ts`'s offline `evaluate` (MAINT-96).
  The meal-prep journey test is `test.slow()`: twenty steps took two
  thirds of the 30 s budget on an idle machine.
- **Rule**: anything that changes the UI adds or extends an `e2e/` spec
  that asserts it and passes on both projects, and a new page goes in
  `e2e/routes.ts` (AGENTS.md, "UI tests"). The self-review checklist, the
  PR template and the autopilot builder all check for it.

## Autonomous improvement loop

Scheduled Claude Code sessions ("routines") improve the app continuously,
under human control. Five roles, each a skill in `.claude/skills/`:

- **Scouts** (`autopilot-scout <lens>`) find work through one lens:
  `competitors` (`GAP-`), `code` (`SEC-`/`PERF-`/`MAINT-`, rotating
  weekly), `ux` (`UX-`, a daily design audit: screenshots of every
  route on desktop, phone, landscape, tablet, a 320 px phone, light theme
  and 200% text, plus every dialog opened and closed
  (`npm run test:e2e:audit`, `playwright.audit.config.ts`). On top of
  that, a deep dive into one area's actions, rotating by weekday, and one
  state-of-the-art idea per run benchmarked against the best competing
  apps. All of it is reviewed against DESIGN.md's UX and design
  principles and its hard Mobile UX rules), `production` (`BUG-`, from Sentry, only when
  a Sentry connector is available) and `deps` (`DEPS-`). They add at most a
  few scoped items with acceptance criteria to BACKLOG.md, via a
  `docs(backlog)` PR, and never touch app code.
- **Builder** (`autopilot-build`) is a coordinator with sub-agents. The
  top-level session picks every eligible item that can be built in
  parallel, one `Flaky:` test fix and then `UX-` items before any other (as many as fit under `max_open_autopilot_prs` and
  `max_parallel_subagents`; at most one migration and one large item, no
  two in the same feature area) and starts one sub-agent per item in its
  own git worktree, with its own `node_modules` and database. Each
  sub-agent implements its item per AGENTS.md's workflow with unit and
  e2e tests, runs `npm run ci:local` under a shared lock (one build and
  e2e run at a time on the machine) before pushing, and opens a PR (ID in the title,
  label `autopilot`, release note in both languages). The coordinator
  writes no code: it tracks the sub-agents and validates each PR against
  GitHub and the sub-agent's `ci:local` log (head SHA, gate passed on it,
  title, label, release note, human-only flag, diff scope), sending
  failures back to the sub-agent and drafting the PR after a second
  failed round. Before building anything new it gives each of its own red
  or reviewed PRs a fix sub-agent, and it builds nothing when
  `max_open_autopilot_prs` are open.
- **Reviewer** (`autopilot-review`, every three hours, 1.5 h after each builder slot, and after each builder run)
  reviews every open PR, whoever opened it, as inline comments marked
  `🤖 autopilot-review`. The top-level session delegates each PR's review
  round to its own sub-agent (in parallel, up to
  `max_parallel_subagents`), then each merge to a merge sub-agent, one at
  a time since each merge moves `next`; it checks every result against
  GitHub (review marker and SHA, verdict consistent with open threads, PR
  actually merged) before accepting it. It stays subscribed to every PR
  it sent back for changes: when the author pushes a fix or replies to a
  thread, it re-reviews in the same run (one round at a time per PR, at
  most `max_review_rounds_per_run`, for up to `review_listen_hours`),
  checking each finding against the new head and resolving the thread
  once it's fixed. The builder (or the PR's author) does the fixing. A PR whose latest verdict is approved, with
  no open threads, gets `next` merged in, conflicting migrations
  regenerated on top of next's, and `npm run ci:local` run, then it is
  pushed and squash-merged once GitHub CI is green on that head
  (`release.yml` cuts the release after the merge). At most `max_merges_per_review_run` per
  run. Drafts and PRs labelled `hold` are left alone.
- **Product owner** (`autopilot-product`, weekly) makes the product
  decisions `[!]` items wait on, within the authority AUTOPILOT.md's
  "Product decisions" section delegates (`may_decide` / `never_decide`:
  never money, credentials, new personal data, deletion or the loop's
  own limits). Each decided item becomes a normal buildable item with
  acceptance criteria and a "Decided … by autopilot-product" line; the
  rest get a recommendation in PRODUCT.md's "Owner inbox" and a
  `decision` issue with numbered options, which the owner answers by
  replying with a number or "yes"; the next run applies the answer and
  closes the issue. It also keeps
  PRODUCT.md's "Direction" and "Focus" current; the builder takes Focus
  IDs right after `UX-` items, and scouts don't re-add what its Decision
  log turned down. Output is one `docs(backlog): product decisions` PR
  (BACKLOG.md and PRODUCT.md only) that the reviewer merges unless the
  owner labels it `hold`.
- **Retro** (`autopilot-retro`, weekly) records metrics in
  `docs/autopilot-metrics.md`, turns any mistake seen twice in autopilot
  PRs into a lint rule, test or checklist line, trims instructions nobody
  needed, and only *proposes* loosening limits. The reviewer merges its
  PR unless it touches `never_merge_paths`, which include the autopilot
  skills, so the loop never rewrites its own rules unseen.

Three things keep the owner's part small (AUTOPILOT.md, "Owner inbox"
and "Chaining"):

- **Owner inbox.** The reviewer rewrites one pinned issue, "Owner inbox"
  (label `owner-inbox`), at the end of every run: PRs labelled
  `needs-human`, open `decision` issues, PRs from untrusted accounts and
  anything a routine couldn't do. Every routine report ends with an
  `Owner action needed:` line, and the reviewer, product and retro
  routines send a push notification, so the owner opens GitHub only when
  something needs them. Loop comments carry a `🤖 autopilot-<role>`
  marker; since the routines run as the owner's account, a comment
  without it is the owner's.
- **Chaining.** The reviewer makes sure a builder is working on every
  autopilot PR it asked changes on (or that has red CI or a conflict):
  if no builder holds the run lock, it starts one with a "Fix run" prompt
  naming the PRs and what each needs, whatever the time or gap, so a
  fix never waits for the schedule. It also starts the builder once it
  has merged something, the builder starts the reviewer once it has opened or fixed
  a PR, and the reviewer starts the product owner when a decision issue
  has an answer, via `fire_trigger`, each only when the target wasn't
  started within `chain_min_gap_hours`. A chained run never chains again,
  so each cron run buys at most one follow-up. The cron schedules stay as
  the fallback. `fire_trigger` must be allowed without a prompt in the
  environment, since no one is there to approve it.
- **Flaky tests first.** The release train and the builder file every
  e2e test that both fails and passes on the same commit as a `MAINT-`
  item titled `Flaky: …` (one that fails every time on clean `next` is a
  `BUG-` item instead), and the builder takes one of those before any
  `UX-` item, since `ci:local` has no retry and each flake costs every
  builder a gate re-run. The fix is in the app or the test's waiting,
  never a skip, retry or looser assertion. A release that fails only on
  a known flake re-runs the job instead of reverting a PR.
- **Run lock.** The builder and reviewer each hold a lock for their whole
  run (one open issue labelled `autopilot-lock-<role>`; the lowest open
  number from a trusted account wins, stale ones expire after
  `run_lock_hours`), so a cron run never overlaps a chained or slow one.

Every role works from three groups of outside skills with one owner each, so
they never compete (AGENTS.md, "Agent skills"):

- **Superpowers** ([obra/superpowers](https://github.com/obra/superpowers),
  pinned `v7.0.0`) owns the development process: brainstorming, writing
  plans, test-driven implementation, systematic debugging, verification
  and code review. It is installed, not vendored: OpenCode loads it from
  the pin in `opencode.json`, and Claude Code users install the plugin
  once from the official marketplace.
- **pstack** ([backnotprop/pstack](https://github.com/backnotprop/pstack),
  pinned commit `3a60467`) supplies specialist tools, vendored verbatim
  under `.claude/skills/` (Claude Code) and `.agents/skills/` (OpenCode):
  `how`, `why`, `interrogate`, `unslop`, `technical-writing`, `reflect`
  and ten `principle-*` files. They never trigger on their own
  (`disable-model-invocation`) and are called only by ID; the builder
  names `how`, `why` and `interrogate` as aids within AGENTS.md's
  workflow, and the reviewer may `interrogate` a contested design.
  pstack's own process layer (`poteto-mode` playbooks, `tdd`,
  `no-comments`) is left out: it overlaps Superpowers and conflicts with
  this repo's rules (mandatory hand-off to other vendors' models,
  rebasing, stripping explanatory comments). So is `architect`, which
  needs pstack's unvendored `arena`. The skills read their model roles
  from `~/.agents/pstack-models.md`; the web session-start hook installs
  the repo's `.agents/pstack-models.md` there, with every role on
  `inherit-parent`, so the loop runs on the session model.
- **Design skills** supply visual craft for UI work, vendored verbatim
  in the same two folders with pins and drops in
  `design-skills-ATTRIBUTION.md`: `frontend-design`
  ([anthropics/skills](https://github.com/anthropics/skills), pinned
  `ca45fc4`) for aesthetic direction and typography, and `impeccable`
  ([pbakaus/impeccable](https://github.com/pbakaus/impeccable), pinned
  `df3a4ab`, v4.8.0) for shaping, critiquing, auditing and polishing.
  Unlike pstack they trigger on their own for UI work, inside DESIGN.md
  and its Mobile UX rules, which stay the brief. Impeccable's `scripts/`
  is left out because its launcher downloads and runs a native binary,
  so the skill falls back to reading project context directly. Its
  `init`, `document`, `extract` and `doctor` commands never rewrite
  Squirrel's own `PRODUCT.md` or `DESIGN.md`.

The builder coordinator is the human proxy for its sub-agents: they
never block on a human. Their normal work (commits, pushes, opening and
fixing their own PR) proceeds and is reported; anything irreversible
beyond that (force-pushing, deleting branches or data, closing a PR)
waits for the coordinator's explicit call.

`AUTOPILOT.md` is the control file every session reads first: on/off
switches per role, limits, which backlog prefixes the builder may pick,
human-only areas (schema, auth, money logic, data deletion, workflows)
and the merge policy. With `auto_merge: reviewer` the reviewer merges;
PRs touching human-only areas get a deeper review rather than a human
merge, except those changing AUTOPILOT.md or `.github/workflows/`
or the autopilot skills (`never_merge_paths`), which a human merges so the loop can't loosen its
own limits. Items marked `[!]` or under "Needs a decision
before building" are never built until decided: by the product owner
routine where AUTOPILOT.md allows it, otherwise by the owner.

### Routine prompts

Each routine starts a fresh session on `next` (the default branch, where
AUTOPILOT.md and the skills are edited) in the household-hub
environment (create with "new session on each run"). The prompts are
deliberately short: the procedure lives in the skills, so it's versioned
with the code and every run starts with a small context. Suggested
schedules are in Stockholm time; minutes are offset from the hour so the
runs don't queue behind everyone else's.

| Routine (exact name; chaining finds it by this) | Schedule (cron) | Prompt |
|---|---|---|
| Autopilot scout: competitors | `CRON_TZ=Europe/Stockholm 52 6 * * *` | Run the autopilot-scout skill with lens `competitors`. Follow AUTOPILOT.md; stop if it disables you. |
| Autopilot scout: code | `CRON_TZ=Europe/Stockholm 48 7 * * 1` | Run the autopilot-scout skill with lens `code`. Follow AUTOPILOT.md; stop if it disables you. |
| Autopilot scout: UX | `CRON_TZ=Europe/Stockholm 48 7 * * 3` | Run the autopilot-scout skill with lens `ux`. Follow AUTOPILOT.md; stop if it disables you. |
| Autopilot scout: dependencies | `CRON_TZ=Europe/Stockholm 48 7 * * 5` | Run the autopilot-scout skill with lens `deps`. Follow AUTOPILOT.md; stop if it disables you. |
| Autopilot scout: production | `CRON_TZ=Europe/Stockholm 44 8 * * *` | Run the autopilot-scout skill with lens `production`. Follow AUTOPILOT.md; stop if it disables you. (Only once a Sentry connector is attached.) |
| Autopilot builder | `CRON_TZ=Europe/Stockholm 47 0,3,6,9,12,15,18,21 * * *` (every three hours, plus chained runs) | Run the autopilot-build skill: delegate a fix for any open autopilot PR that needs one, and delegate every eligible, parallel-safe backlog item the limits allow to its own sub-agent, then validate each PR. Follow AUTOPILOT.md; stop if it disables you. |
| Autopilot reviewer | `CRON_TZ=Europe/Stockholm 17 2,5,8,11,14,17,20,23 * * *` (every three hours, 1.5 h after the builder, plus chained runs) | Run the autopilot-review skill: delegate each open PR's review to its own sub-agent, validate the reviews, merge the PRs that pass, one merge sub-agent at a time, ship the release train and update the Owner inbox. Follow AUTOPILOT.md; stop if it disables you. |
| Autopilot: product owner | `CRON_TZ=Europe/Stockholm 43 8 * * 1` | Run the autopilot-product skill: decide the backlog items AUTOPILOT.md lets you decide, recommend the rest, and update PRODUCT.md's direction and focus. Follow AUTOPILOT.md; stop if it disables you. |
| Autopilot retro | `CRON_TZ=Europe/Stockholm 53 17 * * 0` | Run the autopilot-retro skill for the past 7 days. Follow AUTOPILOT.md; stop if it disables you. |

The existing daily competitive-scan routine is replaced by "Autopilot scout:
competitors", which writes the same dated `GAP-` entries.

## Not yet built / roadmap

Every feature from the original scope, the competitive-analysis roadmap
(Waves 1-2), the Joy Gap backlog, and the maintenance, production-readiness,
UX-consistency, UX-friction and UX-audit passes has been built — each is
documented in its own section above.

**All open work lives in [`BACKLOG.md`](./BACKLOG.md)**, grouped by phase
(Phase 1: no schema change, parallel-safe · Phase 2: one migration each,
sequential · Phase 3: large, own PR · items needing a product decision), with
stable area-prefixed IDs (`AUTO-`, `SCALE-`, `BUDGET-`, `INFRA-`, …). That
includes what used to be listed here as "Deferred": item photos, bank sync,
a native app, social login and true offline support (`INFRA-1`…`INFRA-5`).

When an item ships, document it in the relevant section of this file and
delete it from `BACKLOG.md`. The planning docs that produced the shipped work
are kept in [`docs/archive/`](./docs/archive/) because code comments cite
them by item for design rationale; they're historical and not updated.
