"use client";

import { useEffect, useId, useOptimistic, useRef, useState, useTransition } from "react";
import { Check, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DecimalInput } from "@/components/shared/decimal-input";
import { Badge } from "@/components/ui/badge";
import { createDialogHandle } from "@/components/ui/dialog";
import { LazyDialog } from "@/components/ui/lazy-dialog";
import { ShoppingItemEditTriggers } from "@/components/shopping/shopping-item-edit-triggers";
import { loadShoppingItemFormDialog } from "@/components/shopping/lazy-dialogs";
import { CategoryChip } from "@/components/shopping/category-chip";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import {
  setShoppingListItemUrgentAction,
  updateShoppingListItemPriceAction,
} from "@/app/dashboard/shopping-list/item-actions";
import { changeShoppingListItemQuantityAction } from "@/app/dashboard/shopping-list/quantity-actions";
import { isTextField, revealAboveBottomBar, useRevealAboveKeyboard } from "@/components/shopping/soft-keyboard";
import { RowQuantityStepper } from "@/components/shopping/row-quantity-stepper";
import { guardRequest } from "@/components/shared/guard-request";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";
import { applyRowQuantityChange, type RowQuantityChange } from "@/lib/shopping/row-quantity-step";
import { format, formatDecimal, formatTwoDecimals } from "@/lib/i18n/format";
import { useTickFeedback } from "@/lib/tick-feedback";
import { SwipeRow } from "@/components/shared/swipe-row";
import { RowActionsMenu } from "@/components/shared/row-actions-menu";
import { cn } from "@/lib/utils";
import { useUnitLabel } from "@/components/units-provider";
import { formatShoppingItemLabel } from "@/lib/shopping-list-text";
import type {
  InventoryItemOption,
  ShoppingListDict,
  ShoppingListItemRow,
} from "@/components/shopping/shopping-list-types";
import { parseMoney } from "@/lib/decimal-input";

