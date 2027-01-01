"use client";

import { unstable_rethrow } from "next/navigation";
import { clearOfflineShoppingData } from "@/lib/shopping/offline-cache";
import { clearSharedReceipt } from "@/lib/shopping/shared-receipt";

/** What goes from this device with the session, so the next person to log in
 * here finds none of it: the offline shopping copy and tick queue (UX-36) and
 * a shared receipt photo nobody has read yet (GAP-117). */
export async function clearSignedOutData() {
  await clearOfflineShoppingData();
  await clearSharedReceipt();
}

/**
 * For an action that signs the user out as its last step (changing the
 * password, deleting the account), where only the server knows whether it
 * will. It then redirects, which arrives here as a rejection, so the data
 * goes at that point and the redirect carries on to the router. A wrong
 * password or a request that never arrives clears nothing.
 */
export function clearingOnSignOut<A extends unknown[], R>(
  action: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await action(...args);
    } catch (error) {
      try {
        unstable_rethrow(error);
      } catch (redirect) {
        await clearSignedOutData();
        throw redirect;
      }
      throw error;
    }
  };
}
