"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { settleOptimisticAction } from "@/components/shared/settle-optimistic-action";
import { setLocaleAction } from "@/lib/actions/locale";
import type { Locale } from "@/lib/i18n/locales";

/** `requestFailed` is `errors.requestFailed`, toasted when the change never
 * arrives (UX-225); the page stays, in the language it was in. */
export function useLocaleToggle(locale: Locale, requestFailed: string) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const next: Locale = locale === "en" ? "sv" : "en";

  // An async transition, so `isPending` lasts until the refreshed page (in
  // the new language) has arrived, not just until the request is sent; the
  // footer button shows the wait with it (DESIGN.md M5).
  function toggle() {
    startTransition(async () => {
      const saved = await settleOptimisticAction(async () => {
        await setLocaleAction(next);
        return {};
      }, requestFailed);
      if (saved) router.refresh();
    });
  }

  return { next, toggle, isPending };
}
