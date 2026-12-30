import { SampleDataCard } from "@/components/dashboard/sample-data-card";
import { GettingStarted, type GettingStartedStep } from "@/components/dashboard/getting-started";
import { TodayBlock, type TodayMissing, type TodayTask } from "@/components/dashboard/today-block";
import { ShoppingPantryCard } from "@/components/dashboard/shopping-pantry-card";
import { SafeToSpendTiles } from "@/components/dashboard/safe-to-spend-tiles";
import { HomeAddToList } from "@/components/dashboard/home-add-to-list";
import { ComingUpCard } from "@/components/dashboard/coming-up-card";
import { WrappedHomeCard } from "@/components/wrapped/wrapped-home-card";
import { isWrappedSeason, wrappedYear } from "@/lib/wrapped/wrapped-season";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import { isHouseholdStepSkipped } from "@/lib/household-step-skip";
import { isGettingStartedCelebrated, isGettingStartedDismissed } from "@/lib/getting-started-dismiss";
import { getTimeZone } from "@/lib/get-time-zone";
import { getDictionary, getLocale } from "@/lib/i18n/get-dictionary";
import { datedName, format, plural } from "@/lib/i18n/format";
import { loadPersonalBudgetPosition } from "@/lib/personal-budget-position";
import { getPersonalBudgetStartDay } from "@/lib/personal-budget-period";
import { periodBounds, periodKeyOf } from "@/lib/budget-date-utils";
import { isTaskOpen } from "@/app/dashboard/tasks/recurrence";
import { daysOverdue, getTaskDueDay, sortByUrgency, todayDayNumber } from "@/app/dashboard/tasks/task-due";
import { createBudgetMoneyFormat } from "@/lib/currency";
import { getHideAmounts } from "@/lib/get-hide-amounts";
import { withCommonUnits } from "@/lib/units";
import { loadIncomingByItem } from "@/lib/incoming-stock";
import { loadHomeData } from "@/lib/home-data";
import { COOK_PARAM } from "@/app/dashboard/meal-planning/meal-types";
import { SETUP_FULL_CARD_MAX_DONE, pickTargetList, pickUseSoon, summarizePantry } from "@/lib/home-summary";
import { Greeting } from "@/components/dashboard/greeting";
import { WelcomeToast } from "@/components/dashboard/welcome-toast";
import { firstName } from "@/lib/greeting";
import { PageTitle } from "@/components/dashboard/page-title";
import { LazyDialogErrorMessage } from "@/components/ui/lazy-dialog";

// UX-70: how many tasks the Today block lists before "N more".
const TODAY_TASK_LIMIT = 5;
// UX-HOME-2: how many "Use soon" chips before "N more".
const USE_SOON_LIMIT = 5;
// UX-HOME-3: how many missing ingredients the Today line names before "N more".
const MISSING_NAMES_LIMIT = 3;

