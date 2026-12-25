import type { ComponentProps } from "react";

// UX-109: a category as a chip: one tap picks, nothing to type (DESIGN.md
// M4), and a 44 px target (M3). The radio is visually hidden but real, so a
// group of them is a native radiogroup with arrow keys.
export function CategoryChip({ label, ...radio }: { label: string } & Omit<ComponentProps<"input">, "type" | "className">) {
  return (
    <label className="relative">
      <input type="radio" name="categoryId" className="peer sr-only" {...radio} />
      <span className="flex min-h-11 items-center rounded-full border border-input px-3.5 text-sm transition-colors select-none hover:border-ring/40 active:bg-muted peer-checked:border-primary peer-checked:bg-primary peer-checked:text-primary-foreground peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50">
        {label}
      </span>
    </label>
  );
}
