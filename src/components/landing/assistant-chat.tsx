import { Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Dictionary } from "@/lib/i18n/dictionaries/en";

type ChatDict = Dictionary["landing"]["ai"]["chat"];

// The landing page's AI band: a short chat with an AI assistant that has
// Squirrel connected (the MCP server, MCP-1 to MCP-8), so a visitor who has
// never heard of MCP sees what it's for. Like PhonePreview it's a picture,
// drawn with the app's tokens: one `role="img"` with a label for screen
// readers, nothing inside focusable. The bubbles are the visitor's on the
// right in `primary`, the assistant's on the left on a card.
export function AssistantChat({
  dict,
  label,
  className,
}: {
  dict: ChatDict;
  label: string;
  className?: string;
}) {
  const messages = [
    { from: "you", text: dict.ask },
    { from: "assistant", text: dict.answer },
    { from: "you", text: dict.followUp },
    { from: "assistant", text: dict.done },
  ] as const;

  return (
    <div
      role="img"
      aria-label={label}
      className={cn(
        "flex w-full max-w-md flex-col gap-3 rounded-3xl bg-card p-4 shadow-popover ring-1 ring-foreground/10 sm:p-6",
        className,
      )}
    >
      {messages.map(({ from, text }, index) => {
        const mine = from === "you";
        return (
          <div key={index} className={cn("flex items-end gap-2", mine && "flex-row-reverse")}>
            <span
              aria-hidden="true"
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-bold",
                mine ? "bg-muted text-muted-foreground" : "bg-primary/15 text-primary",
              )}
            >
              {mine ? dict.you.slice(0, 1) : <Sparkles className="size-4" />}
            </span>
            <div className={cn("flex max-w-[80%] min-w-0 flex-col gap-1", mine && "items-end")}>
              <span className="text-xs text-muted-foreground">{mine ? dict.you : dict.assistant}</span>
              <p
                className={cn(
                  "rounded-2xl px-4 py-2.5 text-sm break-words",
                  mine
                    ? "rounded-br-sm bg-primary text-primary-foreground"
                    : "rounded-bl-sm bg-muted text-foreground",
                )}
              >
                {text}
              </p>
            </div>
          </div>
        );
      })}
    </div>
  );
}
