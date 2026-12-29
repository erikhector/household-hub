"use client";

// UX-235 — the shopping page and the on-screen keyboard (DESIGN.md M4: the
// field being typed in is never hidden). On Android the keyboard shrinks the
// layout viewport (`interactiveWidget: "resizes-content"`, src/app/layout.tsx),
// so everything `fixed` to the bottom rides up over the list: the Next up
// dock landed on the price field and the add line. useStepAside takes the
// dock out of the way while a field on the page is typed in, and
// useRevealAboveKeyboard scrolls that field into what's left of the screen.
//
// iOS leaves the layout viewport alone and pans to the field by itself, so
// there only the dock's half does anything. Sheets have their own hook
// (src/components/ui/keyboard-inset.ts).

import { useEffect, useState, type RefObject } from "react";
import { KEYBOARD_INSET_MIN_PX } from "@/components/ui/keyboard-inset";

type Size = { width: number; height: number };
type KeyboardChange = "open" | "grew" | "closed";

/**
 * Tells a keyboard opening or closing from the window's resizes: a height
 * change of at least a keyboard's (KEYBOARD_INSET_MIN_PX, so the browser's
 * toolbar doesn't count) at the same width (a rotation doesn't either),
 * added up over the steps some keyboards slide in by. Those steps go on
 * after "open", and a suggestion strip can come later still, so every
 * further drop while it's open is "grew": the field has to clear all of it.
 */
export function createKeyboardTracker(start: Size): (size: Size) => KeyboardChange | null {
  let { width, height } = start;
  let isOpen = false;
  let low = start.height;
  let high = start.height;
  return (size) => {
    const change: KeyboardChange | null =
      size.width !== width
        ? null
        : isOpen && size.height < height
          ? "grew"
          : size.height <= high - KEYBOARD_INSET_MIN_PX
            ? "open"
            : size.height >= low + KEYBOARD_INSET_MIN_PX
              ? "closed"
              : null;
    height = size.height;
    if (change || size.width !== width) {
      isOpen = change === "open" || change === "grew";
      width = size.width;
      low = high = size.height;
    } else {
      low = Math.min(low, size.height);
      high = Math.max(high, size.height);
    }
    return change;
  };
}

function watchKeyboard(onChange: (change: KeyboardChange) => void): () => void {
  const size = () => ({ width: window.innerWidth, height: window.innerHeight });
  const track = createKeyboardTracker(size());
  const onResize = () => {
    const change = track(size());
    if (change) onChange(change);
  };
  window.addEventListener("resize", onResize);
  return () => window.removeEventListener("resize", onResize);
}

const NOT_TYPED_IN = ["checkbox", "radio", "button", "submit", "reset", "file", "range", "color", "image"];

/**
 * True for a field that brings up the keyboard. Narrower than the keyboard
 * shortcuts' isTypingTarget: a select or a combobox *button* keeps focus
 * after a pick with no keyboard up, and mustn't hold the dock away.
 */
export function isTextField(el: Element | null): boolean {
  if (!el) return false;
  if (el.tagName === "INPUT") return !NOT_TYPED_IN.includes((el as HTMLInputElement).type);
  return el.tagName === "TEXTAREA" || (el as HTMLElement).isContentEditable === true;
}

/**
 * Scrolls `el` up just clear of the bottom bar, if it isn't already. Never
 * further than that: on a small phone the keyboard leaves about 110 px
 * between the sticky add line and the bottom bar, and centring a field on
 * the screen put half of it behind the add line.
 */
export function revealAboveBottomBar(el: HTMLElement): void {
  const main = el.closest("main");
  const before = main?.scrollTop ?? 0;
  el.scrollIntoView({ block: "nearest" });
  // "nearest" stops flush with the bar, which cuts off the focus ring. A
  // scroll-margin can't add the gap: SwipeRow's overflow clips it.
  if (main && main.scrollTop > before) main.scrollTop += 8;
}

/** Scrolls to the top of the page's scroller, for what opens downwards. */
export function revealAtTop(el: HTMLElement): void {
  el.scrollIntoView({ block: "start" });
}

/** Runs `reveal` on `ref` when the keyboard opens, or grows, for a field inside it. */
export function useRevealAboveKeyboard(ref: RefObject<HTMLElement | null>, reveal: (el: HTMLElement) => void): void {
  useEffect(
    () =>
      watchKeyboard((change) => {
        const el = ref.current;
        if (change !== "closed" && el?.contains(document.activeElement)) reveal(el);
      }),
    [ref, reveal],
  );
}

// How often to look whether typing is over. Two quiet looks in a row bring
// the bar back, so 150-300 ms after the field lost focus.
const CHECK_MS = 150;

/**
 * True while a text field in the page's <main> is being typed in, for a bar
 * fixed over the page's bottom edge to step aside.
 *
 * Coming back is deliberately late. Tapping the price's ✓ blurs the field
 * *before* the click lands, so a bar that returned on blur would slide in
 * under the finger and take the tap. It waits until no pointer is down and
 * the field has been left for a moment.
 *
 * Leaving the field is looked up on a timer, only while typing, rather than
 * from `focusout`: a field that is disabled while its save runs, or removed
 * once it's saved (the price editor does both), loses focus without
 * browsers agreeing on firing one.
 */
export function useStepAside(barRef: RefObject<HTMLElement | null>): boolean {
  const [aside, setAside] = useState(false);
  useEffect(() => {
    const bar = barRef.current;
    const main = bar?.closest("main");
    if (!bar || !main) return;
    const typedIn = () => {
      const el = document.activeElement;
      return el && main.contains(el) && isTextField(el) ? el : null;
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    let quiet = 0;
    let pointerDown = false;
    const comeBack = () => {
      clearInterval(timer);
      timer = undefined;
      setAside(false);
    };
    const stepAside = () => {
      if (!typedIn()) return;
      quiet = 0;
      setAside(true);
      timer ??= setInterval(() => {
        quiet = pointerDown || typedIn() ? 0 : quiet + 1;
        if (quiet === 2) comeBack();
      }, CHECK_MS);
    };
    const onPointer = (e: PointerEvent) => {
      pointerDown = e.type === "pointerdown";
    };
    // Already typing when the bar appears: the first item added to an empty
    // list mounts the dock with the add line still focused.
    stepAside();
    main.addEventListener("focusin", stepAside);
    const pointerEvents = ["pointerdown", "pointerup", "pointercancel"] as const;
    for (const type of pointerEvents) window.addEventListener(type, onPointer, true);
    // Android's Back closes the keyboard but leaves the field focused, and
    // the add line keeps focus after every add, so waiting for a blur would
    // cost the shopper the dock. It returns then too, unless it would land
    // on the field (or the ✓ beside it) that's still being edited.
    const stopWatching = watchKeyboard((change) => {
      if (change !== "closed") return stepAside();
      const el = typedIn();
      if (!el) return;
      const field = (el.closest("form") ?? el).getBoundingClientRect();
      const box = bar.getBoundingClientRect();
      if (field.bottom <= box.top || field.top >= box.bottom) comeBack();
    });
    return () => {
      clearInterval(timer);
      main.removeEventListener("focusin", stepAside);
      for (const type of pointerEvents) window.removeEventListener(type, onPointer, true);
      stopWatching();
    };
  }, [barRef]);
  return aside;
}
