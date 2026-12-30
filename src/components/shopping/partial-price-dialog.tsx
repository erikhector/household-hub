"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  type DialogHandle,
} from "@/components/ui/dialog";
import { DecimalInput } from "@/components/shared/decimal-input";
import { PendingLabel } from "@/components/ui/pending-label";
import { DialogFormError, useDialogError } from "@/components/shared/use-dialog-form-action";
import { format, formatTwoDecimals, plural } from "@/lib/i18n/format";
import type { Dictionary, Locale } from "@/lib/i18n/get-dictionary";
import { parseMoney } from "@/lib/decimal-input";

/**
 * UX-87: the step between "Done shopping" and the budget when only some of
 * the bought items carry a price. Logging the sum of the priced rows as the
 * trip's cost would record a fraction of it with no hint, so the user sees
 * how many rows are unpriced and either corrects the amount to the real
 * total or skips logging. Only offered when at least one bought row is
 * priced and at least one isn't: all-priced completes as before, and
 * nothing priced logs nothing anyway.
 *
 * It stays open until the list is completed, so a dropped request keeps the
 * amount (UX-234).
 *
 * The amount lives in an inner component under DialogContent so each
 * opening starts from the current sum, not from the last edit.
 */
export function PartialPriceDialog({
  handle,
  suggested,
  unpriced,
  total,
  dict,
  locale,
  pendingLabel,
  onConfirm,
}: {
  handle: DialogHandle;
  /** Sum of the priced bought rows — the pre-filled amount. */
  suggested: number;
  unpriced: number;
  total: number;
  dict: Dictionary["shoppingList"]["partialPrice"];
  locale: Locale;
  pendingLabel: string;
  /** Completes the list; `null` = without logging anything. */
  onConfirm: (amount: number | null) => Promise<{ error?: string }>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const error = useDialogError(open);

  function confirm(amount: number | null) {
    const attempt = error.attempt();
    startTransition(async () => {
      const result = await onConfirm(amount);
      if (result.error) attempt.fail(result.error);
      else if (attempt.shown()) setOpen(false);
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) error.clear();
        setOpen(next);
      }}
      handle={handle}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{dict.title}</DialogTitle>
          <DialogDescription>
            {format(plural(unpriced, dict.description), { unpriced, total })}
          </DialogDescription>
        </DialogHeader>
        <PartialPriceForm
          suggested={suggested}
          dict={dict}
          locale={locale}
          pending={pending}
          pendingLabel={pendingLabel}
          error={error.state}
          onConfirm={confirm}
        />
      </DialogContent>
    </Dialog>
  );
}

function PartialPriceForm({
  suggested,
  dict,
  locale,
  pending,
  pendingLabel,
  error,
  onConfirm,
}: {
  suggested: number;
  dict: Dictionary["shoppingList"]["partialPrice"];
  locale: Locale;
  pending: boolean;
  pendingLabel: string;
  error: { error?: string };
  onConfirm: (amount: number | null) => void;
}) {
  // Rounded so a float sum like 24.900000000000002 doesn't land in the field.
  const [value, setValue] = useState(formatTwoDecimals(suggested, locale));
  const amount = parseMoney(value);
  const valid = value.trim() !== "" && Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) onConfirm(amount);
      }}
    >
      <label className="flex flex-col gap-1 text-sm">
        {dict.amountLabel}
        <DecimalInput
          value={value}
          onChange={(event) => setValue(event.target.value)}
          aria-invalid={!valid}
        />
      </label>
      <DialogFormError state={error} />
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={() => onConfirm(null)}>
          {dict.skip}
        </Button>
        <Button type="submit" disabled={pending || !valid}>
          <PendingLabel pending={pending} busy={pendingLabel} idle={dict.log} />
        </Button>
      </DialogFooter>
    </form>
  );
}
