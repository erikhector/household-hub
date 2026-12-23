"use client";

import type { ReactNode } from "react";
import { Eye, EyeOff, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useHideAmounts } from "@/components/budget/hide-amounts-context";
import type { Dictionary } from "@/lib/i18n/get-dictionary";

// The header both budget pages share: the title and purpose line the page
// passes in, and GAP-97's eye button beside them. The button names what a tap
// does; the state itself is the "Amounts hidden" line, so a page full of dots
// explains itself.
export function BudgetPageHeader({ dict, children }: { dict: Dictionary["hideAmounts"]; children: ReactNode }) {
  const { hidden, pending, setHidden } = useHideAmounts();
  const Icon = pending ? Loader2 : hidden ? Eye : EyeOff;

  return (
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0 flex-1">
        {children}
        {/* Always mounted, so a screen reader hears the change. */}
        <p role="status" className="text-sm font-medium text-foreground">
          {hidden && (
            <span className="flex items-center gap-1.5 pt-1">
              <EyeOff className="size-4 shrink-0" aria-hidden />
              {dict.hidden}
            </span>
          )}
        </p>
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="shrink-0"
        aria-label={hidden ? dict.show : dict.hide}
        aria-busy={pending}
        // Not `disabled` while saving: that would drop keyboard focus.
        onClick={() => {
          if (!pending) setHidden(!hidden);
        }}
      >
        <Icon className={pending ? "size-4 animate-spin" : "size-4"} aria-hidden />
      </Button>
    </div>
  );
}