export function ShoppingRow({
  item,
  onToggle,
  onDelete,
  onMove,
  leaving = false,
  highlighted = false,
  editable,
  isPending,
  startTransition,
  inventoryItems,
  categories,
  units,
  dict,
  numberFormat,
  awaitingPutAway = false,
  groupedByCategory = false,
}: {
  /** `purchased` is already the optimistic value (see ShoppingListClient). */
  item: ShoppingListItemRow;
  /** The optimistic tick, owned by ShoppingListClient. */
  onToggle: () => void;
  /** UX-49: removes the item with an Undo toast, owned by ShoppingListClient. */
  onDelete: (item: ShoppingListItemRow) => void;
  /** GAP-82: opens the "Move to list…" sheet for this row. Passed only for an
   * unbought row while the household has another active list. */
  onMove?: (item: ShoppingListItemRow) => void;
  /** UX-37: just ticked, animating out of its aisle towards "In the cart". */
  leaving?: boolean;
  /** Ticked but not in inventory yet — gets a small "Not put away" tag. */
  awaitingPutAway?: boolean;
  highlighted?: boolean;
  /** The row sits under its category's group header (the pending section),
   * so its own category chip would only repeat that header (UX-22). */
  groupedByCategory?: boolean;
  /** UX-84: told when a swipe-delete hides (or Undo restores) this row, so
   * its aisle can hide its header too instead of leaving it alone. */
  onHiddenChange?: (itemId: string, hidden: boolean) => void;
  editable: boolean;
  isPending: boolean;
  startTransition: (fn: () => void) => void;
  inventoryItems: InventoryItemOption[];
  categories: string[];
  units: string[];
  dict: ShoppingListDict;
  numberFormat: Intl.NumberFormat;
}) {
  const unitLabel = useUnitLabel();
  // The quantity stepper's optimistic amount: each −/+ tap shows at once, in
  // this row's own transition (like the inventory stepper, UX-14), so other
  // rows stay usable while it saves; a refused save snaps back with a toast.
  const [quantity, applyOptimisticChange] = useOptimistic(item.quantity, applyRowQuantityChange);
  const [, startQuantityTransition] = useTransition();
  function changeQuantity(change: RowQuantityChange) {
    startQuantityTransition(async () => {
      applyOptimisticChange(change);
      await settleOptimisticAction(
        () => changeShoppingListItemQuantityAction(item.id, change),
        dict.rowQuantity.saveFailed,
      );
    });
  }
  // No locale prop here, but the money format was built for the viewer's
  // locale, so the amount follows it too: "1,5 l" in sv (UX-200).
  const locale = numberFormat.resolvedOptions().locale;
  const itemLabel = formatShoppingItemLabel({ ...item, quantity }, unitLabel, locale);
  const needsMapping = item.inventoryItemId === null;
  const purchased = item.purchased;
  // UX-54: the box fills (with a haptic) before the row moves.
  const { ticking, tick } = useTickFeedback();
  // UX-37: an unticked row on an ACTIVE list is shopping mode proper — the
  // row you're reading at arm's length in the aisle — so it gets large
  // type. Ticked rows (In the cart) and read-only lists stay compact.
  // The same rows get the quantity stepper, which then shows the amount
  // instead of the name's "× 2 l".
  const large = editable && !purchased;
  // UX-79: on a phone a large row whose controls are only price and ⋯ gets
  // "Add price" from the ⋯ instead of a button of its own, so its control
  // line stays short. The name still has a line of its own above the
  // controls: sharing it with them (UX-79's first take) left a long name a
  // sliver of the row, and "Köttbullar" broke mid-word over three lines.
  const priceInMenu = large && !needsMapping && !(item.category !== null && !groupedByCategory);
  // UX-219: a large row stacks on a tablet too, where the 44 px pencil and
  // trash pushed its control line onto a third. Its ⋯ (always there on such
  // a row, for "Mark urgent") has both, so touch screens below lg drop the
  // icons, as a phone does. A mouse's smaller controls fit, and keep them.
  const iconsInMenu = large ? "pointer-coarse:max-lg:hidden" : undefined;
  // PERF-25: the edit form is a lazily loaded chunk, so its openers (the pencil,
  // "Match item", the ⋯ menu's Edit and the swipe) reach it through this
  // row's own handle instead of sharing a Dialog root with it.
  const [editHandle] = useState(() => createDialogHandle());
  // GAP-86: only an unticked row is ever urgent (the tick clears it), so a
  // cart row neither shows the badge nor offers the toggle.
  const urgent = item.urgent && !purchased;
  function toggleUrgent() {
    startTransition(async () => {
      await settleOptimisticAction(() => setShoppingListItemUrgentAction(item.id, !urgent), dict.saveFailedToast);
    });
  }

  // A just-added row scrolls into view if the list is long enough to have
  // hidden it ("nearest" leaves it alone if it's already on screen). New
  // rows always land at the bottom of the pending section, so the sticky add
  // line above never covers them; the phone BottomNav below is cleared by
  // main's scroll-padding in the dashboard layout, and the shopping-mode
  // dock above it by the row's scroll-margin (--shopping-dock, set by
  // NextUpDock while it's shown). Both sit on SwipeRow's root and that's
  // what scrolls: its `overflow-hidden` makes it a scroll container, and
  // Chrome clips a target's scroll-margin to the inner scroller it's in, so
  // a margin on the row inside it never reached `main`.
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!highlighted) return;
    const row = rowRef.current;
    (row?.closest<HTMLElement>("[data-swipe-row]") ?? row)?.scrollIntoView({ block: "nearest" });
  }, [highlighted]);

  return (
    <SwipeRow
      className={cn(
        "list-bleed rounded-md max-sm:scroll-mb-[var(--shopping-dock,0px)]",
        // MAINT-39: a leaving row takes no room in the aisle from the tap
        // on (zero height, the list's 0.5rem gap cancelled by the negative
        // margin, drawn back at its own place by `top-2`), so the rows below
        // move up at tap time, inside the 500 ms the layout-shift metric
        // forgives. Removing it from the DOM after LEAVE_MS then moves
        // nothing. Holding its full height until that timer fired meant a
        // busy main thread could run the timer late and the rows below
        // jumped, as a real layout shift. No z-index: the rows rising into
        // its place come later in the DOM, so they paint over it as it
        // fades. Kept on top, SwipeRow's opaque content background (which
        // doesn't fade) hid the next row for most of its glide.
        leaving && "top-2 -mt-2 h-0 overflow-visible",
      )}
      // UX-33: the row glides when the list moves; not while it's leaving
      // its aisle, which has its own animation (it then arrives in "In the
      // cart" as a new row and rises in there).
      flipKey={leaving ? undefined : item.id}
      // MAINT-19: the optimistic overlay already lists this item in "In the
      // cart", so the fading aisle copy must not be a second checkbox for
      // a screen reader (or a test) to find.
      inert={leaving}
      // A read-only (completed or archived) list has nothing to swipe to.
      primaryLabel={editable ? (purchased ? dict.swipe.untick : dict.swipe.tick) : undefined}
      primaryIcon={<Check className="size-4" />}
      editLabel={editable ? dict.swipe.edit : undefined}
      deleteLabel={dict.swipe.delete}
      onDelete={editable ? () => onDelete(item) : undefined}
      disabled={isPending}
    >
      <div
        ref={rowRef}
        data-shortcut-row
        className={cn(
          // `isolate`: the controls' z-10 (above the label's row-wide hit
          // area) stays inside the row, instead of painting over the sticky
          // add bar (z-10 too, earlier in the page) as the list scrolls under it.
          "relative isolate flex flex-col gap-1 rounded-md border transition-colors duration-700",
          // AUTO-3: a bigger touch target while the list is ACTIVE (shopping
          // mode) — rows are tapped one-handed, phone in the other hand, so
          // this is when it matters most; a read-only list stays compact.
          editable ? "px-3 py-3" : "px-3 py-2",
          large && "min-h-14 max-sm:py-2",
          highlighted && "border-primary/50 bg-primary/10",
          // UX-37: the just-ticked row drops and fades towards "In the cart"
          // below for LEAVE_MS, then moves there. motion-safe only; under
          // reduced motion it isn't held back at all (see toggleItem).
          leaving &&
            "pointer-events-none motion-safe:animate-out motion-safe:fade-out motion-safe:slide-out-to-bottom-4 motion-safe:fill-mode-forwards motion-safe:duration-250",
        )}
      >
        {/* Below lg the row stacks: the name gets the full width on its own
            line and the controls drop to a second line, indented under it.
            On one line, the shrink-0 controls (category chip, price — wider
            since GAP-13 added a currency symbol — edit, delete) left a phone
            only a few pixels of truncated name, the one part of the row you
            actually need to read in the aisle. UX-219: not from sm, since a
            tablet has the sidebar too and its 44 px controls left an
            unmatched row's name 0 px. */}
        <div className="flex flex-col gap-1 lg:flex-row lg:items-center lg:justify-between lg:gap-2">
          <label
            className={cn(
              "flex min-w-0 flex-1 items-center gap-3",
              // Stretches the label to the row's full height so tapping
              // anywhere on the row (not just the checkbox glyph) toggles
              // purchased — the label/input pairing (Checkbox is a native
              // <input type="checkbox">) already gives this keyboard and
              // screen-reader semantics for free, no extra handler needed.
              // A large row's tap target is the whole row (below), so its
              // name line can be just the name's height where it stacks.
              editable && "cursor-pointer self-stretch",
              editable && !large && "max-sm:min-h-11 pointer-coarse:min-h-11",
              // UX-37: and past the label to the whole row — its padding, the
              // note and the hint lines too — via a pseudo-element spread over
              // the row (the row is `relative`, the label isn't). Hit-testing
              // a label's ::after is the label, so it's the same native
              // toggle; the controls column sits above it (`relative z-10`).
              editable && "after:absolute after:inset-0 after:rounded-md after:content-['']",
            )}
          >
            <Checkbox
              checked={purchased || ticking}
              data-ticking={ticking || undefined}
              disabled={isPending || !editable}
              // z-[1]: above the label's row-wide ::after (painted after it),
              // so a tap on the box itself lands on the box.
              className={cn(editable && "z-[1] size-5", large && "max-sm:size-6 pointer-coarse:size-6")}
              data-swipe-primary
              onChange={() => (purchased ? onToggle() : tick(onToggle))}
            />
            <span
              className={cn(
                "min-w-0 flex-1 break-words lg:truncate",
                large && "text-base",
                purchased && "text-muted-foreground line-through",
              )}
              title={itemLabel}
            >
              {large ? (
                <>
                  {item.name}
                  {/* The amount stays in the checkbox's name ("Milk × 2 l")
                      for a screen reader; the eye reads it on the stepper. */}
                  <span className="sr-only">{itemLabel.slice(item.name.length)}</span>
                </>
              ) : (
                itemLabel
              )}
            </span>
            {/* GAP-86: a word, not colour alone, so it reads in any theme
                and to a screen reader as part of the row's label. */}
            {urgent && (
              <Badge variant="attention" className="shrink-0">
                {dict.urgentBadge}
              </Badge>
            )}
            {item.addedAutomatically && (
              <Badge variant="secondary" className="shrink-0">
                {dict.lowStockBadge}
              </Badge>
            )}
            {awaitingPutAway && (
              <Badge variant="outline" className="shrink-0">
                {dict.putAway.awaitingBadge}
              </Badge>
            )}
            {!editable && needsMapping && (
              <Badge variant="outline" className="shrink-0 border-dashed">
                {dict.needsMappingBadge}
              </Badge>
            )}
          </label>
          {/* Outside the label on purpose (AUTO-4) — anything inside it would
              also toggle the checkbox on tap, since Checkbox is a native
              <input> the label is already wired to. Rendered even on a
              non-editable (view-only) row, just without the tap-to-correct
              affordance, since the estimate itself is still worth showing.
              `relative z-10` lifts it above the label's row-wide hit area
              (UX-37), so these controls still get their own taps. */}
          <div
            className={cn(
              "relative z-10 flex shrink-0 flex-wrap items-center gap-1 max-sm:gap-2 pointer-coarse:gap-2 empty:hidden lg:pl-0",
              editable ? "pl-8" : "pl-7",
              // The ⋯'s 44 px target reaches into the row's padding, so the
              // stacked phone row stays about 76 px instead of 90. The same
              // on a tablet, whose controls and checkbox are as big.
              large &&
                "max-sm:-mt-1 max-sm:-mb-2 max-sm:pl-9 pointer-coarse:max-lg:-mt-1 pointer-coarse:max-lg:-mb-2 pointer-coarse:max-lg:pl-9",
              // On its own full-width line, so the ⋯ can sit at the right
              // edge (ml-auto below) where every row's ⋯ lines up.
              "max-lg:w-full",
            )}
          >
            {/* AUTO-2b: the in-place fix for a wrong auto-category guess.
                Only on an editable, linked row — an unlinked one has no
                category yet (the mapping flow picks one), and a read-only
                list already shows each row's category as its group header.
                Rows under a group header skip it for the same reason
                (UX-22), so it shows on the flat Purchased section. */}
            {editable && item.category !== null && !groupedByCategory && (
              <CategoryChip
                itemId={item.id}
                itemName={item.name}
                category={item.category}
                categories={categories}
                disabled={isPending}
                dict={dict.categoryChip}
                saveFailedMessage={dict.saveFailedToast}
              />
            )}
            {large && (
              <RowQuantityStepper
                name={item.name}
                quantity={quantity}
                unit={item.unit}
                formatAmount={(q) => `${formatDecimal(q, locale, 10)} ${unitLabel(item.unit)}`}
                large={large}
                disabled={isPending}
                onChange={changeQuantity}
                dict={dict.rowQuantity}
              />
            )}
            <PriceTag item={item} editable={editable} isPending={isPending} startTransition={startTransition} numberFormat={numberFormat} locale={locale} dict={dict} hideAddOnPhone={priceInMenu} />
            {editable && (
              <>
                <ShoppingItemEditTriggers
                  handle={editHandle}
                  unlinked={item.inventoryItemId === null}
                  editAriaLabel={format(dict.editItemAriaLabel, { name: item.name })}
                  matchItemLabel={dict.matchItemButton}
                  editClassName={iconsInMenu}
                />
                <LazyDialog loader={loadShoppingItemFormDialog} handle={editHandle}>
                  {(ShoppingItemFormDialog) => (
                    <ShoppingItemFormDialog
                      mode="edit"
                      item={item}
                      inventoryItems={inventoryItems}
                      categories={categories}
                      units={units}
                      dict={dict}
                      locale={locale}
                      handle={editHandle}
                    />
                  )}
                </LazyDialog>
                {/* On a phone (and a large row on a tablet, UX-219) the Edit
                    and Delete icons are hidden (the row's left swipe shows
                    both) and this ⋯ is their tap
                    path, clicking those same buttons. With "Move to list…"
                    (GAP-82) or "Mark urgent" (GAP-86, every unbought row)
                    it shows on a desktop too, before the trash so delete
                    stays last (UX-22). */}
                <RowActionsMenu
                  label={format(dict.rowActionsAriaLabel, { name: item.name })}
                  editLabel={dict.swipe.edit}
                  deleteLabel={dict.swipe.delete}
                  // UX-79: the ⋯ carries "Add price" on such a row (the ≈
                  // price button, once there is one, stays on the row to
                  // correct it).
                  priceLabel={priceInMenu && item.estimatedPrice == null ? dict.addPriceLabel : undefined}
                  moveLabel={dict.moveItem.menuLabel}
                  onMove={onMove && !purchased ? () => onMove(item) : undefined}
                  urgentLabel={urgent ? dict.unmarkUrgent : dict.markUrgent}
                  onToggleUrgent={purchased ? undefined : toggleUrgent}
                  disabled={isPending}
                  className={cn("max-sm:ml-auto", large && "pointer-coarse:max-lg:ml-auto")}
                />
                {/* UX-49: removes at once with the swipe's Undo toast, not a
                    "can't be undone" confirm for an item that is one tap to
                    add back. */}
                <Button
                  variant="ghost"
                  size="icon"
                  data-row-delete
                  className={cn("size-7 text-muted-foreground hover:text-destructive max-sm:hidden", iconsInMenu)}
                  disabled={isPending}
                  aria-label={format(dict.deleteItemAriaLabel, { name: item.name })}
                  onClick={() => onDelete(item)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </>
            )}
          </div>
        </div>
        {/* GAP-5: the note as a muted second line, indented past the checkbox
            (size-5 + gap-3 on an editable row, size-6 on a large one on a
            phone or touch screen, size-4 + gap-3 otherwise) so it lines up
            under the item name.
            Outside the label, but on an editable row the label's row-wide hit
            area (UX-37) covers it, so tapping it ticks the row like any other
            part of it. Wrapped rather than truncated — unlike the name, the
            note is the part someone needs to read in the aisle. */}
        {item.note && (
          <p
            className={cn(
              "text-xs break-words whitespace-pre-line text-muted-foreground",
              editable ? "pl-8" : "pl-7",
              large && "max-sm:pl-9 pointer-coarse:pl-9",
            )}
          >
            {item.note}
          </p>
        )}
        {/* GAP-65: who put the line on a shared list. Only the server-resolved
            name is passed in, so it is absent on your own lines and in a
            one-person household. Same indent as the note above. */}
        {item.addedByName && (
          <p
            className={cn(
              "text-xs break-words text-muted-foreground",
              editable ? "pl-8" : "pl-7",
              large && "max-sm:pl-9 pointer-coarse:pl-9",
            )}
          >
            {format(dict.addedBy, { name: item.addedByName })}
          </p>
        )}
        {/* UX-168: an unlinked row keeps only its "Match item" chip. The
            consequence (buying it won't update stock) is said once per list
            by the note in ShoppingListClient, not as a paragraph per row. */}
      </div>
    </SwipeRow>
  );
}

