# PRODUCT.md

Where Squirrel is heading, and the product decisions taken on the way.
The `autopilot-product` routine (see AUTOPILOT.md, "Product decisions")
maintains everything from "Direction" down. The owner writes this intro
and can overrule anything below by editing it on `master`, reverting a
decision's PR, or labelling a pending one `hold`.

Scouts read the Decision log before adding items, so a "no" here stays a
no until new evidence reopens it.

## Direction

The week since the last round went to the budget (hidden amounts, income
against expenses by month, an expense split across categories, prices per
unit), to pages that survive a failed save and 200% text, and to assistant
tools that search, tick off and look up prices. The next month finishes that
work: correct money first (refunds, GAP-90, are approved), then no lost
typing when a save or a receipt scan drops, on every page in the everyday
loop (shopping list → receipt → pantry → meal plan → budget). Assistant
tools should match what the app's own forms can do and fail in the user's
language. Scouts should look for friction in that loop, not new areas. Not
now: new areas, a second budgeting philosophy or Splitwise-style money
features (outside-household splits, multi-currency, itemized splits),
location features, loyalty cards, new paid infrastructure (hour-scale
reminders wait for it), native apps, or notifications without something
actually being wrong.

## Focus

Builder picks these, in order, right after `UX-` items.

1. `GAP-90`: refunds against an expense category (owner approved, #1895).

PERF-33 to PERF-36 wait on the owner's PERF-32b measurement.

## Owner inbox

Decisions only the owner can make, each with a recommended answer.

- `PERF-32b`: turn on `HOME_CACHE` in Vercel and measure Home (plan
  confirmed, #1704; steps in DEPLOYMENT.md, "Home cache"). PERF-33 to
  PERF-36 wait on the result.
- `AUTO-13`: owner chose the inbound address (#399); waiting on the owner to
  enable Resend inbound and accept temporary storage of receipt content.
- `UX-66`: owner wants the "who we are" sentence; reply on #736 with the accurate wording.
- `GAP-20`/`GAP-26` wait for real usage.

## Decision log

| Date | ID | Decision | Why | Reversible? |
|---|---|---|---|---|
| 2026-12-28 | GAP-90 | Build refunds as a "This is a refund" switch on Add/Edit expense that stores a negative amount on the expense row; a split refund negates the original shares | owner (#1895) | Yes |
| 2026-12-28 | UX-43 | Make screenshot baselines on the CI runner, about 30 screens, compared on release PRs only. Split: UX-43a (the workflow, written by the builder, merged by the owner), then UX-43b (the baselines) | owner (#1703) | Yes |
| 2026-12-28 | GAP-88b | Keep not doing hour-scale event reminders; they stay day-scale. Revisit if the app moves to a host with a frequent scheduler for another reason | owner (#1896) | Yes |
| 2026-12-28 | GAP-68 | Keep not storing loyalty-card numbers | owner (#2037) | Yes |
| 2026-12-21 | PRICE-1 | Keep not doing a price prompt when checking an item off | AUTO-4 shipped: rows prefill from `lastKnownPrice` and take an inline price edit (⋯ → Add price), and receipts price a whole trip; a field on the fastest, most repeated tap costs every shop for data those paths already collect | Yes |
| 2026-12-14 | GAP-41 | Keep not doing itemized (per-line) expense splitting | A schema and money-math change on the human-only split surface for a Splitwise trip feature; household splits are mostly shared groceries, where the flat split fits. No sign of demand | Yes |
| 2026-12-14 | GAP-38 | Keep not doing per-transaction currencies | Turns the one-currency money model (settle-up, Safe to spend, every total) into FX math for occasional trips abroad; logging the converted amount in a note covers it. No sign of demand | Yes |
| 2026-12-14 | GAP-37 | Keep not doing splits with people outside the household | Breaks the member-scoped tenancy every split relies on and stores names of people who never joined; Splitwise does group trips better. No sign of demand | Yes |
| 2026-12-07 | GAP-36 | Keep not doing zero-based ("give every dollar a job") budgeting | A second budgeting philosophy beside category limits and Safe to spend, which already subtracts what's still budgeted (UX-138); money math with no sign of demand | Yes |
| 2026-12-07 | GAP-19 | Keep not doing a "you're near the store" geofence reminder | Would make Squirrel collect location for the first time; background geofencing is unreliable in a PWA without a native app (INFRA-3), and the always-on list (AUTO-8) and "going shopping" (GAP-89) cover the need | Yes |
| 2026-12-07 | BUDGET-6 | Keep not doing a shared repository-style action layer for both budgets | A speculative abstraction over two separate models; the duplication worth removing is in small pure helpers (the 2026-12-07 code scan's MAINT-131), and MAINT-7 shipped without it | Yes |
| 2026-11-30 | MAINT-74 | Unblocked: build the wait for the dialog's fields before measuring | Five sightings through 2026-11-24 with a known fix; flaky specs are the loop's biggest cost | Yes |
| 2026-11-30 | MAINT-77 | Dropped the chunk-retry flake | No sighting since 2026-11-14; MAINT-122 (2026-11-20) fixed the refused-chunk retry race it matches. Re-file on the next sighting | Yes |
| 2026-11-30 | GAP-96 | Keep not doing an equipment and warranty register | Item's own recommendation: a new area off the everyday loop, and manuals or receipt photos need blob storage (INFRA-1) | Yes |
| 2026-11-27 | TASKS-GAME | Build the Acorn stash: an opt-in, off-by-default per-person chore game on household tasks (weekly piles, streaks, all-time totals), reversing the "no per-person scoring, in v1 or planned" rule. Completions are recorded only while a household has it on; an untick removes the acorn only within the undo window, and a re-tick after a later untick earns nothing (#1820) | owner, in a Claude Code session on 2026-11-27 | Hard (migration) |
| 2026-11-25 | UX-30 | Fix without the device check: money and quantity fields become decimal text fields that take "," | owner; the fix is safe on every browser, so the iPhone check would only decide timing | Yes |
| 2026-11-25 | PERF-32 | Chose (b): split into PERF-32a (tag helper, Redis handler and Home cached, behind `HOME_CACHE`, off by default) and PERF-32b (owner turns it on in Vercel and measures) | A build session can't take the production measurement; the flag keeps it dormant and reversible (#1704) | Yes |
| 2026-11-25 | GAP-35 | Build the household calendar: a `HouseholdEvent` (title, date, optional times, notes, who it's for, weekly/monthly/yearly repeat), an agenda page behind More, a light "Coming up" card on Home, and events in the `.ics` feed with RRULEs; everyone sees every event; reminders later (GAP-88) | owner | Hard (migration) |
| 2026-11-25 | MAINT-7 | Convert the household budget's errors now; BUDGET-6 no longer blocks it | owner; the conversion doesn't depend on BUDGET-6's answer, which stays open as its own question | Yes |
| 2026-11-23 | UX-36b | Offline adds only, replayed through smart add's existing "already on the list" dedupe; offline price edits not planned | In-store need is remembering an item; no client ids or new merge rules; money stays online (UX-36) | Yes |
| 2026-11-23 | MAINT-38 | Dropped the item-page heading flake | No sighting since 2026-10-20 across dozens of gates; the wait is client hydration, so neither offered fix fits. Re-file on the next sighting | Yes |
| 2026-11-09 | UX-176 | Define the shadow and type tokens in `@theme`, migrate the call sites | Item's own recommended option | Yes |
| 2026-11-09 | UX-177 | Character pass starts with the acorn progress ring only; (a), (c), (d) parked | Smallest reversible test of brand on daily screens | Yes |
| 2026-11-02 | UX-66 | Translate the legal pages to Swedish; "who we are" wording follows from the owner | owner (#736) | Yes |
| 2026-11-02 | UX-125, UX-89 | Add `InventoryItem.everStocked` with partial backfill, then `createdFromList`; never-stocked items hidden from "out" | owner (#735) | Hard (migration) |
| 2026-11-02 | PERF-11 | Dropped: Vercel and database regions already match | owner (#400) | Yes |
| 2026-10-26 | PERF-21 | Client page cache of 15 s (`staleTimes.dynamic`) | Instant tab switches; a partner's change on a shared list still shows within seconds | Yes |
| 2026-10-20 | AUTO-13 | Inbound receipt email address, forwarded receipts land as pending review only; stays blocked until Resend inbound is enabled | owner (#399) | Yes |
| 2026-10-20 | BUDGET-5 | Personal budget gets its own short starter set via the same picker, then the onboarding components merge | owner (#398) | Yes |
| 2026-10-20 | UX-138 | Safe to spend subtracts unspent limited-category remainder as a "Still budgeted" line; pace projection becomes a qualifier | owner (#397) | Yes |
| 2026-10-20 | UX-136 | Opt-in, tagged sample data with one-tap clear | owner (#396) | Yes |
| 2026-10-20 | UX-135 | Valid single-use verification token signs the user in | owner (#395) | Yes |
| 2026-10-19 | GAP-57 | Build the morning dinner nudge only as a per-user opt-in toggle, default off, one entry per day | Item's own recommendation; opt-in keeps Guardrails on noisy positive alerts | Yes |
| 2026-10-19 | UX-137 | Recurring tasks reschedule from the start of the local day; weekly+ keep an anchor day; no per-task mode yet | Item's own recommended option; fixes "Next due today" on completed rows with no schema | Yes |
| 2026-10-15 | UX-36 | Offline v1: cached shopping list plus a queue of ticks only; adds and price edits later | Smallest in-store slice with no merge conflicts; auth and money stay online-only | Yes |
| 2026-10-15 | UX-38 | Squirrel mark in empty states and a list-completed celebration; no new assets, no budget celebration | Ships now; Guardrails keep money surfaces free of celebration or loss-aversion | Yes |
| 2026-10-05 | GAP-43 | Build "copy recipe as text" only; no public share link | Delivers the need without the app's first unauthenticated read | Yes |
| 2026-10-05 | GAP-39 | Opt-in "Plan leftovers" prompt after cooking, no auto-scheduling | Suggest, don't silently mutate; no new state | Yes |
| 2026-10-05 | TASKS-1 | Keep not doing a "tasks cleared" bell alert | Item's own recommended default; weekly recap already covers it; Guardrails warn against noisy positive alerts | Yes |
