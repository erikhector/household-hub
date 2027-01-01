// Registered from src/components/pwa/service-worker-registration.tsx (every
// page, via the root layout) and also from
// src/components/profile/push-notifications-card.tsx (for the push-
// subscription flow specifically — registration is idempotent, so both
// calls resolve to the same registration) via
// `new URL('../../lib/service-worker.js', import.meta.url)` — Next bundles
// this as a hashed, same-origin static asset, so it already gets immutable
// caching and cache-busting on every build without any next.config.ts
// header changes.
//
// Payloads are sent by sendPushToHousehold (src/lib/push.ts) as
// `{ title, body, url }` — `url` is where notificationclick below should
// take the user (mirrors notificationHref() in
// src/components/notifications/notification-bell.tsx).
self.addEventListener("push", (event) => {
  if (!event.data) return;

  const { title, body, url } = event.data.json();
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: "/icon.png",
      // Monochrome white-on-transparent (public/badge.png): Android tints
      // badge pixels, so the full-colour app icon would render as a blob.
      badge: "/badge.png",
      data: { url: url || "/dashboard" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data.url;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      // A tap raises the tab the user already has open instead of spawning
      // a new one per notification.
      const open = clientList.find((client) => "focus" in client);
      if (!open) return self.clients.openWindow(url);
      const target = new URL(url, self.location.origin);
      // An empty client URL (a tab still on its initial blank page) would
      // throw in new URL() — fall back to our own origin, which matches a
      // same-origin target and just raises the tab otherwise.
      if (new URL(open.url || self.location.origin).origin === target.origin && "navigate" in open) {
        // navigate() can resolve null (the navigation went elsewhere) —
        // focus the original tab either way.
        return open.navigate(target.href).then((client) => (client ?? open).focus());
      }
      return open.focus();
    }),
  );
});

// --- Minimal offline fallback -----------------------------------------------
//
// docs/archive/UX_AUDIT_IMPLEMENTATION_PLAN.md's G3: installing Squirrel via the browser's
// native "Install app" prompt implies some baseline resilience, but until
// now this service worker did nothing but push — no `fetch` handler at all,
// so a page load with no network just hit the browser's own generic offline
// error. Real offline support (caching and serving actual inventory/budget/
// meal-planning data while offline) is a much bigger lift than fits here —
// this app's pages are server-rendered per-request against a live Postgres
// database behind auth, so meaningfully "working offline" would mean an
// entire local-data-sync layer, not a service worker change. What's in
// scope-sized reach instead: never show the browser's bare connection-error
// page for a full page load. Full-page navigations get that fallback; the
// only other things the worker touches are `/_next/static/*` (see "Hashed
// static assets" below), since UX-36 a copy of the last shopping list
// page opened (see "Shopping list pages" below), and since GAP-117 what the
// phone's share sheet POSTs (see "Shares" below). RSC data fetches, API routes and server actions
// pass straight through untouched, network-only.
const OFFLINE_CACHE_NAME = "squirrel-offline-v1";
const OFFLINE_CACHE_URL = "/~offline-fallback";

// No i18n dictionary access from a service worker (no cookies/session to
// read locale from) — a request's own Accept-Language header is the only
// signal available, so this picks between two hardcoded strings rather than
// pulling in src/lib/i18n. Kept deliberately tiny/inline: this is a last-
// resort fallback, not a real page.
function offlineHtml(preferSwedish) {
  const text = preferSwedish
    ? { title: "Du är offline", body: "Squirrel behöver internet. Återanslut och försök igen." }
    : { title: "You're offline", body: "Squirrel needs an internet connection. Reconnect and try again." };
  return `<!doctype html><html lang="${preferSwedish ? "sv" : "en"}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${text.title}</title><body style="display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;background:#0a0a0a;color:#fafafa;font-family:system-ui,sans-serif;text-align:center"><div><h1 style="font-size:1.25rem;margin:0 0 8px">${text.title}</h1><p style="margin:0;opacity:0.7">${text.body}</p></div></body></html>`;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(OFFLINE_CACHE_NAME).then((cache) =>
      Promise.all([
        cache.put(OFFLINE_CACHE_URL, new Response(offlineHtml(false), { headers: { "Content-Type": "text/html" } })),
        cache.put(
          `${OFFLINE_CACHE_URL}-sv`,
          new Response(offlineHtml(true), { headers: { "Content-Type": "text/html" } }),
        ),
      ]),
    ),
  );
  // Takes over immediately rather than waiting for every open tab of the
  // previous version to close — this worker precaches no app shell, and the
  // static cache below is keyed by content-hashed URLs that never go stale,
  // so unlike a typical precache worker there's no old page a new worker
  // version could leave inconsistent.
  self.skipWaiting();
});