/**
 * The row's "≈ 24 kr" (AUTO-4) — muted, tappable text that swaps for a
 * small inline input on tap, following the same "tap a value to correct it
 * in place" idea as, say, an inventory quantity stepper, just with no prior
 * example of an inline-edited text field in this codebase to match exactly.
 * A save round-trips through updateShoppingListItemPriceAction; until it
 * resolves the input just sits there disabled rather than optimistically
 * updating, since a bad round trip here would otherwise show a corrected
 * price that didn't actually save.
 *
 * Read-only (not editable) rows still render the plain "≈ price" text when
 * one is set — the estimate is informational even once a list is completed
 * or archived — just without the tap affordance, matching every other
 * per-row edit control's editable-only gating.
 */
function PriceTag({
  item,
  editable,
  isPending,
  startTransition,
  numberFormat,
  locale,
  dict,
  hideAddOnPhone = false,
}: {
  item: ShoppingListItemRow;
  editable: boolean;
  isPending: boolean;
  startTransition: (fn: () => void) => void;
  numberFormat: Intl.NumberFormat;
  locale: string;
  dict: ShoppingListDict;
  hideAddOnPhone?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => (item.estimatedPrice != null ? formatTwoDecimals(item.estimatedPrice, locale) : ""));
  // UX-202: a bad price (or the server's refusal) shows under the field,
  // in the app's language, with the typed value kept — not as a toast that
  // lands behind the Next up dock on a phone, nor the browser's own bubble.
  const [error, setError] = useState<string | null>(null);
  const fieldId = `price-${useId()}`;
  // UX-235: the field, its ✓ and ✕ scroll into what the keyboard leaves.
  const formRef = useRef<HTMLFormElement>(null);
  useRevealAboveKeyboard(formRef, revealAboveBottomBar);
  // A refused price goes back to the field, so the next key fixes it and
  // the Next up dock (away while a field is typed in) can't return on top
  // of the message. After a save the field is disabled until the transition
  // ends, so the focus waits for that. On a bad connection that can be
  // seconds, and by then the shopper may be typing in the add line: neither
  // the focus nor the page is taken from under them (M8), or the rest of
  // the word would end up in the price.
  const refocus = useRef(false);
  const focusField = () => formRef.current?.querySelector("input")?.focus();
  const typingElsewhere = () => {
    const active = document.activeElement;
    return isTextField(active) && !formRef.current?.contains(active);
  };
  useEffect(() => {
    if (isPending || !refocus.current) return;
    refocus.current = false;
    if (!typingElsewhere()) focusField();
  }, [isPending, error]);
  // The message adds a line under the field; bring that into view too.
  useEffect(() => {
    if (error && formRef.current && !typingElsewhere()) revealAboveBottomBar(formRef.current);
  }, [error]);

  if (!editable) {
    return item.estimatedPrice != null ? (
      <span className="shrink-0 text-sm text-muted-foreground tabular-nums">
        ≈ {numberFormat.format(item.estimatedPrice)}
      </span>
    ) : null;
  }

  if (!editing) {
    return (
      <button
        type="button"
        className={cn(
          "touch-target shrink-0 justify-center rounded px-1 text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline tabular-nums",
          // UX-79: on a priceInMenu row it's reached from the row's ⋯ instead
          // (RowActionsMenu clicks this same button, so the inline editor
          // is the one a tap opens).
          hideAddOnPhone && item.estimatedPrice == null && "max-sm:hidden",
        )}
        data-price-edit
        disabled={isPending}
        onClick={() => {
          setDraft(item.estimatedPrice != null ? formatTwoDecimals(item.estimatedPrice, locale) : "");
          setError(null);
          setEditing(true);
        }}
        aria-label={
          item.estimatedPrice != null
            ? format(dict.editPriceAriaLabel, { name: item.name })
            : format(dict.addPriceAriaLabel, { name: item.name })
        }
      >
        {item.estimatedPrice != null ? `≈ ${numberFormat.format(item.estimatedPrice)}` : dict.addPriceLabel}
      </button>
    );
  }

  function save() {
    const price = parseMoney(draft);
    if (draft.trim() === "" || !Number.isFinite(price) || price < 0) {
      setError(dict.priceInvalid);
      focusField();
      return;
    }
    startTransition(async () => {
      const result = await guardRequest(() => updateShoppingListItemPriceAction(item.id, price), {
        error: dict.saveFailedToast,
      });
      if (result.error) {
        refocus.current = true;
        setError(result.error);
        return;
      }
      setEditing(false);
    });
  }

  return (
    // `noValidate`: the browser's pattern bubble speaks the browser's
    // language, not the app's, so save() does the checking (UX-202).
    <form
      ref={formRef}
      noValidate
      className="flex shrink-0 flex-col gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div className="flex items-center gap-1 max-sm:gap-2 pointer-coarse:gap-2">
        <DecimalInput
          id={fieldId}
          autoFocus
          enterKeyHint="done"
          value={draft}
          disabled={isPending}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(false);
          }}
          className="w-24 px-2"
          aria-label={format(dict.priceInputAriaLabel, { name: item.name })}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? fieldErrorId(fieldId) : undefined}
        />
        <Button
          type="submit"
          size="icon"
          variant="ghost"
          className="size-7"
          disabled={isPending}
          aria-label={dict.savePriceAriaLabel}
        >
          <Check className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-7 text-muted-foreground"
          disabled={isPending}
          onClick={() => setEditing(false)}
          aria-label={dict.cancelPriceAriaLabel}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      {/* `w-0 min-w-full`: the message wraps inside the editor's width
          instead of widening it, so a 320 px row doesn't overflow. */}
      <div className="w-0 min-w-full">
        <FieldError fieldId={fieldId}>{error}</FieldError>
      </div>
    </form>
  );
}
