"use client";

// UX-37 — shopping mode as a tool: the progress ring and the thumb-zone
// "Next up" dock. ShoppingListClient owns the state (which rows are ticked,
// optimistically) and hands these the numbers; the pure parts are in
// src/lib/shopping/shopping-progress.ts.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Circle, CircleCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { format, plural } from "@/lib/i18n/format";
import type { Dictionary, Locale } from "@/lib/i18n/get-dictionary";
import type { NextUp, ShoppingProgress } from "@/lib/shopping/shopping-progress";
import { useUnitLabel } from "@/components/units-provider";
import { formatShoppingItemLabel } from "@/lib/shopping-list-text";
import { cn } from "@/lib/utils";
import { NEXT_UP_DOCK_STORAGE_KEY } from "@/lib/cookie-inventory";
import { useStepAside } from "@/components/shopping/soft-keyboard";
import { useLocalPreference } from "@/components/shared/use-local-preference";
import { startTickFeedback, TICK_MS } from "@/lib/tick-feedback";

type ShoppingModeDict = Dictionary["shoppingList"]["shoppingMode"];

// The acorn's geometry in its own 48-unit viewBox; the rendered size comes
// from the className, so the same acorn works in the dock and, larger, in
// the all-done moment. Two closed shapes (the cap, then the nut under it)
// plus a stem; the fill is clipped to the first two so it rises inside the
// outline and never spills past it.
const ACORN_CAP = "M9 21 C9 12 15 7 24 7 C33 7 39 12 39 21 Z";
const ACORN_NUT = "M12 23 C12 34 18 42 24 46 C30 42 36 34 36 23 Z";
const ACORN_STEM = "M24 7 V2";
// The acorn spans y 2..46; the fill rect is that tall and slides down by
// this much (in viewBox units) to sit empty below the nut.
const ACORN_TOP = 2;
const ACORN_HEIGHT = 44;

/**
 * "12 of 18" as an acorn outline that fills from the bottom as items are
 * ticked (UX-177). A real progressbar for screen readers (valuetext is the
 * same "12 of 18" the sighted user reads beside it), so it never relies on
 * the fill alone. The fill's rise is a transition, which globals.css
 * flattens to instant under prefers-reduced-motion.
 */
export function ProgressRing({
  progress,
  dict,
  className,
  children,
}: {
  progress: ShoppingProgress;
  dict: ShoppingModeDict;
  className?: string;
  /** Drawn in the ring's centre, e.g. the all-done tick. */
  children?: ReactNode;
}) {
  // useId can contain ":" or "«»"; keep only characters safe inside url(#…).
  const clipId = `acorn-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <div
      role="progressbar"
      aria-label={dict.progressAriaLabel}
      aria-valuemin={0}
      aria-valuemax={progress.total}
      aria-valuenow={progress.done}
      aria-valuetext={format(dict.progress, { done: progress.done, total: progress.total })}
      className={cn("relative grid size-12 shrink-0 place-items-center", className)}
    >
      <svg viewBox="0 0 48 48" aria-hidden className="absolute inset-0 size-full">
        <defs>
          <clipPath id={clipId}>
            <path d={ACORN_CAP} />
            <path d={ACORN_NUT} />
          </clipPath>
        </defs>
        <g clipPath={`url(#${clipId})`}>
          <rect x="0" y="0" width="48" height="48" className="fill-foreground/5" />
          <rect
            x="0"
            y={ACORN_TOP}
            width="48"
            height={ACORN_HEIGHT}
            className="fill-primary transition-transform duration-500"
            style={{ transform: `translateY(${ACORN_HEIGHT * (1 - progress.fraction)}px)` }}
          />
        </g>
        <g fill="none" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="stroke-primary">
          <path d={ACORN_CAP} />
          <path d={ACORN_NUT} />
          <path d={ACORN_STEM} />
        </g>
      </svg>
      {children}
    </div>
  );
}

