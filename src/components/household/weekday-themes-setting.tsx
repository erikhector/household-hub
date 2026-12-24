"use client";

import { useOptimistic, useTransition } from "react";
import { ChevronDown } from "lucide-react";
import { toast } from "sonner";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";
import { setWeekdayTagAction } from "@/lib/actions/household";
import { RECIPE_TAGS, type RecipeTag } from "@/lib/recipe-tags";
import { format } from "@/lib/i18n/format";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { cn } from "@/lib/utils";

type WeekdayThemesDict = Dictionary["household"]["weekdayThemes"];

const WEEKDAY_KEYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;

// GAP-95: one optional recipe tag per weekday ("Meatless Monday", quick
// Fridays) that Fill empty days draws from first. The Household diet card's
// toggle chips (RECIPE_TAGS order, aria-pressed), but a single choice per
// day: tapping another chip moves the theme, tapping the chosen one clears
// it. A click action like RequiredDietSetting: a tap saves that one day
// (setWeekdayTagAction leaves the other days as stored, so two members
// editing different days don't undo each other), flips at once via
// useOptimistic and snaps back if the save fails.
// Any member may edit it. Seven rows of seven chips would bury the rest of
// Settings on a phone (M6), so each day is a native <details> row showing
// its current theme, with the chips one tap away; the summary is a full-width
// 44 px row (M3) like ProfileDisclosure's.
export function WeekdayThemesSetting({
  tags,
  dict,
  requestFailed,
  tagLabels,
}: {
  // parseWeekdayTags' output: seven entries, Monday first.
  tags: (RecipeTag | null)[];
  dict: WeekdayThemesDict;
  /** `errors.requestFailed`, for a save that never arrives (UX-220). */
  requestFailed: string;
  tagLabels: Dictionary["mealPlanning"]["recipeTags"];
}) {
  const [isPending, startTransition] = useTransition();
  const [optimisticTags, setOptimisticTags] = useOptimistic(tags);

  function choose(dayIndex: number, tag: RecipeTag) {
    const dayTag = optimisticTags[dayIndex] === tag ? null : tag;
    const next = optimisticTags.map((current, i) => (i === dayIndex ? dayTag : current));
    startTransition(async () => {
      setOptimisticTags(next);
      const result = await settleOptimisticAction(() => setWeekdayTagAction(dayIndex, dayTag), requestFailed);
      if (result) toast.success(dict.savedToast);
    });
  }

  return (
    <div className="list-bleed flex flex-col gap-3 rounded-md border p-4">
      <h2 className="font-heading text-base font-semibold">{dict.title}</h2>
      <p className="text-sm text-muted-foreground">{dict.description}</p>
      <ul className="flex flex-col divide-y rounded-md border">
        {WEEKDAY_KEYS.map((key, dayIndex) => {
          const day = dict[key];
          const current = optimisticTags[dayIndex] ?? null;
          return (
            <li key={key}>
              <details className="group">
                <summary className="touch-target flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm [&::-webkit-details-marker]:hidden">
                  <span className="min-w-0 flex-1 font-medium">{day}</span>
                  <span className={cn("text-right", current ? "text-foreground" : "text-muted-foreground")}>
                    {current ? tagLabels[current] : dict.noTheme}
                  </span>
                  <ChevronDown
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                  />
                </summary>
                <div
                  role="group"
                  aria-label={format(dict.groupLabel, { day })}
                  className="flex flex-wrap gap-2 px-3 pb-3"
                >
                  {RECIPE_TAGS.map((tag) => {
                    const isSelected = current === tag;
                    return (
                      <button
                        key={tag}
                        type="button"
                        aria-pressed={isSelected}
                        disabled={isPending}
                        onClick={() => choose(dayIndex, tag)}
                        className={cn(
                          "rounded-full border px-4 py-1 text-sm transition-colors max-sm:min-h-11 pointer-coarse:min-h-11",
                          isSelected
                            ? "border-primary bg-primary/15 text-foreground"
                            : "border-input text-muted-foreground hover:border-primary/50",
                        )}
                      >
                        {tagLabels[tag]}
                      </button>
                    );
                  })}
                </div>
              </details>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
