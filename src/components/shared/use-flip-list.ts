"use client";

// UX-33: list rows that move the moment they're tapped, and glide there.
//
// A tick, an untick or a delete changes the list at tap time (an urgent
// update, so it lands inside the 500 ms the browser's layout-shift metric
// leaves for a response to input). React only animates updates that run in
// a Transition with <ViewTransition>, never urgent ones, so list rows use
// the FLIP technique instead: after each commit this measures every row,
// compares it with where it was after the previous commit, and plays the
// difference back on the real element with the Web Animations API (First,
// Last, Invert, Play). Rows that arrive later from the server (an add, a
// change another member made) glide the same way.
//
// Because the animation runs on the real element, not on a snapshot the
// way a view transition does, a row stays tappable while it moves, at the
// place it's drawn.
//
// UX-218: a real press takes time (80 ms or so), and a row that kept gliding
// under it was released somewhere else: the browser then sent the click to
// no row (a mouse) or to the one that had slid in (touch). So the list's
// glides hold still from `pointerdown` until the press ends, and then play
// on. A list that changes during the press keeps every row where it's drawn
// and glides it from there afterwards. A scroll ends the press
// (`pointercancel`), so it holds nothing up. A new element is laid out at
// its final place at once, which can be where a row is still drawn ("In the
// cart" on a trip's first tick), so it takes no presses until it has risen
// in, and a press holds that up too. What this can't hold is a move
// that isn't a glide: with reduced motion rows jump to their new place.
//
// Rows opt in with `data-flip-key` (unique within the list, stable for the
// row: its id, or "label:..." for a section label). Keys pair across
// sections, so a ticked row that leaves "To buy" and appears under
// "Purchased" glides from one to the other.

import { useEffect, useLayoutEffect, useRef } from "react";

// Where a row was: against its parent (what a move inside one list is
// measured in, unaffected by the page or a table scrolling) and against
// the list (for the rare move to another parent). All in layout pixels,
// the unit `translate` and an absolutely placed copy are in: see
// renderedScale.
type Box = {
  el: HTMLElement;
  parent: HTMLElement | null;
  left: number;
  top: number;
  listLeft: number;
  listTop: number;
  width: number;
};

// A change this big (a search narrowing the inventory, a whole list
// completed) is a different list, not a few rows moving: no animation.
const BULK_CHANGE = 20;

// How long after a finger or button lifts the rows stay held for the click
// that belongs to it. For touch that click is a later event, aimed at what is
// drawn under the finger by then. A press that turns out not to be a click
// (a swipe, a drag off the row) never sends one, hence a limit.
const CLICK_WAIT_MS = 150;

function cssToken(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function tokenMs(name: string, fallback: number): number {
  const value = cssToken(name);
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n)) return fallback;
  return value.endsWith("ms") ? n : n * 1000;
}

/**
 * How much smaller or larger than laid out the list is drawn: 1 unless an
 * ancestor is transformed. On a phone the page behind an open sheet is
 * scaled to 0.94 and eases back over 400 ms once the sheet closes
 * (sheet-indent.tsx), and getBoundingClientRect measures what is drawn.
 * A list that got its new row from a sheet's Add was measured small, so
 * at its next commit every row had "moved" by 6% of its offset and glided
 * back from there: 37 px for the fourteenth task, under the thumb (M5),
 * and far enough for a tap to be released off its checkbox (MAINT-100). Dividing
 * what is measured by this gives layout pixels, which a scale doesn't
 * change. A ratio within 1e-4 of 1 is the two widths' rounding, not a
 * scale: the box is exact to 1/64 px, the computed width to 1/1000, so on
 * a phone-wide list they differ by under 5e-5.
 *
 * MAINT-116: the cut-off was 1e-3, and the tail of the ease back fell
 * under it. A row added at scale 0.99934 was measured as drawn, and every
 * row was 0.066% of its offset off: over half a pixel from the seventh
 * row of a long list down, so at the next tick they all glided that far.
 * At 1e-4 the leftover is under 0.2 px even 1,500 px down the list, below
 * the half pixel a row must move by to glide.
 */
export function renderedScale(renderedWidth: number, layoutWidth: number): number {
  if (!(renderedWidth > 0) || !(layoutWidth > 0)) return 1;
  const scale = renderedWidth / layoutWidth;
  return Math.abs(scale - 1) < 1e-4 ? 1 : scale;
}

/** The pixels a computed `translate` ("none", "4px" or "4px -52px") moves an
 * element by. The glides only ever use px. */
