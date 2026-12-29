"use client";

import { useActionState, useEffect, useRef, useState } from "react";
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