// How long a ticked dock row stays as a filled check before the next item
// moves up (UX-78); longer than a double tap's gap (400 ms).
const SETTLE_MS = TICK_MS + 450;

type DockItem = { id: string; name: string; quantity: number; unit: string; urgent?: boolean };

/**
 * The thumb-zone dock: pinned to the bottom of a phone's screen (above the
 * BottomNav; sticky at the bottom of the column from sm), it shows the progress ring and the aisle the shopper
 * is in now, with that aisle's next few items as big full-width tap rows.
 * Ticking one here is the same optimistic tick as the row's own checkbox
 * (DESIGN.md M5: the row leaves at once, the ring moves), and finishing an
 * aisle brings the next aisle's items into the dock, so a whole trip can
 * be ticked off with the thumb without scrolling back up. Every row it
 * offers is also in the list above with its own checkbox (M7: nothing is
 * dock-only).
 *
 * UX-159: once every row is ticked, `next` is null and `finish` turns the
 * same dock into the trip's last step, a "Finish trip" primary in the thumb
 * zone. The dock stays mounted across that last tick, so the ticked row's
 * settle (above) plays out before the button becomes tappable.
 */
export function NextUpDock<T extends DockItem>({
  next,
  progress,
  dict,
  locale,
  urgentLabel,
  onTick,
  finish,
}: {
  next: NextUp<T> | null;
  progress: ShoppingProgress;
  dict: ShoppingModeDict;
  locale: Locale;
  /** GAP-86: the list row's "Urgent" badge text, repeated on the dock row. */
  urgentLabel: string;
  onTick: (item: T) => void;
  /** What the button runs. `quiet` steps it down to outline so the view keeps one primary (DESIGN.md hierarchy). */
  finish?: { onFinish: () => void; disabled: boolean; quiet?: boolean };
}) {
  const unitLabel = useUnitLabel();

  // UX-78: a ticked row leaves the dock within about 60 ms and the next item
  // slides under the same finger, so a double tap ticked two things. The
  // ticked row now stays for SETTLE_MS as a filled check, in its own slot,
  // and every dock row is disabled meanwhile, so the second tap of a double
  // tap lands on nothing. The tick itself is still instant (the ring moves,
  // the list row is ticked); only the dock's copy lingers. The slot count is
  // held, so the item that moves up waits at the end instead of shifting the
  // dock's height.
  const [settling, setSettling] = useState<{ item: T; index: number; count: number } | null>(null);
  useEffect(() => {
    if (!settling) return;
    const timer = setTimeout(() => setSettling(null), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settling]);
  const tick = (item: T, index: number) => {
    if (settling) return;
    // UX-54: the row shows its filled check (springing) and buzzes first;
    // the real tick, and so the ring and the list, follows TICK_MS later
    // (at once under reduced motion). Rows are disabled from the tap, so
    // nothing else can be ticked in between.
    setSettling({ item, index, count: next?.items.length ?? 1 });
    startTickFeedback(() => onTick(item));
  };
  // Minus the ticked row itself: a failed save rolls it back into next.items
  // while it still lingers, and a row must not appear twice.
  const rows: { item: T; ticked: boolean }[] = (next?.items ?? [])
    .filter((item) => item.id !== settling?.item.id)
    .map((item) => ({ item, ticked: false }));
  if (settling) {
    rows.splice(settling.index, 0, { item: settling.item, ticked: true });
    rows.length = Math.min(rows.length, settling.count);
  }

  // Phones pin the dock to the bottom of the screen (below), out of the
  // page flow, so a spacer the dock's own height holds its room at the end
  // of the list: the last rows can still scroll up clear of it.
  const dockRef = useRef<HTMLElement>(null);
  const [dockHeight, setDockHeight] = useState(0);
  // UX-235: out of the way while a field on the page is typed in, or the
  // keyboard lifts the dock right over it. Only hidden (below), never
  // unmounted or resized: the spacer keeps its height, so the list doesn't
  // move under a tap, and the shopper's shown/hidden choice isn't touched.
  const steppedAside = useStepAside(dockRef);
  // UX-160: at large text (above 150 %) the dock can take most of a phone's
  // screen, and being fixed it then covers the list it is meant to help with.
  // When `main` (the scroller) is shorter than three times the dock, the dock
  // collapses to its ring and count; the rows it hides are all in the list (M7). The check is
  // against the dock's *expanded* height, remembered from the last time it
  // was expanded, so collapsing doesn't shrink the dock below the threshold
  // and flip it straight back (a flicker loop).
  const [autoCollapsed, setCollapsed] = useState(false);
  const expandedHeight = useRef(0);
  // The shopper can also hide the rows themselves (at any text size and
  // width): expanded, the dock is about a third of a phone screen, which is
  // a lot when you'd rather read the list. Hidden, it keeps the one line
  // with the ring, the aisle and the count, and the choice is remembered
  // for the next trip. Every row it hides is in the list above (M7).
  const [dockPreference, setDockPreference] = useLocalPreference(NEXT_UP_DOCK_STORAGE_KEY);
  // Shown on purpose also overrides the large-text auto-collapse above.
  const autoHidden = autoCollapsed && dockPreference !== "shown";
  const collapsed = autoHidden || dockPreference === "hidden";
  const rowsId = useId();
  useEffect(() => {
    const dock = dockRef.current;
    if (!dock) return;
    // --shopping-dock on main: the room a just-added row's scrollIntoView
    // has to leave below it (the rows' scroll-margin in
    // shopping-list-client.tsx), since main's scroll-padding only clears the
    // BottomNav and the fixed dock sits above that. 0.5rem is the dock's
    // gap above the bar.
    const main = dock.closest("main");
    const observer = new ResizeObserver(() => {
      setDockHeight(dock.offsetHeight);
      main?.style.setProperty("--shopping-dock", `calc(${dock.offsetHeight}px + 0.5rem)`);
      // Only the fixed (phone) dock covers anything; from sm it is sticky
      // in the column and never collapses.
      // Large text only (TextScaleFlag's attribute): at normal sizes the
      // dock is designed to be the three-row thumb zone, even on a small
      // phone, and the e2e specs tick through it.
      if (!main || getComputedStyle(dock).position !== "fixed" || !document.documentElement.hasAttribute("data-large-text")) {
        setCollapsed(false);
        return;
      }
      if (dock.dataset.collapsed === undefined) expandedHeight.current = dock.offsetHeight;
      setCollapsed(expandedHeight.current > 0 && main.clientHeight < 3 * expandedHeight.current);
    });
    observer.observe(dock);
    if (main) observer.observe(main);
    return () => {
      observer.disconnect();
      main?.style.removeProperty("--shopping-dock");
    };
  }, []);

  return (
    <>
      <div aria-hidden className="sm:hidden print:hidden" style={{ height: dockHeight }} />
      <section
        ref={dockRef}
        aria-label={dict.nextUp}
        data-collapsed={collapsed && !finish ? "" : undefined}
        className={cn(
          "z-30 flex flex-col gap-2 rounded-xl bg-card p-3 shadow-popover ring-1 ring-foreground/10 print:hidden",
          // Phones: fixed just above the BottomNav (z-40; its 3.75rem + safe
          // area, the dashboard layout's matching pb-[…]), inside main's
          // side gutters — always in the thumb zone however short the list
          // has got. Sticky would ride up with a short list. From sm (a
          // sidebar layout, not one-handed) it's sticky at the bottom of the
          // column instead.
          "max-sm:fixed max-sm:right-[max(1rem,env(safe-area-inset-right))] max-sm:bottom-[calc(var(--bottom-nav-h)+0.5rem+var(--cookie-notice-h,0px))] max-sm:left-[max(1rem,env(safe-area-inset-left))]",
          "sm:sticky sm:bottom-4",
          // Touch screens too: a phone held sideways is wider than sm.
          steppedAside && "max-sm:invisible pointer-coarse:invisible",
        )}
      >
        {/* Finishing: the all-done card above already carries the full ring,
            "All done" and the trip summary, so the dock repeats none of them
            (a second progressbar would also be announced twice), just the
            button. */}
        {!finish && (
          <div className="flex items-center gap-3">
            <ProgressRing progress={progress} dict={dict} />
            <div className={cn("min-w-0 flex-1", autoHidden && "max-sm:hidden")}>
              {/* "+N more" rides on this line, not in a footer of its own:
                  the dock is pinned by its bottom edge, so a footer that
                  appears when the server confirms a just-added fourth row
                  (often past the 500 ms CLS grace) would push the dock's top
                  up by a line, a late layout shift (MAINT-18). */}
              <span className="block truncate text-xs text-muted-foreground large-text:max-sm:whitespace-normal">
                {dict.nextUp}
                {next && next.more > 0 && (
                  <span className="short:hidden">
                    {" · "}
                    {format(plural(next.more, dict.moreHere), { count: next.more })}
                  </span>
                )}
              </span>
              {/* A span, not a <p>: the list's own group header is the <p>
                  that names the aisle. */}
              <span className="block truncate font-heading text-base font-semibold large-text:max-sm:whitespace-normal large-text:max-sm:line-clamp-2">{next?.label}</span>
            </div>
            {/* The progressbar already says this to a screen reader. */}
            <span aria-hidden className="shrink-0 text-sm font-semibold tabular-nums">
              {format(dict.progress, { done: progress.done, total: progress.total })}
            </span>
            <Button
              variant="ghost"
              size="icon"
              className="-my-1 -mr-1 size-9 shrink-0 text-muted-foreground max-sm:size-11 pointer-coarse:size-11"
              aria-expanded={!collapsed}
              aria-controls={rowsId}
              aria-label={collapsed ? dict.showNextUp : dict.hideNextUp}
              onClick={() => setDockPreference(collapsed ? "shown" : "hidden")}
            >
              {collapsed ? <ChevronUp className="size-5" /> : <ChevronDown className="size-5" />}
            </Button>
          </div>
        )}
        {/* A short (landscape phone) screen gets the one next item, not three,
            so the dock never covers most of it. */}
        <ul
          id={rowsId}
          className={cn(
            "flex flex-col gap-2 short:[&>li:nth-child(n+2)]:hidden",
            collapsed && !finish && "hidden",
          )}
        >
          {rows.map(({ item, ticked }, index) => {
            const text = formatShoppingItemLabel(item, unitLabel, locale);
            // GAP-86: a dock row is only ever pending, so the flag is current.
            const urgent = !!item.urgent;
            return (
              // Keyed by row, so the item that slides up into a freed slot
              // eases in rather than the slot just changing its text.
              <li key={item.id} className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-2">
                <button
                  type="button"
                  onClick={() => tick(item, index)}
                  disabled={settling !== null}
                  aria-label={ticked ? text : format(urgent ? dict.tickUrgentAriaLabel : dict.tickAriaLabel, { item: text })}
                  className="flex min-h-12 w-full items-center gap-3 rounded-lg bg-muted px-3 py-2 text-left text-base font-medium transition-[transform,background-color] hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none active:scale-[0.98] disabled:opacity-100"
                >
                  {ticked ? (
                    <CircleCheck
                      aria-hidden
                      className="size-6 shrink-0 fill-primary text-primary-foreground motion-safe:animate-tick-pop"
                    />
                  ) : (
                    <Circle aria-hidden className="size-6 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 break-words">{text}</span>
                  {urgent && !ticked && (
                    <Badge variant="attention" className="shrink-0">
                      {urgentLabel}
                    </Badge>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
        {finish && (
          <Button variant={finish.quiet ? "outline" : "default"} size="lg" className="min-h-12 w-full" disabled={finish.disabled || settling !== null} onClick={finish.onFinish}>
            {dict.finishTrip}
          </Button>
        )}
      </section>
    </>
  );
}
