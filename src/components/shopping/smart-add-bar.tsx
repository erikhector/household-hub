"use client";

import { useEffect, useId, useRef, useState, useTransition, type KeyboardEvent } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Loader2, Mic, Plus, Square } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  smartAddShoppingListItemsAction,
  type SmartAddGuessedLink,
  type SmartAddTopUp,
} from "@/app/dashboard/shopping-list/smart-add-actions";
import { unlinkShoppingListItemAction } from "@/app/dashboard/shopping-list/item-actions";
import { findItemByBarcodeAction } from "@/lib/actions/barcode";
import { BarcodeScannerButton } from "@/components/shared/barcode-scanner";
import { guardRequest } from "@/components/shared/guard-request";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";
import { undoToastAction } from "@/components/shared/undo-toast-action";
import { format, plural } from "@/lib/i18n/format";
import { ADD_PARAM } from "@/components/dashboard/command-palette-commands";
import { cn } from "@/lib/utils";
import { formatQuantity } from "@/lib/format-quantity";
import {
  parseSmartAddInput,
  rankSmartAddSuggestions,
  rowsForSuggestion,
  smartAddSuggestionAmount,
  splitSmartAddInput,
  type SmartAddCandidate,
  type SmartAddRow,
} from "@/lib/shopping/smart-add-suggestions";
import { normalizeVoiceTranscript, speechRecognitionLang } from "@/lib/shopping/voice-transcript";
import { revealAtTop, useRevealAboveKeyboard } from "@/components/shopping/soft-keyboard";
import { useSpeechRecognition } from "@/components/shopping/use-speech-recognition";
import type { Dictionary, Locale } from "@/lib/i18n/get-dictionary";
import { useUnitLabel } from "@/components/units-provider";
import { queueAdds } from "@/lib/shopping/offline-tick-queue";
import { getQueuedTicks, setQueuedTicks } from "@/lib/shopping/offline-tick-queue-store";

// A queued add's local key: only has to differ from the other entries on
// this device (crypto.randomUUID needs a secure context, so not that).
const newQueueKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * The shopping list's primary add path (AUTO-1): one always-visible line
 * where "2 l mjölk, bröd, 6 ägg" + Enter adds three items, with an
 * autocomplete dropdown for the item being typed (see
 * rankSmartAddSuggestions for the order). Same rhythm as the inventory's
 * QuickAddBar — commit, clear, keep focus, type the next one — with no
 * dialog in between. ShoppingItemFormDialog is still there for editing a
 * row and for the advanced add (explicit link/create).
 *
 * The scan button next to it (AUTO-6) adds a remembered barcode's item in
 * one scan, through the same action and dedupe as a typed name. An unknown
 * code never blocks: its Open Food Facts name (if any) is dropped into the
 * input for the user to check and press Enter, same as typing it.
 *
 * The mic button (AUTO-12) is typing by voice: the transcript shows in the
 * input as it's heard, and when the speaker pauses it's normalized
 * ("two liters of milk and eggs" → "2 l milk, eggs",
 * normalizeVoiceTranscript) and committed exactly as if typed and Enter
 * pressed — same parser, same action, same dedupe. It isn't rendered at all
 * where the browser has no speech recognizer.
 */
