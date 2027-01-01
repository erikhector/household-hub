"use client";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TEMPLATE_FREQUENCIES, type TemplateFrequency } from "@/lib/recurring-template-calc";
import type { BudgetDict } from "./budget-dict";

/** Each frequency's label, for the select below and the lists' row text. */
export const FREQUENCY_LABEL_KEY = {
  WEEKLY: "frequencyWeekly",
  MONTHLY: "frequencyMonthly",
  QUARTERLY: "frequencyQuarterly",
  YEARLY: "frequencyYearly",
} as const satisfies Record<TemplateFrequency, keyof BudgetDict>;

/** The "Frequency" field of a recurring item and of a transaction that
 * repeats, on both budgets. */
export function FrequencySelect({
  id,
  name,
  defaultValue,
  dict,
}: {
  id: string;
  name: string;
  defaultValue: TemplateFrequency;
  dict: BudgetDict;
}) {
  return (
    <Select name={name} defaultValue={defaultValue}>
      <SelectTrigger id={id} className="w-full">
        <SelectValue>{(v: TemplateFrequency) => dict[FREQUENCY_LABEL_KEY[v]]}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {TEMPLATE_FREQUENCIES.map((frequency) => (
          <SelectItem key={frequency} value={frequency}>
            {dict[FREQUENCY_LABEL_KEY[frequency]]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
