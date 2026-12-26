"use client";

import type { ReactNode } from "react";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";

// UX-225: `<form action={serverAction}>` for a Server Component's one-tap
// forms (Home's sample-data offer, the getting-started card's "Skip" and
// "Hide"). Wired straight to the action, a request that never arrives threw
// to the error boundary and replaced the page; here it toasts and the card
// stays as it was. A PendingSubmitButton inside still shows the wait.
export function ToastingActionForm({
  action,
  requestFailed,
  className,
  children,
}: {
  action: () => Promise<void>;
  /** `errors.requestFailed`. */
  requestFailed: string;
  className?: string;
  children: ReactNode;
}) {
  async function submit() {
    await settleOptimisticAction(async () => {
      await action();
      return {};
    }, requestFailed);
  }

  return (
    <form action={submit} className={className}>
      {children}
    </form>
  );
}
