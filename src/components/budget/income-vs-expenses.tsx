"use client";

// GAP-98: "are we spending more than we earn, month after month?" Income
// beside expenses for the 6 months ending at the viewed one, on both budgets'
// Insights, counting everything logged. FixedBudgetSummary's chart, right
// under it, counts only what was logged against the recurring items, so the
// subtitle says which this is.
//
// Fed by the page (monthlyTotalsOf in src/lib/month-comparison.ts). A client
// component because what's beside the readout follows the month in it.
// Income is the neutral context grey, not green (unspent money) and not the
// emphasis purple (the item in focus elsewhere on this tab).

import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { BarChart } from "@/components/charts/bar-chart";
import { CONTEXT_FILL, FLOW_FILL } from "@/components/charts/chart-colors";
import { useBudgetMoneyFormat } from "@/components/budget/hide-amounts-context";
import { parseMonthKey } from "@/lib/budget-date-utils";
import { budgetHref } from "@/lib/budget-url";
import { format } from "@/lib/i18n/format";
import type { Dictionary, Locale } from "@/lib/i18n/get-dictionary";
import { hasMonthsToCompare, type MonthlyTotals } from "@/lib/month-comparison";

export function IncomeVsExpenses({
  points,
  monthKey,
  basePath,
  householdParam,
  dict,
  locale,
  currencyCode,
}: {
  /** Oldest first, ending at `monthKey`. */
  points: MonthlyTotals[];
  /** The month on screen, "YYYY-MM". */
  monthKey: string;
  basePath: string;
  /** The household page's `?household=` override, kept in the month's link. */
  householdParam?: string;
  dict: Dictionary["budget"]["incomeVsExpenses"];
  locale: Locale;
  currencyCode?: string | null;
}) {
  const numberFormat = useBudgetMoneyFormat(locale, currencyCode);
  // UX-114: one month alone has nothing to be compared with.
  if (!hasMonthsToCompare(points)) return null;

  const monthFormat = new Intl.DateTimeFormat(locale, { month: "short", year: "2-digit" });
  const labelOf = (month: string) => monthFormat.format(parseMonthKey(month));
  const leftOf = (month: string) => points.find((p) => p.month === month)?.left ?? 0;

  return (
    <Card>
      <CardHeader className="flex flex-col gap-1">
        <h2 className="font-heading text-base font-semibold">{dict.title}</h2>
        <p className="text-xs text-muted-foreground">{dict.subtitle}</p>
      </CardHeader>
      <CardContent>
        <BarChart
          // Another viewed month starts on itself, not on the bar picked before.
          key={monthKey}
          caption={dict.chartCaption}
          groupHeader={dict.chartMonth}
          series={[
            { key: "income", label: dict.income, fill: CONTEXT_FILL },
            { key: "expense", label: dict.expenses, fill: FLOW_FILL.spent },
          ]}
          groups={points.map((p) => ({ key: p.month, label: labelOf(p.month), values: [p.income, p.expense] }))}
          locale={locale}
          currencyCode={currencyCode}
          aside={({ shown, selected }) => (
            // Label over amount, and as tall as the link, so the bars don't
            // move under the finger when the link comes and goes.
            <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4">
              <p className="flex min-w-0 flex-col text-sm">
                <span className="text-muted-foreground">{dict.left}</span>
                <span className="font-semibold tabular-nums">{numberFormat.format(leftOf(shown))}</span>
              </p>
              {/* None for the month already on screen: it would do nothing. */}
              {selected !== monthKey && (
                <Link
                  href={budgetHref(basePath, { month: selected, household: householdParam, tab: "insights" })}
                  className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md text-sm font-medium text-primary hover:underline active:underline"
                >
                  {format(dict.seeMonth, { month: labelOf(selected) })}
                  <ChevronRight className="size-4" aria-hidden />
                </Link>
              )}
            </div>
          )}
        />
      </CardContent>
    </Card>
  );
}
