"use client";

import {
  createContext,
  useActionState,
  useContext,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { guardFormAction } from "@/components/shared/guard-form-action";
import type { ActionState } from "@/lib/actions/auth";

const RequestFailedContext = createContext<string | null>(null);

// UX-222: what both budget pages say when a save never reaches the server
// (`errors.requestFailed`). Set once per page, as ConfirmDialogFailedMessage
// is per layout, since the forms and click actions that need it sit under two
// dictionaries and several levels of props.
export function BudgetRequestFailedMessage({ message, children }: { message: string; children: ReactNode }) {
  return <RequestFailedContext.Provider value={message}>{children}</RequestFailedContext.Provider>;
}

// Throws without a provider, like useHideAmounts: a budget component put on a
// new page would otherwise fail with an empty toast.
export function useBudgetRequestFailed(): string {
  const message = useContext(RequestFailedContext);
  if (message === null) throw new Error("useBudgetRequestFailed needs a BudgetRequestFailedMessage");
  return message;
}

const initialState: ActionState = {};

/**
 * `useActionState` for a budget dialog's form (UX-222). A dropped connection
 * becomes an error state instead of the crash page, so the dialog stays open
 * for a retry. The state outlives a closed dialog, so call `clearError` when
 * it opens, or the last attempt's error greets the next one.
 */
export function useBudgetFormAction(
  action: (prevState: ActionState, formData: FormData) => Promise<ActionState>,
) {
  const requestFailed = useBudgetRequestFailed();
  const [state, formAction, pending] = useActionState(guardFormAction(action, requestFailed), initialState);
  const [staleState, setStaleState] = useState<ActionState | null>(null);
  return {
    state: state === staleState ? initialState : state,
    formAction,
    pending,
    clearError: () => setStaleState(state),
  };
}

/** The form's error line, brought into view after each failed attempt: on a
 * phone it can be far from what the user last touched, behind the sticky
 * Save button (as in the task sheet, UX-220). */
export function BudgetFormError({ state }: { state: ActionState }) {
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

/**
 * A form's `onReset`. React resets a form once its action settles, failed or
 * not (UX-13). useKeptFormValues gets text fields through that, but a
 * controlled checkbox or radio goes back to what it was when the dialog
 * opened while its state still says otherwise, so a retry would save another
 * category, or no split. Cancelling the reset keeps every field. Only for a
 * form whose dialog closes on success, since nothing else empties it.
 */
export function keepFormOnReset(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
}
