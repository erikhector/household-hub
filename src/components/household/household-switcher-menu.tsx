"use client";

import { useActionState, useState, useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { guardFormAction } from "@/components/shared/guard-form-action";
import { useKeptFormValues } from "@/components/shared/use-kept-form-values";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { createHouseholdAction, switchHouseholdAction } from "@/lib/actions/household";
import type { ActionState } from "@/lib/actions/auth";
import { PendingLabel } from "@/components/ui/pending-label";
import {
  HouseholdSwitcherTrigger,
  type HouseholdOption,
  type SwitcherDictionary,
} from "@/components/household/household-switcher";

// PERF-27: the switcher's popups, loaded on first use. household-switcher.tsx
// keeps the trigger in every page's chunk; this file is the dropdown with
// the household list and the create-household form, which nobody sees until
// they tap the trigger. It renders its own trigger (the same one) because a
// Base UI menu positions itself against the trigger inside its Root, and
// mounts open (`defaultOpen`) when the tap that asked for it was the first.

const initialState: ActionState = {};

// Controlled by its opener (the switcher here, the More menu for a
// single-household user, UX-158): the dropdown item opens it, and it lives outside
// the menu's content because that unmounts as soon as the menu closes.
export function CreateHouseholdDialog({
  dict,
  open,
  setOpen,
}: {
  dict: SwitcherDictionary;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  // UX-183b: an empty name is worded under the field in the page's language
  // (`noValidate`), not by the browser's own bubble.
  const req = useRequiredFields();
  const [state, formAction, pending] = useActionState(
    // UX-220: a dropped connection is an error line, not the crash page, and
    // the name typed survives it (as it does a server-side error).
    guardFormAction(async (prevState: ActionState, formData: FormData) => {
      const result = await createHouseholdAction(prevState, formData);
      if (!result.error) setOpen(false);
      return result;
    }, dict.requestFailed),
    initialState,
  );
  const kept = useKeptFormValues(["name"]);
  const [staleState, setStaleState] = useState<ActionState | null>(null);
  const error = state === staleState ? undefined : state.error;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // The dialog stays mounted while closed, so a message left by an
        // empty submit must not greet the next opening, nor the error and
        // the name kept from a failed one.
        req.clear();
        kept.reset();
        setStaleState(state);
        setOpen(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{dict.createNew}</DialogTitle>
        </DialogHeader>
        <form
          action={formAction}
          onSubmit={(event) => {
            if (!req.check(event, [{ name: "name", id: "new-household-name", message: dict.nameRequired }])) {
              kept.onSubmit(event);
            }
          }}
          onInput={req.onInput}
          noValidate
          className="flex flex-col gap-4"
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="new-household-name">{dict.nameLabel}</Label>
            <Input
              autoComplete="off"
              enterKeyHint="done"
              id="new-household-name"
              name="name"
              required
              maxLength={60}
              defaultValue={kept.values.name}
              aria-invalid={req.messageFor("name") ? true : undefined}
              aria-describedby={req.messageFor("name") ? fieldErrorId("new-household-name") : undefined}
            />
            <FieldError fieldId="new-household-name">{req.messageFor("name")}</FieldError>
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="submit" disabled={pending}>
              <PendingLabel pending={pending} busy={dict.creating} idle={dict.create} />
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function HouseholdSwitcherMenu({
  current,
  households,
  dict,
}: {
  current: HouseholdOption;
  households: HouseholdOption[];
  dict: SwitcherDictionary;
}) {
  const [isPending, startTransition] = useTransition();
  const [createOpen, setCreateOpen] = useState(false);

  // UX-220: a dropped connection toasts and leaves the page as it was,
  // instead of the crash page. A switch that works redirects, which rejects
  // too, so that goes on to the router.
  function handleSwitch(householdId: string) {
    startTransition(async () => {
      try {
        await switchHouseholdAction(householdId);
      } catch (error) {
        unstable_rethrow(error);
        toast.error(dict.requestFailed);
      }
    });
  }

  return (
    <>
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger render={<HouseholdSwitcherTrigger current={current} dict={dict} />} />
        <DropdownMenuContent align="start" className="max-w-[16rem]">
          {households.map((h) => (
            <DropdownMenuItem
              key={h.id}
              className="min-w-0"
              disabled={isPending || h.id === current.id}
              onClick={() => handleSwitch(h.id)}
            >
              <span className="min-w-0 line-clamp-2 break-words sm:line-clamp-1" title={h.name}>
                {h.name}
              </span>
              {h.id === current.id && (
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                  {dict.current}
                </span>
              )}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setCreateOpen(true)}>
            <Plus className="size-4" />
            {dict.createMenuItem}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateHouseholdDialog dict={dict} open={createOpen} setOpen={setCreateOpen} />
    </>
  );
}
