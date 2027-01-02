"use client";

// "What needs my attention right now" card, rendered by BudgetTabs (both
// budget pages) on the Overview landing tab right under Safe to spend, so
// it's reachable without switching tabs or scrolling — unlike Bills & income
// (bills-and-income-panel.tsx), which lives on the Setup tab and handles
// add/edit/pause/delete. This card lists categories near or over their limit
// (LimitAlertList, budget redesign Oct 2026: they used to be a card of their
// own above this one), then templates with status "due" with the quick
// actions: log a transaction, or mark accounted for.
// Merged from the formerly-separate PersonalDueRecurringWidget (BUDGET-2) —
// the sharedDueRows/sharedExpenseHouseholds/showHouseholdName props below
// are only ever non-empty on the personal budget page, see their doc
// comments.

import { useTransition } from "react";
import Link from "next/link";
import { Check, CheckCircle2, Ellipsis, Users, Zap } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type {
  MemberOption,
  TransactionFormAction,
} from "@/components/budget/transaction-dialog";
import type {
  ShareableHousehold,
  SharedExpensePrefill,
} from "@/components/personal-budget/log-shared-expense-dialog";
import {
  PlannedBillAmountLine,
  PlannedBillLogPayment,
  type PlannedExpenseRow,
} from "@/components/budget/planned-expenses-panel";
import type { RecurringTemplateListRow } from "@/components/budget/recurring-templates-panel";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";
import { useBudgetRequestFailed } from "@/components/budget/budget-form";
import { format } from "@/lib/i18n/format";
import type { ActionState } from "@/lib/actions/auth";
import { plannedTexts, type BudgetDict } from "@/components/budget/budget-dict";
import type { CategoryRow } from "@/components/budget/category-manager";
import type { Dictionary, Locale } from "@/lib/i18n/get-dictionary";
import { useBudgetMoneyFormat } from "@/components/budget/hide-amounts-context";
import { LazyTransactionDialog, LazyLogSharedExpenseDialog } from "@/components/budget/lazy-budget-dialogs";
import { LimitAlertList, type LimitAlertRow } from "@/components/budget/limit-alerts";

// A household RecurringTemplate the user has opted into a split for (see
// docs/archive/PERSONAL_HOUSEHOLD_BUDGET_LINK.md) that's due but not yet
// posted this period — the "Rent pops up under my personal budget" case.
// Rendered inline with the user's own due templates, badged "Shared" and
// linking back to the household budget instead of offering log/acknowledge
// controls, since the household budget stays the one place these get logged
// or acknowledged. Only ever non-empty on the personal budget page.
export type SharedDueRow = {
  id: string;
  name: string;
  categoryName: string;
  /** The template's own type — a shared *saving* counts towards "due
   * savings" in the personal budget's headline, not "due payments". */
  type: "INCOME" | "EXPENSE" | "SAVINGS";
  /** This user's own share (RecurringTemplateSplit.amountOwed) — never the
   * template's full expected amount. */
  amount: number;
  householdName: string;
  /** For the "View in {household} Budget" link, which every shared row has. */
  householdId: string;
  /** What "Log payment" needs to log the whole bill (not just this user's
   * share) against the template — see SharedExpensePrefill. Absent on a
   * planned bill's share (BUDGET-8), which is paid from the household's
   * Budget page, so no "Log payment" shows. */
  logPrefill?: SharedExpensePrefill;
};

