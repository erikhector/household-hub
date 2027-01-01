"use client";

import { SHARED_RECEIPT_CACHE_NAME } from "@/lib/cookie-inventory";

// GAP-117: a receipt photo shared from another app, kept on this device by the
// service worker (src/lib/service-worker.js, "Shares from other apps", which
// repeats this key) until the receipt dialog has read it or it's dismissed.
const SHARED_RECEIPT_URL = "/~shared-receipt";

export async function readSharedReceipt(): Promise<File | null> {
  try {
    // `cacheName` rather than caches.open(), which would create an empty
    // cache on every visit.
    const response = await caches.match(SHARED_RECEIPT_URL, { cacheName: SHARED_RECEIPT_CACHE_NAME });
    if (!response) return null;
    const photo = await response.blob();
    return new File([photo], "receipt", { type: photo.type });
  } catch {
    // No Cache Storage (older browsers, private windows): nothing was kept.
    return null;
  }
}

export async function clearSharedReceipt() {
  try {
    await caches.delete(SHARED_RECEIPT_CACHE_NAME);
  } catch {
    // As above: nothing to clear.
  }
}