export function translateOffset(translate: string): { x: number; y: number } {
  const [x, y] = translate.split(" ").map((part) => Number.parseFloat(part));
  return { x: x || 0, y: y || 0 };
}

function flipAnimations(container: HTMLElement): Animation[] {
  return container.getAnimations({ subtree: true }).filter((animation) => animation.id.startsWith("flip-"));
}

function hold(animation: Animation) {
  animation.pause();
  // pause() alone takes effect a frame later, by which time the row has moved
  // on from where the press found it. Setting the time makes it stop here.
  const now = animation.currentTime;
  animation.currentTime = now;
}

function play(el: HTMLElement, keyframes: Keyframe[], options: KeyframeAnimationOptions): Animation {
  try {
    return el.animate(keyframes, options);
  } catch {
    // An engine without CSS `linear()` easing (the spring) rejects it.
    return el.animate(keyframes, { ...options, easing: "ease-out" });
  }
}

/**
 * Returns a ref for the element holding the list (rows anywhere inside it
 * with `data-flip-key` take part). Give each list of rows `relative`, so a
 * removed row's fading copy can be placed in it.
 *
 * `view` names what the list is showing (a search, filters, a grouping).
 * When it changes the list is re-measured without animating: rows a search
 * hides haven't gone anywhere, and fading them out would only be noise.
 */