export function DueRecurringWidget({
  limitAlerts = [],
  templates,
  hasTemplates,
  hadTemplatesInMonth,
  plannedDue = [],
  sharedDueRows = [],
  sharedExpenseHouseholds = [],
  showHouseholdName = false,
  categories,
  members = [],
  currentMemberId = "",
  monthKey,
  dict,
  logSharedDialogDict,
  locale,
  currencyCode,
  onManageClick,
  onAcknowledge,
  onLogAsIs,
  createTransactionAction,
  updateTransactionAction,
}: {
  /** UX-108: categories at 90% or more of their limit, worst first. Listed
   * first, since a blown limit is the most urgent thing on the card. */
  limitAlerts?: LimitAlertRow[];
  /** Already filtered to `status === "due"` — see page.tsx. */
  templates: RecurringTemplateListRow[];
  /** Whether the household (or user) has any active recurring template at
   * all, due or not — distinguishes "nothing set up yet" from "all caught
   * up". */
  hasTemplates: boolean;
  /** UX-118: whether any of them already existed in the month being
   * viewed. `false` with `hasTemplates` true means a month from before
   * they were set up: nothing was due, which is not "set them up". */
  hadTemplatesInMonth: boolean;
  /** Outstanding (overdue or due) planned bills, BUDGET-8, and planned
   * income expected this month — already filtered with
   * isPlannedItemCounted. Listed after the templates; any entry counts as
   * content, so the "nothing set up" state doesn't show. On the personal
   * budget page these are the user's own planned items. */
  plannedDue?: PlannedExpenseRow[];
  /** The user's own share of due-but-not-yet-posted shared household
   * RecurringTemplates (see SharedDueRow's doc comment) — merged straight
   * into the due list below, badged "Shared". Always `[]` on the household
   * budget page. */
  sharedDueRows?: SharedDueRow[];
  /** Households the user can log a shared expense into (more than one
   * member each) — a sharedDueRows entry only gets a "Log payment" button
   * when its household is in here. Always `[]` on the household budget
   * page. See LogSharedExpenseDialog. */
  sharedExpenseHouseholds?: ShareableHousehold[];
  /** Only show which household a shared row belongs to once the user is in
   * more than one — see docs/archive/PERSONAL_HOUSEHOLD_BUDGET_LINK.md §6.
   * Meaningless (and always `false`) whenever sharedDueRows is empty. */
  showHouseholdName?: boolean;
  categories: CategoryRow[];
  /** Every member of the active household — see TransactionDialog's
   * identical prop. Always `[]` on the personal budget page (BUDGET-2). */
  members?: MemberOption[];
  currentMemberId?: string;
  /** "YYYY-MM" of the month currently being browsed — threaded to
   * TransactionDialog's "Log transaction" trigger (F11), to "Log as-is" and
   * "Mark as accounted for" (UX-243) and, on the personal budget page, to a
   * shared row's "View in {household} Budget" link. */
  monthKey: string;
  dict: BudgetDict;
  /** The full personal-budget dictionary, needed only to satisfy
   * LogSharedExpenseDialog's own (wider) dict type — see that component's
   * doc comment. Only ever read when sharedExpenseHouseholds is non-empty,
   * which never happens on the household budget page, so it's left
   * undefined there. */
  logSharedDialogDict?: Dictionary["personalBudget"];
  locale: Locale;
  // GAP-13: the household's display currency; null keeps plain numbers.
  currencyCode?: string | null;
  onManageClick: () => void;
  /** acknowledgeTemplatePeriodAction (household) or
   * acknowledgePersonalTemplatePeriodAction (personal). */
  onAcknowledge: (id: string, monthKey: string) => Promise<ActionState>;
  /** logRecurringTemplateAction (household) or
   * logPersonalRecurringTemplateAction (personal). */
  onLogAsIs: (id: string, monthKey: string) => Promise<ActionState>;
  createTransactionAction: TransactionFormAction;
  updateTransactionAction: TransactionFormAction;
}) {
  const [isPending, startTransition] = useTransition();
  const requestFailed = useBudgetRequestFailed();
  const numberFormat = useBudgetMoneyFormat(locale, currencyCode);
  // Due dates are UTC-noon calendar days, so they're shown in UTC (as in
  // PlannedExpensesPanel).
  const dateFormat = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });

  const dueCount = templates.length + plannedDue.length + sharedDueRows.length;
  const count = limitAlerts.length + dueCount;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        {/* A real heading, so the Overview has an outline for a screen
            reader (it had only the page's h1). */}
        <h2 className="flex items-center gap-2 font-heading text-base font-semibold">
          {dict.dueWidget.title}
          {count > 0 && (
            <Badge variant="secondary" className="tabular-nums">
              {count}
            </Badge>
          )}
        </h2>
        {/* UX-118: a link, not a ghost button that reads as a stray label. */}
        {/* UX-224: its label wraps at large text; one line ran out of the card. */}
        <Button
          type="button"
          variant="link"
          size="sm"
          className="max-w-full shrink text-left whitespace-normal max-sm:h-auto max-sm:min-h-11 pointer-coarse:h-auto pointer-coarse:min-h-11"
          onClick={onManageClick}
        >
          {dict.dueWidget.manageButton}
        </Button>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <LimitAlertList alerts={limitAlerts} numberFormat={numberFormat} dict={dict.safeToSpend} />
        {/* With a category over its limit already listed, "all caught up"
            (or "set up bills") would contradict the row right above it, so
            the empty states only show on an otherwise empty card. */}
        {limitAlerts.length > 0 && dueCount === 0 ? null : !hasTemplates && sharedDueRows.length === 0 && plannedDue.length === 0 ? (
          <p className="text-sm text-muted-foreground">{dict.dueWidget.noTemplatesBody}</p>
        ) : !hadTemplatesInMonth && templates.length === 0 && sharedDueRows.length === 0 && plannedDue.length === 0 ? (
          <p className="text-sm text-muted-foreground">{dict.dueWidget.nothingDueBody}</p>
        ) : templates.length === 0 && sharedDueRows.length === 0 && plannedDue.length === 0 ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <CheckCircle2 className="size-4 text-success" />
            <span>
              <span className="font-medium text-foreground">{dict.dueWidget.allCaughtUpTitle}</span>
              {" — "}
              {dict.dueWidget.allCaughtUpBody}
            </span>
          </div>
        ) : (
          // A container, so a row can tell when its name has no room (UX-224):
          // below 16rem (rem, so it trips at large text, not on a 320 px
          // phone) the name takes the whole line and the actions the next.
          // Beside them it stacked two or three letters per line.
          <div className="@container flex flex-col gap-2">
            {/* Phone pass (Oct 2026), P4: one compact row per item — name, then
                amount and category in caption size, with one "Log" and a
                "More" menu for the two rarer actions. Three buttons in a
                row used to wrap each item to ~370 px on a phone.
                UX-216 (DESIGN.md M9): names and categories wrap in full in
                every row below, as on the Setup tab. No clamp and no
                `title`: touch can't open a tooltip, and the row itself
                doesn't lead anywhere that shows the rest. */}
            {templates.map((template) => (
              <div key={template.id} className="flex items-center gap-2 rounded-md border py-1.5 pr-1.5 pl-3 @max-[16rem]:flex-wrap">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5 @max-[16rem]:basis-full">
                  <span className="break-words font-medium">{template.name}</span>
                  <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
                    {/* One run of text, so a long category wraps after the
                        amount instead of leaving it and the dot alone. */}
                    <span className="min-w-0 max-w-full break-words">
                      <span className="tabular-nums">{numberFormat.format(template.amount)}</span>
                      <span aria-hidden>{" · "}</span>
                      <span>{template.categoryName}</span>
                    </span>
                    {template.splits.length > 0 && (
                      <Badge variant="secondary">{dict.recurring.split?.splitBadge}</Badge>
                    )}
                  </span>
                </div>
                <LazyTransactionDialog
                  numberFormat={numberFormat}
                  dict={dict}
                  categories={categories}
                  members={members}
                  currentMemberId={currentMemberId}
                  monthKey={monthKey}
                  prefillFromTemplate={{
                    templateId: template.id,
                    categoryId: template.categoryId,
                    amount: template.amount,
                    description: template.name,
                    frequency: template.frequency,
                    splits: template.splits,
                    dayOfMonth: template.dayOfMonth,
                  }}
                  createAction={createTransactionAction}
                  updateAction={updateTransactionAction}
                  trigger={
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={format(dict.dueWidget.logAriaLabel, { name: template.name })}
                    >
                      {dict.dueWidget.log}
                    </Button>
                  }
                />
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={isPending}
                        aria-label={format(dict.dueWidget.moreAriaLabel, { name: template.name })}
                      >
                        <Ellipsis className="size-4" />
                      </Button>
                    }
                  />
                  <DropdownMenuContent align="end" className="w-auto">
                    <DropdownMenuItem
                      onClick={() =>
                        startTransition(async () => {
                          const result = await settleOptimisticAction(
                            () => onLogAsIs(template.id, monthKey),
                            requestFailed,
                          );
                          if (result) toast.success(format(dict.recurring.loggedAsIsToast, { name: template.name }));
                        })
                      }
                    >
                      <Zap />
                      {dict.recurring.logAsIs}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() =>
                        startTransition(async () => {
                          const result = await settleOptimisticAction(
                            () => onAcknowledge(template.id, monthKey),
                            requestFailed,
                          );
                          if (result) toast.success(format(dict.recurring.acknowledgedToast, { name: template.name }));
                        })
                      }
                    >
                      <Check />
                      {dict.recurring.markAccountedFor}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ))}
            {/* Same shape as the recurring items above: name and
                category, then amount and due date in caption size, with the
                one action at the end. */}
            {plannedDue.map((bill) => (
              <div key={bill.id} className="flex items-center gap-2 rounded-md border py-1.5 pr-1.5 pl-3 @max-[16rem]:flex-wrap">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5 @max-[16rem]:basis-full">
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
                    <span className="min-w-0 max-w-full break-words font-medium">{bill.name}</span>
                    <span className="min-w-0 max-w-full break-words text-xs text-muted-foreground">
                      {bill.categoryName}
                    </span>
                  </span>
                  <PlannedBillAmountLine
                    bill={bill}
                    numberFormat={numberFormat}
                    dateFormat={dateFormat}
                    t={plannedTexts(dict, bill.type)}
                  />
                </div>
                {/* Already paid after this (past) month: nothing left to log. */}
                {bill.paidAt === null && (
                  <div className="shrink-0">
                    <PlannedBillLogPayment
                      bill={bill}
                      dict={dict}
                      t={plannedTexts(dict, bill.type)}
                      numberFormat={numberFormat}
                      categories={categories}
                      members={members}
                      currentMemberId={currentMemberId}
                      monthKey={monthKey}
                      createTransactionAction={createTransactionAction}
                      updateTransactionAction={updateTransactionAction}
                    />
                  </div>
                )}
              </div>
            ))}
            {sharedDueRows.map((row) => (
              <div
                key={row.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 max-w-full break-words font-medium">{row.name}</span>
                    {/* The badge is one line by default; a long category
                        grows it instead of being cut. */}
                    <Badge variant="secondary" className="h-auto min-w-0 max-w-full whitespace-normal wrap-anywhere">
                      {row.categoryName}
                    </Badge>
                    <Badge variant="outline" className="gap-1">
                      <Users className="size-3" />
                      {dict.shared?.sharedBadge}
                    </Badge>
                  </div>
                  <p className="wrap-anywhere text-xs text-muted-foreground tabular-nums">
                    {dict.shared?.yourShare}: {numberFormat.format(row.amount)}
                    {showHouseholdName ? ` · ${row.householdName}` : ""}
                  </p>
                </div>
                {/* The link names the household, so it wraps like the bill's
                    name rather than running out of the card. */}
                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
                  {logSharedDialogDict &&
                    row.logPrefill &&
                    sharedExpenseHouseholds.some((h) => h.id === row.logPrefill!.householdId) && (
                      <LazyLogSharedExpenseDialog
                        numberFormat={numberFormat}
                        dict={logSharedDialogDict}
                        households={sharedExpenseHouseholds}
                        monthKey={monthKey}
                        prefill={row.logPrefill}
                        trigger={
                          <Button
                            size="xs"
                            variant="secondary"
                            aria-label={format(logSharedDialogDict.logShared.logPaymentAriaLabel, { name: row.name })}
                          >
                            {dict.logShared?.logPayment}
                          </Button>
                        }
                      />
                    )}
                  <Link
                    href={`/dashboard/budget?month=${monthKey}&household=${row.householdId}`}
                    className="touch-target min-w-0 max-w-full wrap-anywhere text-sm font-medium text-primary hover:underline"
                  >
                    {format(dict.shared?.viewInHouseholdBudget ?? "", { household: row.householdName })}
                  </Link>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
