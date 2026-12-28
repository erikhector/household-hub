import type { ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DecimalInput } from "@/components/shared/decimal-input";

type EditableRow = { name: string; quantity: string; unit?: string };

/**
 * The rows of a bulk add's review step (pasted list, imported list, barcode
 * queue, shelf scan), where the whole job is checking that the names were
 * read right. No scroll box of its own: DialogContent is the one scroller.
 * Rows sit further apart than the two lines inside one, so it's clear which
 * row a ✕ belongs to.
 */
export function BulkReviewList({ children }: { children: ReactNode }) {
  return <ul className="flex flex-col gap-4 sm:gap-3">{children}</ul>;
}

/**
 * UX-232: on a phone the name gets a line to itself (at 320 px, sharing one
 * with the other fields left it 120 px, "crushed toma") and quantity, unit
 * and ✕ go under it; from `sm` it's all one line. The unit's minimum width
 * makes ✕ wrap at 200% text rather than squeeze the unit away.
 */
export function BulkReviewRow({
  row,
  labels,
  namePlaceholder,
  onChange,
  onRemove,
  children,
}: {
  row: EditableRow;
  /** Leave `unit` out for a flow with no unit to edit. */
  labels: { name: string; quantity: string; unit?: string; remove: string };
  namePlaceholder?: string;
  onChange: (patch: Partial<EditableRow>) => void;
  onRemove: () => void;
  /** Anything more about the row, shown under its fields. */
  children?: ReactNode;
}) {
  return (
    <li className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
        <Input
          autoComplete="off"
          value={row.name}
          onChange={(e) => onChange({ name: e.target.value })}
          placeholder={namePlaceholder}
          maxLength={120}
          className="basis-full sm:flex-1"
          aria-invalid={!row.name.trim()}
          aria-label={labels.name}
        />
        <DecimalInput
          value={row.quantity}
          onChange={(e) => onChange({ quantity: e.target.value })}
          className="w-24 sm:w-16"
          aria-label={labels.quantity}
        />
        {labels.unit && (
          <Input
            autoComplete="off"
            value={row.unit}
            onChange={(e) => onChange({ unit: e.target.value })}
            maxLength={20}
            className="min-w-16 flex-1 sm:w-16 sm:flex-none"
            aria-label={labels.unit}
          />
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={labels.remove}
          className="ml-auto text-muted-foreground hover:text-destructive"
          onClick={onRemove}
        >
          <X className="size-4" />
        </Button>
      </div>
      {children}
    </li>
  );
}
