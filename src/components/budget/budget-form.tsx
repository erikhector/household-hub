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
import { toast } from "sonner";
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
 * for a retry. `close` runs once a save has gone through. The state outlives a
 * closed dialog, so call `clearError` when it opens, or the last attempt's
 * error greets the next one.
 *
 * A dialog can be closed while its save is still on its way, and a hanging
 * connection takes many seconds to fail. By then there is no form to show the
 * error in, or a new one that has nothing to do with it, so a failure is
 * toasted instead. A late success leaves a dialog opened since alone.
 */
export function useBudgetFormAction(
  action: (prevState: ActionState, formData: FormData) => Promise<ActionState>,
  { open, close }: { open: boolean; close: () => void },
) {
  const requestFailed = useBudgetRequestFailed();
  // A new object each time the dialog opens, null while it's closed.
  const sheet = useRef<object | null>(null);
  useEffect(() => {
    if (!open) return;
    sheet.current = {};
    return () => {
      sheet.current = null;
    };
  }, [open]);
  const [state, formAction, pending] = useActionState(async (prevState: ActionState, formData: FormData) => {
    const submittedFrom = sheet.current;
    const result = await guardFormAction(action, requestFailed)(prevState, formData);
    if (sheet.current === submittedFrom) {
      if (!result.error) close();
      return result;
    }
    if (!result.error) return result;
    toast.error(result.error);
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
 * not (UX-13). That empties the text fields, and puts a controlled checkbox or
 * radio back to what it was when the dialog opened while its state still says
 * otherwise, so a retry would save another category, or no split. It would
 * also clear a dialog opened again before the first save answered. Cancelling
 * the reset keeps every field. Only for a form whose dialog closes on success,
 * since nothing else empties it.
 */
export function keepFormOnReset(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
}