// --- Hashed static assets (PERF-28) -------------------------------------------
//
// An installed app's cold launch used to re-download every JS/CSS chunk
// (~325 KB gz) whenever the OS had evicted the HTTP cache, which iOS does
// aggressively. Next names everything under /_next/static/ by content hash,
// so a cached copy can never be stale and a cache-first lookup is always
// safe. Pages, RSC payloads, API routes and Server Actions are NOT cached
// here, which keeps the "no app shell" reasoning above intact: the HTML
// always comes from the network, only the files it points at come from disk.
//
// There's no list of "files the current build references" to prune against
// (no precache manifest, on purpose), so the cache is capped by entry count
// instead: when it grows past STATIC_CACHE_MAX the oldest entries (cache
// keys come back in insertion order) are dropped. The cap is a few builds'
// worth of chunks, so a release that changes most chunks still leaves room
// for the next one without evicting what the current page needs.
const STATIC_CACHE_NAME = "squirrel-static-v1";
const STATIC_CACHE_MAX = 400;
const STATIC_PATH_PREFIX = "/_next/static/";

// Production only. `next dev` chunk names are NOT content hashes (e.g.
// `polyfill-nomodule.js`, and Turbopack's `src_<hash>._.js` names survive
// edits), so cache-first there would serve a developer stale code. The page
// tells the worker which kind of build it is running (the `static-cache`
// message from service-worker-registration.tsx, sent on every load from
// `process.env.NODE_ENV`). The registration URL can't carry the flag: Next
// only gives the worker root scope when `register(new URL(...))` is passed
// untouched, so a query string or a helper around it breaks scope "/".
// The answer is persisted, because the worker is restarted for a cold launch
// and must know before the page's first chunk request; it defaults to off.
const STATIC_FLAG_URL = "/~static-cache-enabled";
let staticCacheEnabled;

async function isStaticCacheEnabled() {
  if (staticCacheEnabled === undefined) {
    const cache = await caches.open(OFFLINE_CACHE_NAME);
    staticCacheEnabled = Boolean(await cache.match(STATIC_FLAG_URL));
  }
  return staticCacheEnabled;
}

self.addEventListener("message", (event) => {
  if (!event.data || event.data.type !== "static-cache") return;
  const enabled = event.data.enabled === true;
  staticCacheEnabled = enabled;
  event.waitUntil(
    caches
      .open(OFFLINE_CACHE_NAME)
      .then((cache) => (enabled ? cache.put(STATIC_FLAG_URL, new Response("1")) : cache.delete(STATIC_FLAG_URL))),
  );
});

async function handleStatic(event) {
  return (await isStaticCacheEnabled()) ? cacheFirstStatic(event) : fetch(event.request);
}

async function trimStaticCache() {
  const cache = await caches.open(STATIC_CACHE_NAME);
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - STATIC_CACHE_MAX)).map((key) => cache.delete(key)));
}

async function cacheFirstStatic(event) {
  const cache = await caches.open(STATIC_CACHE_NAME);
  const hit = await cache.match(event.request);
  if (hit) return hit;
  const response = await fetch(event.request);
  // Only a complete, successful, same-origin response is worth keeping: a
  // 404 or an opaque cross-origin one cached under a hashed name would be
  // served forever.
  if (response.status === 200 && response.type === "basic") {
    event.waitUntil(cache.put(event.request, response.clone()).then(trimStaticCache));
  }
  return response;
}

// --- Shopping list pages (UX-36) -----------------------------------------------
//
// The one authenticated page kept for offline reads: the shopping list the
// person last opened (`/dashboard/shopping-list/<id>`, which also carries
// shopping mode), so it still opens in a store's dead zone. Everything else
// stays network-only: other pages, RSC fetches, API routes, Server Actions,
// auth and money. Network first, so a connection always gets the live list
// and the copy is only what a failed request falls back to. Ticks made while
// offline are queued by the page itself (src/lib/shopping/offline-tick-queue.ts),
// not by this worker.
//
// The copy is private household data, so it's wiped on logout
// (src/lib/shopping/offline-cache.ts deletes this cache by name) and it's
// listed in src/lib/cookie-inventory.ts. Keep the name in sync with
// SHOPPING_LIST_CACHE_NAME there. Only the few most recent lists are kept.
const SHOPPING_CACHE_NAME = "squirrel-shopping-list-v1";
const SHOPPING_CACHE_MAX = 5;
const SHOPPING_PATH = /^\/dashboard\/shopping-list\/[^/]+\/?$/;

// Keyed by path alone, so `?putAway=1` and other query strings share a copy.
function shoppingCacheKey(url) {
  return new Request(`${url.origin}${url.pathname.replace(/\/$/, "")}`);
}

