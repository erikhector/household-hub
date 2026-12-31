import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";

// GAP-115: "Show in metric" on a recipe's sheet and in Cook mode. Rendered
// only for a recipe with something to convert (src/lib/recipes/metric.ts).
// The whole label is the 44 px target (M3).
export function MetricToggle({
  label,
  checked,
  onChange,
  className,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  className?: string;
}) {
  return (
    <label className={cn("flex min-h-11 w-fit cursor-pointer items-center gap-3", className)}>
      <Checkbox checked={checked} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}
