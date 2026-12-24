"use client";

import { useRef } from "react";
import { Ellipsis } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

// A swipeable row's Edit and Delete on a phone. SwipeRow's left swipe already
// shows both, so a phone row doesn't also carry their two icon buttons; but
// nothing may be gesture-only (DESIGN.md M7), so this one ⋯ button is their
// tap path. Below `sm` only: from there up the row shows the icons and
// this is hidden. UX-219: except an unticked shopping row, which on touch
// screens hides both icons up to `lg`, so there too this is their tap path
// and has to keep both Edit and Delete.
//
// Like SwipeRow, it clicks the row's own buttons rather than taking
// callbacks: the one marked `data-swipe-edit`, and the one marked
// `data-row-delete` (the trash button, which keeps its confirm dialog).
// Those stay in the DOM where they're hidden, by class only (`max-sm:hidden`,
// plus `pointer-coarse:max-lg:hidden` on that shopping row), so their
// dialogs and handlers are the same ones a desktop tap uses.
//
// GAP-82: a row can also offer an action that has no icon of its own ("Move
// to list…" on a shopping row). Then the ⋯ shows at every width, since on a
// desktop it is that action's only way in, and keeps Edit and Delete beside
// it so the menu reads the same everywhere. GAP-86's "Mark urgent" / "Not
// urgent" is another such action.
export function RowActionsMenu({
  label,
  editLabel,
  deleteLabel,
  priceLabel,
  moveLabel,
  onMove,
  urgentLabel,
  onToggleUrgent,
  disabled = false,
  className,
}: {
  /** Accessible name of the ⋯ button, with the row's name in it. */
  label: string;
  editLabel: string;
  deleteLabel: string;
  /** A shopping row (UX-79) that keeps "Add price" off its control line: an
   *  item that clicks the row's `data-price-edit` button. Omit for none. */
  priceLabel?: string;
  /** GAP-82: "Move to list…", shown with `onMove`. */
  moveLabel?: string;
  onMove?: () => void;
  /** GAP-86: "Mark urgent" or "Not urgent", shown with `onToggleUrgent`. */
  urgentLabel?: string;
  onToggleUrgent?: () => void;
  disabled?: boolean;
  className?: string;
}) {
  const canMove = moveLabel !== undefined && onMove !== undefined;
  const canToggleUrgent = urgentLabel !== undefined && onToggleUrgent !== undefined;
  const triggerRef = useRef<HTMLButtonElement>(null);
  function clickMarked(selector: string) {
    triggerRef.current?.closest("[data-swipe-row]")?.querySelector<HTMLElement>(selector)?.click();
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            ref={triggerRef}
            variant="ghost"
            size="icon"
            className={cn("shrink-0 text-muted-foreground", !canMove && !canToggleUrgent && "sm:hidden", className)}
            disabled={disabled}
            aria-label={label}
          >
            <Ellipsis className="size-4" />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => clickMarked("[data-swipe-edit]")}>{editLabel}</DropdownMenuItem>
        {priceLabel && (
          // Deferred a frame: the menu hands focus back to its ⋯ as it
          // closes, which would take it from the price input's autoFocus.
          <DropdownMenuItem onClick={() => requestAnimationFrame(() => clickMarked("[data-price-edit]"))}>
            {priceLabel}
          </DropdownMenuItem>
        )}
        {canToggleUrgent && <DropdownMenuItem onClick={onToggleUrgent}>{urgentLabel}</DropdownMenuItem>}
        {canMove && <DropdownMenuItem onClick={onMove}>{moveLabel}</DropdownMenuItem>}
        <DropdownMenuItem variant="destructive" onClick={() => clickMarked("[data-row-delete]")}>
          {deleteLabel}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
