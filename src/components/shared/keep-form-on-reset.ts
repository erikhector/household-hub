import type { FormEvent } from "react";

/**
 * A form's `onReset`. React resets a form once its action settles, failed or
 * not (UX-13). That empties the text fields, and puts a controlled checkbox or
 * radio back to what it was when the dialog opened while its state still says
 * otherwise, so a retry would save another category, or no split. It would
 * also clear a dialog opened again before the first save answered. Cancelling
 * the reset keeps every field. Only for a form whose dialog closes on success,
 * or that empties its own fields then (the Add transaction sheet's "Save & add
 * another"), since nothing else does.
 */
export function keepFormOnReset(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
}
