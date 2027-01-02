"use client";

import { startTransition, useActionState, useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";
import { guardFormAction } from "@/components/shared/guard-form-action";
import type { ActionState } from "@/lib/actions/auth";

/**
 * Which opening of a dialog is on screen: a new object each time it opens,
 * null while it's closed. A hanging connection takes many seconds to fail,
 * and the dialog can be closed (and opened again for something else) before
 * then. Read it when a save goes out and again when it settles; if the two
 * differ, the dialog that sent it is gone.
 */
export function useOpenSession(open: boolean) {
  const session = useRef<object | null>(null);
  useEffect(() => {
    if (!open) return;
    session.current = {};
    return () => {
      session.current = null;
    };
  }, [open]);
  return session;
}

const initialState: ActionState = {};

/**
 * `useActionState` for a form in a dialog (UX-231). A dropped request becomes
 * the form's own error line, so the dialog stays open for a retry, and
 * `onSaved` runs once a save has gone through. If the dialog was closed while
 * the save was on its way, a failure is toasted, since there is no form left
 * to show it in, and a late success leaves a dialog opened since alone.
 *
 * The state outlives a closed dialog, so call `clearError` when it opens, or
 * the last attempt's error greets the next one.
 *
 * The budget dialogs have the same behaviour in useBudgetFormAction (UX-222).
 */
export function useDialogFormAction(
  action: (prevState: ActionState, formData: FormData) => Promise<ActionState>,
  { open, failedMessage, onSaved }: { open: boolean; failedMessage: string; onSaved: () => void },
) {
  const session = useOpenSession(open);
  const [state, formAction, pending] = useActionState(async (prevState: ActionState, formData: FormData) => {
    const submittedFrom = session.current;
    const result = await guardFormAction(action, failedMessage)(prevState, formData);
    if (session.current === submittedFrom) {
      if (!result.error) onSaved();
      return result;
    }
    if (result.error) toast.error(result.error);
    return initialState;
  }, initialState);
  const [staleState, setStaleState] = useState<ActionState | null>(null);
  return {
    state: state === staleState ? initialState : state,
    formAction,
    pending,
    clearError: () => setStaleState(state),
  };
}

/**
 * For "Save & add another" (MAINT-153): call the returned function from the
 * form's "saved" callback with the state updates that empty the form.
 *
 * The save's answer arrives before the page behind the dialog has re-rendered
 * with the new row, and the save buttons stay disabled until it has. Emptied
 * at once, the form looked ready in that gap (about 700 ms on a 4x slower
 * CPU), but Enter does nothing while the submit button is disabled, so a
 * quickly typed next entry wasn't saved. React commits a transition started
 * inside a form action together with the end of its `pending`, so the form
 * now empties in the same commit that enables the buttons. `onReady` runs
 * after that commit, for what isn't state: focus, an uncontrolled field.
 */
export function useNextEntry(onReady: () => void) {
  const [entry, setEntry] = useState(0);
  const ready = useEffectEvent(onReady);
  useEffect(() => {
    if (entry > 0) ready();
  }, [entry]);
  return (emptyForm: () => void) =>
    startTransition(() => {
      emptyForm();
      setEntry((n) => n + 1);
    });
}

/**
 * The error line of a dialog that saves from a click handler rather than a
 * `<form action>` (UX-234), with the same rules as useDialogFormAction: call
 * `attempt` as the save goes out, and its `fail` shows the message in the
 * dialog, or as a toast if that dialog has been closed since. Close the
 * dialog after a save only while `shown()`, so a late one leaves a dialog
 * opened since alone.
 */
export function useDialogError(open: boolean) {
  const session = useOpenSession(open);
  const [state, setState] = useState<ActionState>(initialState);
  return {
    state,
    clear: () => setState(initialState),
    show: (error: string) => setState({ error }),
    attempt: () => {
      const sentFrom = session.current;
      const shown = () => session.current === sentFrom;
      setState(initialState);
      return {
        shown,
        fail: (error: string) => {
          if (shown()) setState({ error });
          else toast.error(error);
        },
      };
    },
  };
}

/** The form's error line, brought into view after each failed attempt: in a
 * long sheet on a phone it can be far from what the user last touched, behind
 * the footer that sticks to the bottom. */
export function DialogFormError({ state }: { state: ActionState }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!state.error) return;
    ref.current?.scrollIntoView({ block: "center" });
    ref.current?.focus();
  }, [state]);
  if (!state.error) return null;
  return (
    <p ref={ref} tabIndex={-1} role="alert" className="text-sm text-destructive outline-none">
      {state.error}
    </p>
  );
}
