"use client";

import { useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";
import { logoutAction } from "@/lib/actions/auth";
import { clearOfflineShoppingData } from "@/lib/shopping/offline-cache";
import { clearSharedReceipt } from "@/lib/shopping/shared-receipt";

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
// browser-side unsubscribe fails, the server side still runs — the push
// card ends up stale rather than actively broken, no worse than before
// this existed. `pending` lets every entry point (sidebar, bottom-nav,
// LogoutButton) disable itself while the lookup + sign-out are in flight,
// since this is no longer a plain form submit.
//
// UX-225: a logout that never reaches the server toasts `requestFailed`
// (`errors.requestFailed`) and the page stays, still signed in. The device's
// own cleanup has run by then, so its push subscription and offline shopping
// data are gone. It stays first on purpose: sending the logout sooner makes it
// likelier that a request still in flight sets the session cookie again after
// the logout has deleted it. That cookie is revoked by then and opens nothing
// (BUG-7), but proxy.ts still counts it as signed in, so until the next login
// or page load replaces it, it is best not to bring it back at all.
export function useLogout(requestFailed: string) {
  const [pending, startTransition] = useTransition();

  function logOut() {
    startTransition(async () => {
      const subscription = await getCurrentPushSubscription();
      await subscription?.unsubscribe().catch(() => {});
      // UX-36: the offline shopping copy and tick queue go with the session.
      await clearOfflineShoppingData();
      // GAP-117: so does a shared receipt photo nobody has read yet.
      await clearSharedReceipt();
      try {
        await logoutAction(subscription?.endpoint);
      } catch (error) {
        // Logging out redirects, which arrives here as a rejection too.
        unstable_rethrow(error);
        toast.error(requestFailed);
      }
    });
  }

  return { logOut, pending };
}