// Home (UX-HOME-1..4, the Oct 2026 redesign; REQUIREMENTS.md "Home"): the
// screen that answers "what needs me now?" in about one phone screen. Three
// cards: Today (dinner, leftovers, tasks), Shopping & pantry, and Safe to
// spend, plus setup while a household is new. On a phone they stack in that
// order; from `lg` Today ("doing") takes the left column and the other two
// ("checking") the right. Everything is loaded here in one parallel batch
// and handed to the cards as plain values.
export default async function DashboardOverviewPage(props: PageProps<"/dashboard">) {
  const [{ household, userId }, dict, locale, searchParams, timeZone, hideAmounts] = await Promise.all([
    requireHousehold(),
    getDictionary(),
    getLocale(),
    props.searchParams,
    getTimeZone(),
    getHideAmounts(),
  ]);
  // UX-135: set by the verification link's sign-in (verifyEmailAction).
  const showWelcome = searchParams.welcome === "1";

  const now = new Date();

  const [
    user,
    {
      todayTasks,
      items,
      activeLists,
      shoppingListCount,
      householdBudget,
      tonightEntries,
      tonightMissing,
      plannedMealCount,
      prepBatches,
      sampleState,
    },
    memberCount,
    personalBudgetCategoryCount,
    personalPosition,
    householdStepSkipped,
    gettingStartedDismissed,
    gettingStartedCelebrated,
    incomingByItem,
  ] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { displayName: true } }),
    // The household's tasks, pantry, lists, budget and meals in one call,
    // cached across requests when the Home cache is on (PERF-32a). What
    // follows stays per request: see src/lib/home-data.ts for why each does.
    loadHomeData(household, userId, now),
    prisma.householdMember.count({
      where: { householdId: household.id, userId: { not: userId } },
    }),
    prisma.personalBudgetCategory.count({ where: { userId } }),
    // The exact same number Personal Budget shows for this month — shared
    // bills, what's owed to household members, due payments and savings
    // included. See src/lib/personal-budget-position.ts. On the user's own
    // budget month (User.personalBudgetMonthStartDay): today's period, the
    // one Personal Budget opens on. Also the source of the balances under
    // the Safe to spend tiles.
    getPersonalBudgetStartDay(userId).then((startDay) => {
      const { start, end } = periodBounds(periodKeyOf(now, startDay), startDay);
      return loadPersonalBudgetPosition({
        userId,
        monthStart: start,
        monthEnd: end,
        startDay,
        sharedLabel: dict.personalBudget.shared.sharedBadge,
      });
    }),
    isHouseholdStepSkipped(household.id),
    isGettingStartedDismissed(household.id),
    isGettingStartedCelebrated(household.id),
    // Stock ticked off but not put away yet: "Add N" counts it as covered,
    // as the action behind it does.
    loadIncomingByItem(prisma, household.id, now),
  ]);
  const budgetCategoryCount = householdBudget.count;

  // Open tasks first, yours before the household's unassigned ones (stable,
  // so each group keeps its oldest-first order), then by urgency (UX-133):
  // overdue, due today, due later, undated. The sort is stable too, so the
  // order above breaks ties, and the overdue ones are never cut off by the
  // "N more" limit.
  const today = todayDayNumber(now, timeZone);
  const openTasks = sortByUrgency(
    todayTasks
      .filter((t) => isTaskOpen(t, now, timeZone))
      .map((t) => ({
        id: t.id,
        title: t.title,
        unassigned: t.assignedToMemberId === null,
        dueDay: getTaskDueDay(t, timeZone),
      }))
      .sort((a, b) => Number(a.unassigned) - Number(b.unassigned)),
    today,
  ).map(({ dueDay, ...task }) => ({ ...task, overdueDays: daysOverdue(dueDay, today) }));
  const shownTasks: TodayTask[] = openTasks.slice(0, TODAY_TASK_LIMIT);

  // The list everything on Home adds to: "Add N", "Add to list" and the
  // missing ingredients all land on the same one.
  const target = pickTargetList(activeLists);
  const targetRef = target ? { id: target.id, name: target.name } : null;

  // --- Today ---------------------------------------------------------------
  const tonightNames = tonightEntries
    .map((entry) => entry.recipe?.name ?? entry.freeformName)
    .filter((name): name is string => !!name);
  const tonightRecipes = tonightEntries.filter((entry) => entry.recipe);
  // Cook mode is for a recipe with steps (the recipe sheet's own rule).
  const cookable = tonightRecipes.find((entry) => entry.recipe?.instructions?.trim());
  const dinner =
    tonightNames.length > 0
      ? {
          name: tonightNames.join(", "),
          // Portions for the one planned recipe; a freeform meal has none
          // worth naming, and two dinners would need two.
          detail:
            tonightEntries.length === 1 && tonightRecipes.length === 1
              ? format(plural(tonightRecipes[0].portions, dict.dashboard.today.portions), {
                  count: tonightRecipes[0].portions,
                })
              : null,
          cookHref: cookable
            ? `/dashboard/meal-planning?tab=recipes&recipe=${cookable.recipe!.id}&${COOK_PARAM}=1`
            : null,
        }
      : null;
  // Minus what's already waiting on the list Add N fills, matched the way
  // the action dedupes (by inventory item, else by name), so the line goes
  // once its ingredients are on the list rather than offering them again.
  const pendingOnTarget = target?.items ?? [];
  const onTargetIds = new Set(pendingOnTarget.map((row) => row.inventoryItemId).filter(Boolean));
  const onTargetNames = new Set(pendingOnTarget.map((row) => row.name.trim().toLowerCase()));
  const missingItems = tonightMissing.items.filter(
    (item) => !onTargetIds.has(item.key) && !onTargetNames.has(item.name.trim().toLowerCase()),
  );
  const listFormat = new Intl.ListFormat(locale, { type: "conjunction" });
  const missingNames =
    missingItems.length <= MISSING_NAMES_LIMIT
      ? missingItems.map((item) => item.name)
      : [
          ...missingItems.slice(0, MISSING_NAMES_LIMIT - 1).map((item) => item.name),
          format(plural(missingItems.length - (MISSING_NAMES_LIMIT - 1), dict.dashboard.today.missingMore), {
            count: missingItems.length - (MISSING_NAMES_LIMIT - 1),
          }),
        ];
  const missing: TodayMissing | null =
    missingItems.length > 0
      ? {
          text: format(dict.dashboard.today.missing, { names: listFormat.format(missingNames) }),
          rows: missingItems.map((item) => ({
            name: item.name,
            quantity: item.missingQuantity,
            unit: item.unit,
            note: item.note,
          })),
          target: targetRef,
          // What the action names a list it has to start (cooking-actions.ts).
          newListName: datedName(dict.shoppingList.defaultNamePrefix, locale),
        }
      : null;

  // GAP-49: batches still holding portions, soonest eat-by first
  // (getActiveBatches' order). An emptied batch whose last portions are only
  // planned stays on the Prep tab, but here it's nothing left to eat.
  // Formatted in UTC like the Prep tab, so server and browser name one day.
  const prepDayFormat = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
  const leftovers = prepBatches
    .filter((batch) => batch.remainingPortions > 0)
    .slice(0, 3)
    .map((batch) => ({
      id: batch.id,
      name: batch.recipeName,
      detail: [
        format(plural(batch.totalPortions, dict.mealPlanning.prepPortionsLeft), {
          remaining: batch.remainingPortions,
          total: batch.totalPortions,
        }),
        batch.expiryDate
          ? format(dict.mealPlanning.prepEatBy, { day: prepDayFormat.format(new Date(batch.expiryDate)) })
          : null,
      ]
        .filter(Boolean)
        .join(" · "),
    }));

  // --- Shopping & pantry ---------------------------------------------------
  const pendingShoppingItems = activeLists.reduce((sum, list) => sum + list.items.length, 0);
  const onListItemIds = new Set(activeLists.flatMap((list) => list.items.map((row) => row.inventoryItemId)));
  const pantry = summarizePantry(items, {
    onAnyListIds: onListItemIds,
    targetPendingIds: new Set((target?.items ?? []).map((row) => row.inventoryItemId)),
    incomingByItem,
  });
  // UX-71: the warning links to the inventory filtered to what it names.
  const lowHref = pantry.lowCount > 0 ? "/dashboard/inventory?status=low" : "/dashboard/inventory?status=out";
  const useSoon = pickUseSoon(items, now, timeZone, USE_SOON_LIMIT);

  // --- Safe to spend -------------------------------------------------------
  // GAP-97: these follow the budget pages' "Hide amounts" (the toggle is
  // there, not here). Personal amounts carry no currency, as on Personal budget.
  const personalFormat = createBudgetMoneyFormat(locale, null, hideAmounts);
  const personalTile =
    personalBudgetCategoryCount > 0
      ? {
          amount: personalFormat.format(personalPosition.safeToSpend),
          status: personalPosition.safeToSpendStatus,
        }
      : null;
  const householdTile = householdBudget.safeToSpend
    ? {
        amount: createBudgetMoneyFormat(locale, household.currencyCode, hideAmounts).format(
          householdBudget.safeToSpend.amount,
        ),
        status: householdBudget.safeToSpend.status,
      }
    : null;
  const debts = personalPosition.householdDebts;


  const gettingStartedSteps: GettingStartedStep[] = [
    {
      key: "household",
      href: "/dashboard/household",
      done: memberCount > 0,
      skipped: memberCount === 0 && householdStepSkipped,
    },
    { key: "inventory", href: "/dashboard/inventory", done: items.length > 0 },
    { key: "shoppingList", href: "/dashboard/shopping-list", done: shoppingListCount > 0 },
    { key: "mealPlan", href: "/dashboard/meal-planning", done: plannedMealCount > 0 },
    { key: "budget", href: "/dashboard/budget", done: budgetCategoryCount > 0 },
    // No personal-budget step (UX-69): the "You" tile's "Set up" already is
    // that feature's call to action.
  ];
  const setupDone = gettingStartedSteps.filter((step) => step.done || step.skipped).length;
  // UX-HOME-4: in the first days setup is the one job, so the full card
  // leads the page; once it's a strip it follows the cards.
  const setupFirst = setupDone <= SETUP_FULL_CARD_MAX_DONE;
  const setup = !gettingStartedDismissed && (
    <GettingStarted
      steps={gettingStartedSteps}
      celebrated={gettingStartedCelebrated}
      dict={dict.dashboard.gettingStarted}
      requestFailed={dict.errors.requestFailed}
    />
  );

  // Today's date as the subtitle, in the user's own time zone (a planning
  // aid: "is it Thursday already?"). Server-rendered, so it can't drift on
  // hydration; capitalised because a Swedish weekday is lowercase.
  const dateLine = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone,
  }).format(now);
  const subtitle = dateLine.charAt(0).toLocaleUpperCase(locale) + dateLine.slice(1);

  const sl = dict.shoppingList;

  return (
    // PERF-26: what the lazily loaded "Add to list" dialog says when its
    // chunk can't be fetched.
    <LazyDialogErrorMessage message={dict.errors.generic}>
      <div className="flex flex-col gap-6">
        {showWelcome && (
          <WelcomeToast message={format(dict.dashboard.welcome, { name: firstName(user.displayName) })} />
        )}
        {/* No primary action: Home is a summary that hands off to the
            feature pages. text-balance (inherited by the H1) keeps a long
            greeting from leaving the name alone on the second line. */}
        <div className="min-w-0 text-balance">
          <PageTitle>
            <Greeting name={firstName(user.displayName)} dict={dict.dashboard.greeting} />
          </PageTitle>
          <p className="text-sm text-muted-foreground">{subtitle}</p>
        </div>

        {setupFirst && setup}

        <div className="grid gap-6 lg:grid-cols-2 lg:items-start">
          <div className="flex min-w-0 flex-col gap-6">
            <TodayBlock
              tasks={shownTasks}
              moreTaskCount={openTasks.length - shownTasks.length}
              dinner={dinner}
              missing={missing}
              leftovers={leftovers}
              dict={dict.dashboard.today}
              missingDict={{
                missingIngredientsAddedToast: dict.mealPlanning.missingIngredientsAddedToast,
                missingIngredientsToppedUpToast: dict.mealPlanning.missingIngredientsToppedUpToast,
                missingIngredientsAddedAndToppedUpToast: dict.mealPlanning.missingIngredientsAddedAndToppedUpToast,
                missingIngredientsAlreadyOnListToast: dict.mealPlanning.missingIngredientsAlreadyOnListToast,
                openList: dict.mealPlanning.openShoppingList,
                requestFailed: dict.errors.requestFailed,
              }}
              locale={locale}
              taskDict={{
                toggleCompleteAriaLabel: dict.tasks.toggleCompleteAriaLabel,
                toggleIncompleteAriaLabel: dict.tasks.toggleIncompleteAriaLabel,
                doneToast: dict.tasks.doneToast,
                usedToast: dict.tasks.usedToast,
                undo: dict.tasks.swipe.undo,
                saveFailedToast: dict.tasks.saveFailedToast,
                overdueLabel: dict.tasks.overdueLabel,
              }}
            />
            {/* GAP-35: the next few calendar events, or nothing. One small
                indexed query of its own, rendered with the page rather than
                streamed in after it, so the cards below never jump (M8). */}
            <ComingUpCard
              householdId={household.id}
              today={today}
              locale={locale}
              dict={dict.dashboard.comingUp}
              calendarDict={dict.calendar}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-6">
            <ShoppingPantryCard
              lists={activeLists}
              pendingCount={pendingShoppingItems}
              pantry={pantry}
              hasItems={items.length > 0}
              lowHref={lowHref}
              target={targetRef}
              useSoon={useSoon.shown}
              moreUseSoonCount={useSoon.moreCount}
              // UTC, like pickUseSoon's day: a typed date is a UTC midnight.
              laterDayFormat={new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" })}
              dict={dict.dashboard.pantry}
              shoppingDict={{
                addLowStockAddedToast: sl.addLowStockAddedToast,
                addLowStockNoneToast: sl.addLowStockNoneToast,
              }}
              saveFailedToast={dict.errors.generic}
              addToList={
                target && (
                  <HomeAddToList
                    label={dict.dashboard.addToList}
                    listId={target.id}
                    inventoryItems={items.map(({ id, name, category, unit }) => ({ id, name, category, unit }))}
                    units={withCommonUnits([...new Set(items.map((item) => item.unit))].sort())}
                    dict={{
                      add: sl.add,
                      addItem: sl.addItem,
                      addItemDialogTitle: sl.addItemDialogTitle,
                      addItemNamePlaceholder: sl.addItemNamePlaceholder,
                      addItemQuantityAriaLabel: sl.addItemQuantityAriaLabel,
                      addItemUnitPlaceholder: sl.addItemUnitPlaceholder,
                      addUnconfirmed: sl.addUnconfirmed,
                      saveFailedToast: sl.saveFailedToast,
                      adding: sl.adding,
                      autoLinkedName: sl.autoLinkedName,
                      autoLinkedGuess: sl.autoLinkedGuess,
                      autoLinkedChange: sl.autoLinkedChange,
                      needsMappingToast: sl.needsMappingToast,
                      editItem: sl.editItem,
                      comboboxNoMatches: sl.comboboxNoMatches,
                      comboboxAddNew: sl.comboboxAddNew,
                      comboboxClear: sl.comboboxClear,
                      comboboxShowSuggestions: sl.comboboxShowSuggestions,
                    }}
                    locale={locale}
                    barcodeDict={dict.barcodeScanner}
                  />
                )
              }
            />
            {/* Always shown: either the "You" tile has a number, or its "Set
                up" is the personal budget's one call to action on Home
                (UX-69), even for a household with no budget at all. */}
            <SafeToSpendTiles
              personal={personalTile}
              household={householdTile}
              debts={debts}
              showHouseholdName={personalPosition.showHouseholdName}
              numberFormat={personalFormat}
              dict={dict.dashboard.money}
              debtsDict={dict.budget.safeToSpend}
            />
          </div>
        </div>

        {/* Squirrel Wrapped, around the turn of the year only: a quiet
            pointer below the cards, since Home's job is "what needs me now". */}
        {isWrappedSeason(now, timeZone) && (
          <WrappedHomeCard year={wrappedYear(now, timeZone)} dict={dict.wrapped.homeCard} />
        )}

        {!setupFirst && setup}

        {/* UX-136: opt-in sample data for an empty household, and the way out. */}
        {(sampleState.hasSample || sampleState.isEmpty) && (
          <SampleDataCard
            mode={sampleState.hasSample ? "clear" : "offer"}
            dict={dict.dashboard.sampleData}
            requestFailed={dict.errors.requestFailed}
          />
        )}
      </div>
    </LazyDialogErrorMessage>
  );
}
