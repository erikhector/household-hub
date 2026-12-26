"use client";

import { useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";
import { logoutAction } from "@/lib/actions/auth";
import { clearOfflineShoppingData } from "@/lib/shopping/offline-cache";

// Only the browser's own pushManager knows this device's subscription (see
// push-notifications-card.tsx's identical reasoning) — null here just means
// "nothing to drop": no service worker, no subscription, or no JS, the same
// as logout's behavior before SEC-5.
async function getCurrentPushSubscription(): Promise<PushSubscription | null> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    return (await registration?.pushManager.getSubscription()) ?? null;
  } catch {
    return null;
  }
}

// SEC-5: logging out on a device drops that device's push subscription on
// both sides — the server row (via logoutAction, so no more pushes reach
// it) and the browser's own registration (so push-notifications-card.tsx
// doesn't keep showing "Subscribed" for a row the server no longer has,
// e.g. after logging back in on the same browser). Best-effort: if the
// browser-side unsubscribe fails, the server side has still run — the push
// card ends up stale rather than actively broken, no worse than before
// this existed. `pending` lets every entry point (sidebar, bottom-nav,
// LogoutButton) disable itself while the lookup + sign-out are in flight,
// since this is no longer a plain form submit.
//
// UX-225: a logout that never reaches the server toasts `requestFailed`
// (`errors.requestFailed`) and changes nothing, so this device is only
// cleaned up once the server has answered. Doing it first would leave
// someone who is still signed in without their push notifications and the
// shopping ticks still waiting to sync.
export function useLogout(requestFailed: string) {
  const [pending, startTransition] = useTransition();

  function logOut() {
    startTransition(async () => {
      const subscription = await getCurrentPushSubscription();
      try {
        await logoutAction(subscription?.endpoint);
      } catch (error) {
        try {
          // Logging out redirects, which arrives here as a rejection.
          unstable_rethrow(error);
        } catch (redirect) {
          // UX-36: the offline shopping copy and tick queue go with the
          // session. They go first: clearing them needs no network.
          await clearOfflineShoppingData();
          await subscription?.unsubscribe().catch(() => {});
          throw redirect;
        }
        toast.error(requestFailed);
      }
    });
  }

  return { logOut, pending };
}
