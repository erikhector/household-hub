"use client";

import { createContext, useContext, useMemo, useOptimistic, useTransition, type ReactNode } from "react";
import { toast } from "sonner";
import { createBudgetMoneyFormat, type BudgetMoneyFormat } from "@/lib/currency";
import { setHideAmountsAction } from "@/lib/actions/hide-amounts";

type HideAmounts = {
  hidden: boolean;
  /** True until the server has rendered the page the new way. */
  pending: boolean;
  setHidden: (next: boolean) => void;
};

const HideAmountsContext = createContext<HideAmounts | null>(null);

// GAP-97: "Hide amounts" for the client components of both budget pages. The
// page reads the cookie and passes it in, so the first render (the server's)
// is already masked. Switching masks these components at the tap; the action's
// response then brings the server-rendered cards (Insights) in line, and
// `hiddenOnServer` with it. A failed save falls back to what the cookie says.
export function HideAmountsProvider({
  hiddenOnServer,
  saveFailedToast,
  children,
}: {
  hiddenOnServer: boolean;
  saveFailedToast: string;
  children: ReactNode;
}) {
  const [hidden, setOptimisticHidden] = useOptimistic(hiddenOnServer);
  const [pending, startTransition] = useTransition();
  const value = useMemo<HideAmounts>(
    () => ({
      hidden,
      pending,
      setHidden: (next) =>
        startTransition(async () => {
          setOptimisticHidden(next);
          try {
            await setHideAmountsAction(next);
          } catch {
            toast.error(saveFailedToast);
          }
        }),
    }),
    [hidden, pending, setOptimisticHidden, saveFailedToast],
  );
  return <HideAmountsContext.Provider value={value}>{children}</HideAmountsContext.Provider>;
}

// Throws without a provider instead of assuming "shown": a budget component
// put on a new page would otherwise print every figure in full to someone who
// asked for them hidden, and nobody would notice.
export function useHideAmounts(): HideAmounts {
  const value = useContext(HideAmountsContext);
  if (!value) throw new Error("useHideAmounts needs a HideAmountsProvider");
  return value;
}

/** The budget's money formatter with the viewer's choice applied. */
export function useBudgetMoneyFormat(locale: string, currencyCode?: string | null): BudgetMoneyFormat {
  const { hidden } = useHideAmounts();
  return useMemo(() => createBudgetMoneyFormat(locale, currencyCode, hidden), [locale, currencyCode, hidden]);
}