export function SmartAddBar({
  listId,
  candidates,
  pendingInventoryItemIds,
  dict,
  barcodeDict,
  locale,
  unconfirmedMessage,
  saveFailedMessage,
  onAdded,
}: {
  listId: string;
  candidates: SmartAddCandidate[];
  /** Inventory items already pending on this list — not worth suggesting. */
  pendingInventoryItemIds: string[];
  dict: Dictionary["shoppingList"]["smartAdd"];
  barcodeDict: Dictionary["barcodeScanner"];
  /** The server-resolved UI locale — the one `dict` was picked by. */
  locale: Locale;
  /** `addUnconfirmed`, for an add whose request (or its answer) is lost. */
  unconfirmedMessage: string;
  /** `saveFailedToast`, for a lost "Change" on a guessed link. */
  saveFailedMessage: string;
  onAdded: (shoppingListItemIds: string[]) => void;
}) {
  const unitLabel = useUnitLabel();
  const [value, setValue] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [isPending, startTransition] = useTransition();
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  // UX-235: to the top of what the keyboard leaves, so the suggestions,
  // which open downwards, have the rest of it.
  const barRef = useRef<HTMLDivElement>(null);
  useRevealAboveKeyboard(barRef, revealAtTop);

  // UX-41a: the command palette's "Add to shopping list" lands here with
  // `?add=1`: focus the bar so the user can type straight away, then strip
  // the param so a reload doesn't steal focus again.
  const router = useRouter();
  const pathname = usePathname();
  const addParam = useSearchParams().get(ADD_PARAM);
  useEffect(() => {
    if (addParam !== "1") return;
    inputRef.current?.focus();
    router.replace(pathname, { scroll: false });
  }, [addParam, pathname, router]);

  const query = splitSmartAddInput(value).current?.name ?? "";
  const suggestions = rankSmartAddSuggestions(query, candidates, {
    excludeIds: new Set(pendingInventoryItemIds),
  });
  const open = focused && !dismissed && suggestions.length > 0;
  const activeSuggestion = open ? suggestions[activeIndex] : undefined;

  // `submitted` is what to put back on failure — the input's text, except
  // for voice, which commits before the final transcript is rendered.
  const commit = (rows: SmartAddRow[], submitted: string = value) => {
    if (rows.length === 0) return;
    // Cleared up front rather than after the round trip, so the next item
    // can be typed straight away; only put back if the add fails and the
    // user hasn't started on something else meanwhile.
    setValue("");
    setActiveIndex(-1);
    inputRef.current?.focus();

    // UX-36b: with no signal (or changes already waiting, which must go
    // first so the order holds, as a tick does) the rows join the offline
    // queue and show under this line as pending rows. The list's replay
    // sends them through this same action, and its dedupe, once the
    // connection is back.
    if (!navigator.onLine || getQueuedTicks().length > 0) {
      setQueuedTicks(queueAdds(getQueuedTicks(), listId, rows, newQueueKey));
      setAnnouncement(format(plural(rows.length, dict.queuedAnnouncement), { count: rows.length }));
      return;
    }

    startTransition(async () => {
      // UX-234: a lost answer looks like a lost request, and adding the same
      // text again tops up the row it made. So the text goes back in the
      // field and the user checks the list: never resent or queued here.
      const result = await settleOptimisticAction(
        () => smartAddShoppingListItemsAction(listId, rows),
        unconfirmedMessage,
      );
      if (!result) {
        setValue((current) => current || submitted);
        return;
      }
      reportAdded(result);
    });
  };

  const reportAdded = (result: {
    addedIds?: string[];
    alreadyOnList?: string[];
    toppedUp?: SmartAddTopUp[];
    guessedLinks?: SmartAddGuessedLink[];
  }) => {
    const addedIds = result.addedIds ?? [];
    // A name only fuzzily like an item ("mjöl" → Mjölk) is linked as a
    // visible guess (item-resolve.ts). Change unlinks the row, which then
    // asks through its Match item chip.
    for (const guess of result.guessedLinks ?? []) {
      toast.info(format(dict.guessedLink, { typed: guess.typed, name: guess.name }), {
        action: undoToastAction({
          label: dict.guessedLinkChange,
          undo: () => unlinkShoppingListItemAction(guess.id),
          onUndone: () => toast.info(format(dict.guessedLinkUndone, { name: guess.typed })),
          failedMessage: saveFailedMessage,
        }),
      });
    }
    const alreadyOnList = result.alreadyOnList ?? [];
    const toppedUp = result.toppedUp ?? [];
    if (addedIds.length > 0) {
      onAdded(addedIds);
      setAnnouncement(format(plural(addedIds.length, dict.addedAnnouncement), { count: addedIds.length }));
    }
    // A repeat of a pending item added to its row (kitchen loop): say by
    // how much, "Milk: 1 l → 3 l", so the change is never silent.
    if (toppedUp.length > 0) {
      const amount = (quantity: number, unit: string) =>
        format(dict.suggestionAmount, { quantity: formatQuantity(quantity), unit: unitLabel(unit, quantity) });
      const items = toppedUp
        .map((row) =>
          format(dict.toppedUpItem, { name: row.name, from: amount(row.from, row.unit), to: amount(row.to, row.unit) }),
        )
        .join(", ");
      toast.success(format(dict.toppedUp, { items }));
    }
    if (alreadyOnList.length > 0) {
      toast.info(format(plural(alreadyOnList.length, dict.alreadyOnList), { names: alreadyOnList.join(", ") }));
    }
  };

  const handleScanned = async (barcode: string) => {
    const found = await guardRequest(() => findItemByBarcodeAction(barcode), {
      kind: "error",
      error: unconfirmedMessage,
    });
    if (found.kind === "error") {
      toast.error(found.error);
      return;
    }
    if (found.kind === "unknown") {
      if (found.name) setValue(found.name);
      toast.info(found.name ? dict.scanUnknown : dict.scanUnknownNoName);
      inputRef.current?.focus();
      return;
    }
    const { item } = found;
    const result = await settleOptimisticAction(
      () =>
        smartAddShoppingListItemsAction(listId, [
          { name: item.name, quantity: 1, unit: item.unit, inventoryItemId: item.id },
        ]),
      unconfirmedMessage,
    );
    if (!result) return;
    if ((result.addedIds ?? []).length > 0) toast.success(format(dict.scanAddedToast, { name: item.name }));
    reportAdded(result);
  };

  // The locale is passed down from the server rather than read from the
  // cookie here: getLocale() prefers the signed-in user's saved preference
  // and only falls back to the cookie, which is set just by the locale
  // switcher. On a new device (or after clearing cookies) a user who saved
  // Swedish has no cookie yet, so reading it would run an en-US recognizer
  // and English number words under a Swedish UI.
  const speech = useSpeechRecognition({
    lang: speechRecognitionLang(locale),
    onInterim: (transcript) => {
      setValue(transcript);
      // No autocomplete dropdown flickering under a half-heard word.
      setDismissed(true);
    },
    onFinal: (transcript) => {
      const text = normalizeVoiceTranscript(transcript, locale);
      setDismissed(false);
      if (!text) {
        setValue("");
        return;
      }
      commit(parseSmartAddInput(text), text);
    },
    onError: (failure) => {
      setValue("");
      toast.error(
        failure === "denied" ? dict.voiceDenied : failure === "no-speech" ? dict.voiceNoSpeech : dict.voiceFailed,
      );
    },
  });

  const pick = (suggestion: SmartAddCandidate) => commit(rowsForSuggestion(value, suggestion));

  // Handled on keydown rather than via a <form onSubmit>, for the same
  // base-ui Field.Control reason QuickAddBar gives.
  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Enter that confirms an IME composition (e.g. a Japanese keyboard)
    // isn't a submit.
    if (e.nativeEvent.isComposing) return;
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        if (suggestions.length === 0) return;
        e.preventDefault();
        setDismissed(false);
        // Cycles through the suggestions and back to "none" (-1), where
        // Enter adds the typed text as-is.
        const step = e.key === "ArrowDown" ? 1 : -1;
        const positions = suggestions.length + 1;
        setActiveIndex((index) => ((index + 1 + step + positions) % positions) - 1);
        break;
      }
      case "Escape":
        if (!open) return;
        e.preventDefault();
        setDismissed(true);
        setActiveIndex(-1);
        break;
      case "Enter":
        e.preventDefault();
        if (activeSuggestion) pick(activeSuggestion);
        else commit(parseSmartAddInput(value));
        break;
    }
  };

  return (
    // Sticky on phones, where the list scrolls under it, so the add line is
    // always one tap away. Unlike the inventory search bar the bar is fully
    // opaque, as is the field inside it: translucent, the rows scrolling
    // underneath showed through the field over the placeholder (UX-82, M9).
    <div ref={barRef} className="flex flex-col gap-1.5 max-sm:sticky max-sm:top-[var(--compact-title-overlap,0px)] max-sm:z-10 max-sm:-mx-4 max-sm:bg-background max-sm:px-4 max-sm:pt-1 max-sm:pb-2">
      <div className="flex items-center gap-1.5 max-sm:gap-[8px]">
        <div className="relative min-w-0 flex-1">
          <Input
            ref={inputRef}
            data-shortcut="new"
            role="combobox"
            aria-label={dict.inputLabel}
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={listboxId}
            aria-activedescendant={activeSuggestion ? `${listboxId}-${activeIndex}` : undefined}
            autoComplete="off"
            enterKeyHint="enter"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setActiveIndex(-1);
              setDismissed(false);
            }}
            onKeyDown={handleKeyDown}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            placeholder={speech.listening ? dict.voiceListening : dict.placeholder}
            maxLength={1000}
            // Room for the trailing mic + scan buttons (44 px each on a
            // phone, M3), so typed text never runs underneath them.
            // bg-background (both themes) replaces the input's transparent
            // fill so nothing scrolled under the bar shows through (UX-82).
            className={cn(
              "bg-background dark:bg-background",
              speech.supported ? "pr-[4.5rem] max-sm:pr-24" : "pr-10 max-sm:pr-12",
              // UX-160: at large text the rem-sized 44 px buttons doubled and
              // ate the field ("Ac"), so the buttons and their room are px
              // (44 each) and the icons shrink before the field does.
              speech.supported ? "large-text:max-sm:pr-[88px]" : "large-text:max-sm:pr-[44px]",
            )}
          />
          {/* Mic and scan sit inside the field (UX-22): on a 320 px phone
              three outlined buttons beside it squeezed the placeholder to
              "Add items, e.g. 2". Only Add stays outside, as the primary. */}
          <div className="absolute inset-y-0 right-0 flex items-center">
            {speech.supported && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className={cn("text-muted-foreground large-text:max-sm:size-[44px] large-text:max-sm:min-h-[44px] large-text:max-sm:min-w-[44px]", speech.listening && "text-destructive")}
                aria-label={speech.listening ? dict.voiceStop : dict.voiceLabel}
                onClick={() => (speech.listening ? speech.stop() : speech.start())}
              >
                {speech.listening ? <Square className="size-4" /> : <Mic className="size-4" />}
              </Button>
            )}
            <BarcodeScannerButton
              dict={barcodeDict}
              size="icon"
              variant="ghost"
              className="text-muted-foreground large-text:max-sm:size-[44px] large-text:max-sm:min-h-[44px] large-text:max-sm:min-w-[44px]"
              label={dict.scanLabel}
              onDetected={handleScanned}
            />
          </div>
          {open && (
            <ul
              id={listboxId}
              role="listbox"
              aria-label={dict.suggestionsLabel}
              className="absolute inset-x-0 top-full z-20 mt-1 max-h-64 overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-popover ring-1 ring-foreground/10"
            >
              {suggestions.map((suggestion, index) => {
                // GAP-83: the amount a pick adds (typed, else last bought,
                // else 1), shown up front so nothing is added silently.
                const amount = smartAddSuggestionAmount(value, suggestion);
                return (
                  <li
                    key={suggestion.id}
                    id={`${listboxId}-${index}`}
                    role="option"
                    aria-selected={index === activeIndex}
                    // Keeps focus (and the on-screen keyboard) in the input
                    // when a suggestion is tapped.
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => setActiveIndex(index)}
                    onClick={() => pick(suggestion)}
                    className={cn(
                      "flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm max-sm:min-h-11 pointer-coarse:min-h-11",
                      index === activeIndex && "bg-accent text-accent-foreground",
                    )}
                  >
                    <span className="min-w-0 line-clamp-2 break-words sm:line-clamp-1">{suggestion.name}</span>
                    <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                      {suggestion.stockStatus !== "in" && (
                        <Badge variant={suggestion.stockStatus === "out" ? "destructive" : "warning"}>
                          {suggestion.stockStatus === "out" ? dict.stockOut : dict.stockLow}
                        </Badge>
                      )}
                      {format(dict.suggestionAmount, {
                        quantity: formatQuantity(amount.quantity),
                        unit: unitLabel(amount.unit, amount.quantity),
                      })}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <Button
          type="button"
          size="icon"
          className="large-text:max-sm:size-[44px] large-text:max-sm:min-h-[44px] large-text:max-sm:min-w-[44px]"
          disabled={!value.trim()}
          aria-label={dict.add}
          onClick={() => commit(parseSmartAddInput(value))}
        >
          {isPending ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground max-sm:hidden">{dict.hint}</p>
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
    </div>
  );
}
