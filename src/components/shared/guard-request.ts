import { unstable_rethrow } from "next/navigation";

/**
 * Runs a Server Action and answers `fallback` when the request itself never
 * makes it (offline, a dropped connection), which rejects the action's
 * promise. Uncaught, that reaches the error boundary and takes the page with
 * it, or leaves a button spinning for good (UX-231).
 *
 * For a caller that shows the failure in its own way: an error line in a
 * dialog, a mark to take off again, a lookup that carries on without an
 * answer. A tap that only needs a toast goes through settleOptimisticAction,
 * and a `<form action>` through guardFormAction.
 *
 * Next's redirect signal (an expired session) is a rejection too, and is
 * re-thrown for the router, as in those two.
 */
export async function guardRequest<T>(request: () => Promise<T>, fallback: NoInfer<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    unstable_rethrow(error);
    return fallback;
  }
}