export function useFlipList<T extends HTMLElement>(view?: string) {
  const containerRef = useRef<T>(null);
  const previous = useRef<Map<string, Box> | null>(null);
  const previousView = useRef(view);
  // True from a press on the list until its click has been sent (UX-218).
  const holding = useRef(false);

  // On the document, in the capture phase: a press can end outside the list,
  // and the list's own element can come and go with what the page shows.
  useEffect(() => {
    // Every finger that is down on the list, so lifting one of two thumbs
    // doesn't set the rows moving under the other.
    const pressed = new Set<number>();
    let clickWait: ReturnType<typeof setTimeout> | undefined;

    const letGo = () => {
      if (pressed.size > 0 || !holding.current) return;
      clearTimeout(clickWait);
      holding.current = false;
      if (!containerRef.current) return;
      for (const animation of flipAnimations(containerRef.current)) {
        if (animation.playState === "paused") animation.play();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const container = containerRef.current;
      if (event.button !== 0 || !container?.contains(event.target as Node)) return;
      clearTimeout(clickWait);
      pressed.add(event.pointerId);
      holding.current = true;
      for (const animation of flipAnimations(container)) {
        // A removed row's fading copy doesn't move and can't be pressed.
        if (animation.id !== "flip-exit" && animation.playState === "running") hold(animation);
      }
    };
    const onPointerUp = (event: PointerEvent) => {
      if (!pressed.delete(event.pointerId) || pressed.size > 0) return;
      clickWait = setTimeout(letGo, CLICK_WAIT_MS);
    };
    // The browser took the press over (a scroll, a native drag): no click.
    const onPointerCancel = (event: PointerEvent) => {
      if (pressed.delete(event.pointerId)) letGo();
    };
    // A long press's menu or another window can swallow the pointerup.
    const onInterrupted = () => {
      pressed.clear();
      letGo();
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", onPointerCancel, true);
    document.addEventListener("click", letGo, true);
    document.addEventListener("contextmenu", onInterrupted, true);
    window.addEventListener("blur", onInterrupted);
    return () => {
      clearTimeout(clickWait);
      holding.current = false;
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("pointercancel", onPointerCancel, true);
      document.removeEventListener("click", letGo, true);
      document.removeEventListener("contextmenu", onInterrupted, true);
      window.removeEventListener("blur", onInterrupted);
    };
  }, []);

  // No dependency list on purpose: every commit of the list can move rows.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // A row still gliding from the last change starts over from its new
    // place rather than being measured mid-flight. During a press that would
    // jump it out from under the finger, so how far off it's drawn is kept.
    // An element still rising in goes on from the same point, since cutting
    // that short would let it take the press.
    const drawnOff = new Map<Element, { x: number; y: number }>();
    const rising = new Map<Element, Animation["currentTime"]>();
    for (const animation of flipAnimations(container)) {
      const el = holding.current && (animation.effect as KeyframeEffect).target;
      if (el && animation.id === "flip-enter") rising.set(el, animation.currentTime);
      else if (el) drawnOff.set(el, translateOffset(getComputedStyle(el).translate));
      animation.cancel();
    }

    // The computed width is the laid-out one whatever is transformed above
    // (the border box, as every element here is `box-sizing: border-box`).
    const listRect = container.getBoundingClientRect();
    const scale = renderedScale(listRect.width, Number.parseFloat(getComputedStyle(container).width));

    const current = new Map<string, Box>();
    for (const el of container.querySelectorAll<HTMLElement>("[data-flip-key]")) {
      const rect = el.getBoundingClientRect();
      // The other layout's copy of a row (phone cards on desktop) is hidden.
      if (rect.width === 0 && rect.height === 0) continue;
      const parent = el.parentElement;
      const origin = parent?.getBoundingClientRect();
      current.set(el.dataset.flipKey!, {
        el,
        parent,
        // Relative to the parent's padding box, which is also where an
        // absolutely positioned copy of the row would go.
        left: (rect.left - (origin?.left ?? 0)) / scale - (parent?.clientLeft ?? 0),
        top: (rect.top - (origin?.top ?? 0)) / scale - (parent?.clientTop ?? 0),
        listLeft: (rect.left - listRect.left) / scale,
        listTop: (rect.top - listRect.top) / scale,
        width: rect.width / scale,
      });
    }

    const before = previous.current;
    previous.current = current;
    const sameView = previousView.current === view;
    previousView.current = view;
    // The first render isn't a change, nor is a new view of the list, and
    // reduced motion means none at all.
    if (!before || !sameView || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const entered = [...current.keys()].filter((key) => !before.has(key));
    const left = [...before.keys()].filter((key) => !current.has(key));
    if (entered.length + left.length > BULK_CHANGE) return;

    const fast = tokenMs("--motion-duration-fast", 120);
    const baseMs = tokenMs("--motion-duration-base", 200);
    const spring = tokenMs("--motion-duration-spring", 400);
    const springEase = cssToken("--motion-ease-spring") || "ease-out";
    const easeOut = cssToken("--motion-ease-out") || "ease-out";
    const easeIn = cssToken("--motion-ease-in") || "ease-in";

    for (const [key, now] of current) {
      const was = before.get(key);
      if (!was || rising.has(now.el)) {
        // `pointerEvents` is part of the animation, not set on the element, so
        // it's back however the animation ends, with nothing to clean up.
        const enter = play(
          now.el,
          [
            { opacity: 0, translate: "0 8px", pointerEvents: "none" },
            { opacity: 1, translate: "0 0", pointerEvents: "none" },
          ],
          { id: "flip-enter", duration: baseMs, easing: easeOut, fill: "backwards" },
        );
        if (rising.has(now.el)) enter.currentTime = rising.get(now.el)!;
        if (holding.current) hold(enter);
        continue;
      }
      const sameParent = was.parent === now.parent;
      const off = drawnOff.get(was.el) ?? { x: 0, y: 0 };
      const dx = off.x + (sameParent ? was.left - now.left : was.listLeft - now.listLeft);
      const dy = off.y + (sameParent ? was.top - now.top : was.listTop - now.listTop);
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      const move = play(now.el, [{ translate: `${dx}px ${dy}px` }, { translate: "0 0" }], {
        id: "flip-move",
        duration: spring,
        easing: springEase,
      });
      if (holding.current) hold(move);
    }

    // A removed row is already out of the DOM. Its node is put back in its
    // list, out of the flow and inert, just long enough to fade where it
    // was. Only into a list that's positioned (so the copy lands where the
    // row was) and still on the page; and not a table row, which on its own
    // doesn't lay out as one.
    for (const key of left) {
      const { el, parent, left: x, top: y, width } = before.get(key)!;
      if (el.tagName === "TR" || el.isConnected || !parent?.isConnected) continue;
      if (getComputedStyle(parent).position === "static") continue;
      Object.assign(el.style, {
        position: "absolute",
        left: `${x}px`,
        top: `${y}px`,
        width: `${width}px`,
        margin: "0",
        pointerEvents: "none",
      });
      el.setAttribute("aria-hidden", "true");
      el.inert = true;
      parent.append(el);
      const exit = play(el, [{ opacity: 1, scale: "1" }, { opacity: 0, scale: "0.96" }], {
        id: "flip-exit",
        duration: fast,
        easing: easeIn,
        fill: "forwards",
      });
      const remove = () => el.remove();
      exit.addEventListener("finish", remove);
      exit.addEventListener("cancel", remove);
    }
  });

  return containerRef;
}
