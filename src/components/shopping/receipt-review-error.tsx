"use client";

import { useEffect, useRef } from "react";

/** The review step's error line in both receipt dialogs. It sits after the
 * rows, and on a phone Apply is in a footer that stays put while they scroll,
 * so on a long receipt it scrolls itself into view: otherwise the tap on
 * Apply would look like it did nothing (M5). Give it a `key` that changes with
 * every failed Apply: the same reason twice is the same text, and only a new
 * element scrolls and is announced again. */
export function ReceiptReviewError({ message }: { message: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "center" });
  }, []);
  return (
    <p ref={ref} role="alert" className="text-sm text-destructive">
      {message}
    </p>
  );
}
