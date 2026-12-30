import { TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";

/** What a dialog shows when it couldn't load what it opened for (UX-237):
 * why, and "Try again", which runs the same read. */
export function PreviewError({
  message,
  retryLabel,
  onRetry,
}: {
  message: string;
  retryLabel: string;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-col items-start gap-2">
      <p role="alert" className="flex items-center gap-1.5 text-sm text-destructive">
        <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
        {message}
      </p>
      <Button type="button" variant="outline" onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  );
}