async function networkFirstShoppingList(event, url) {
  const key = shoppingCacheKey(url);
  try {
    const response = await fetch(event.request);
    // Only a real page: a redirect (an expired session bouncing to /login)
    // or an error must never overwrite the copy.
    if (response.status === 200 && !response.redirected && response.type === "basic") {
      const copy = response.clone();
      event.waitUntil(
        caches.open(SHOPPING_CACHE_NAME).then(async (cache) => {
          await cache.delete(key);
          await cache.put(key, copy);
          const keys = await cache.keys();
          await Promise.all(keys.slice(0, Math.max(0, keys.length - SHOPPING_CACHE_MAX)).map((old) => cache.delete(old)));
        }),
      );
    }
    return response;
  } catch (error) {
    const cache = await caches.open(SHOPPING_CACHE_NAME);
    const cached = await cache.match(key, { ignoreVary: true });
    if (cached) return cached;
    throw error;
  }
}

// --- Shares from other apps (GAP-117) ------------------------------------------
//
// The manifest's `share_target` POSTs a shared link, text or receipt photo to
// SHARE_POST_PATH. Answered here so a photo never has to leave the phone: it
// waits in this worker's cache until the shopping lists page shows it in the
// receipt dialog, and only the user's tap there sends it to be read. That
// also carries it through a login. The page deletes it once it's read or
// dismissed, and logout does too (src/lib/shopping/shared-receipt.ts).
//
// Keep the names in sync with src/lib/share-target.ts, shared-receipt.ts and
// SHARED_RECEIPT_CACHE_NAME in src/lib/cookie-inventory.ts (which lists the
// cache on the privacy page). service-worker.test.ts checks that this and the
// route handler, which answers when no worker runs, send a link or text to the
// same place.
const SHARE_POST_PATH = "/api/share-target";
const SHARE_PATH = "/dashboard/share";
const SHARE_FILE_FIELD = "receipt";
const SHARE_MAX_ENCODED_LENGTH = 4000;
const RECEIPT_PATH = "/dashboard/shopping-list";
const SHARED_RECEIPT_CACHE_NAME = "squirrel-shared-receipt-v1";
const SHARED_RECEIPT_URL = "/~shared-receipt";

// Whole characters up to the cap, so the redirect stays inside header limits.
function capShared(value) {
  let out = "";
  let size = 0;
  for (const ch of typeof value === "string" ? value.trim() : "") {
    size += encodeURIComponent(ch).length;
    if (size > SHARE_MAX_ENCODED_LENGTH) break;
    out += ch;
  }
  return out;
}

async function shareDestination(request) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return SHARE_PATH;
  }
  const photo = form
    .getAll(SHARE_FILE_FIELD)
    .find((value) => typeof value !== "string" && value.size > 0 && value.type.startsWith("image/"));
  if (photo) {
    try {
      const cache = await caches.open(SHARED_RECEIPT_CACHE_NAME);
      await cache.put(SHARED_RECEIPT_URL, new Response(photo, { headers: { "Content-Type": photo.type } }));
      return RECEIPT_PATH;
    } catch {
      // No room on the device: the page asks for the photo instead.
      return `${RECEIPT_PATH}?sharedPhoto=lost`;
    }
  }
  const query = ["url", "text"].flatMap((name) => {
    const value = capShared(form.get(name));
    return value ? [`${name}=${encodeURIComponent(value)}`] : [];
  });
  return query.length > 0 ? `${SHARE_PATH}?${query.join("&")}` : SHARE_PATH;
}

async function handleShare(request) {
  // 303: the browser follows with a GET, never a second POST.
  return Response.redirect(new URL(await shareDestination(request), self.location.origin).href, 303);
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      // Drop static caches left behind by an older version of this worker
      // that used a different name (a bump of STATIC_CACHE_NAME).
      caches
        .keys()
        .then((names) =>
          Promise.all(
            names
              .filter((name) => name.startsWith("squirrel-static-") && name !== STATIC_CACHE_NAME)
              .map((name) => caches.delete(name)),
          ),
        ),
    ]),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method === "GET" && !request.headers.has("range")) {
    const url = new URL(request.url);
    if (url.origin === self.location.origin && url.pathname.startsWith(STATIC_PATH_PREFIX)) {
      event.respondWith(handleStatic(event));
      return;
    }
  }

  if (request.method === "POST") {
    const url = new URL(request.url);
    if (url.origin === self.location.origin && url.pathname === SHARE_POST_PATH) {
      event.respondWith(handleShare(request));
      return;
    }
  }

  if (event.request.mode !== "navigate") return;

  const navigateUrl = new URL(event.request.url);
  const isShoppingList =
    event.request.method === "GET" &&
    navigateUrl.origin === self.location.origin &&
    SHOPPING_PATH.test(navigateUrl.pathname);

  event.respondWith(
    (isShoppingList ? networkFirstShoppingList(event, navigateUrl) : fetch(event.request)).catch(async () => {
      const preferSwedish = (event.request.headers.get("Accept-Language") || "").toLowerCase().startsWith("sv");
      const cached = await caches.match(preferSwedish ? `${OFFLINE_CACHE_URL}-sv` : OFFLINE_CACHE_URL);
      return cached || Response.error();
    }),
  );
});
