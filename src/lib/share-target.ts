// GAP-67: the Web Share Target (manifest.ts `share_target`). Android Chrome
// and Edge list an installed Squirrel in the share sheet. A share is POSTed to
// /api/share-target (GAP-117: only a POST can carry a photo), and a link or
// text goes on from there to /dashboard/share?text=…&url=…, which is also
// where apps installed with the older GET manifest send theirs directly.
// This maps those params to where the shared thing is pre-filled. It only
// ever returns one of two fixed in-app paths with the shared text as an
// encoded query value, never a path built from the input, so a crafted link
// can't make the handler an open redirect.

export const SHARE_PATH = "/dashboard/share";
// GAP-117: where the manifest POSTs a share. Outside /dashboard on purpose:
// proxy.ts redirects a logged-out /dashboard request to the login page, which
// would drop the POST's body. The service worker answers it when it runs,
// src/app/api/share-target/route.ts when it doesn't. The worker can't import,
// so src/lib/service-worker.js repeats these names and paths.
export const SHARE_POST_PATH = "/api/share-target";
export const SHARE_FILE_FIELD = "receipt";
const RECEIPT_PATH = "/dashboard/shopping-list";
// Set to "lost" when a photo was shared but nothing could keep it, so the
// shopping lists page says to pick it there instead.
export const SHARE_PHOTO_PARAM = "sharedPhoto";
export const SHARE_PHOTO_LOST = "lost";
// Read by the recipe manager and the shopping list, which open their dialog
// with the field filled in and then strip the param.
export const SHARE_URL_PARAM = "importUrl";
export const SHARE_TEXT_PARAM = "pasteText";

// A share is a link or a short list, never a document. The cap keeps a
// pathological GET (and the redirect Location header) well inside server
// header limits. It counts the percent-encoded length, since that is what
// the Location header carries: a non-ASCII character (å, an emoji) encodes
// to 6 to 12 bytes, so a character count alone could overshoot Node's 16KB
// header limit.
const MAX_ENCODED_LENGTH = 4000;

function clean(value: string | null | undefined): string {
  const trimmed = (value ?? "").trim();
  if (encodeURIComponent(trimmed).length <= MAX_ENCODED_LENGTH) return trimmed;
  // Keep whole characters (code points), so a cut never splits a surrogate
  // pair or a percent escape.
  let out = "";
  let size = 0;
  for (const ch of trimmed) {
    size += encodeURIComponent(ch).length;
    if (size > MAX_ENCODED_LENGTH) break;
    out += ch;
  }
  return out;
}

function asHttpUrl(value: string): string | null {
  // A bare link only: anything with whitespace is text, not a URL.
  if (!value || /\s/.test(value)) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Where to send a share, or null when there is nothing usable in it (the
 * caller falls back to the dashboard).
 *
 * - a `url` that is an http(s) link opens the recipe dialog's import field;
 * - Android often puts the link in `text` instead (the page title goes in
 *   `title`), so a `text` that is just one link counts as a url too;
 * - any other `text` opens the shopping list's "Paste a list".
 *
 * `title` is never read: for a list share it is a heading, not an item, and
 * for a page share it adds nothing the link doesn't.
 */
export function resolveShareTarget(params: { text?: string | null; url?: string | null }): string | null {
  const text = clean(params.text);
  const link = asHttpUrl(clean(params.url)) ?? asHttpUrl(text);
  if (link) {
    return `/dashboard/meal-planning?tab=recipes&${SHARE_URL_PARAM}=${encodeURIComponent(link)}`;
  }
  if (text) {
    return `/dashboard/shopping-list?${SHARE_TEXT_PARAM}=${encodeURIComponent(text)}`;
  }
  return null;
}

/**
 * Where a login that came from a share goes: straight to the page the share
 * opens. Redirecting a Server Action to /dashboard/share instead
 * renders that page under the handler's own address, so the page never sees
 * the importUrl / pasteText param and its dialog stays closed (GAP-117). Any
 * other path comes back as it is.
 */
export function skipShareRedirect(path: string): string {
  if (path !== SHARE_PATH && !path.startsWith(`${SHARE_PATH}?`)) return path;
  const params = new URLSearchParams(path.slice(SHARE_PATH.length));
  return resolveShareTarget({ text: params.get("text"), url: params.get("url") }) ?? "/dashboard";
}

/**
 * GAP-117: where the POST route sends a share on, always a page the visitor
 * can log in on the way to. The photo wins if text comes with it. This route
 * can't keep one (no session, and nothing is stored on the server), so it
 * lands on the shopping lists with a message.
 */
export function resolveSharePost(form: FormData): string {
  if (form.getAll(SHARE_FILE_FIELD).some(isPhoto)) {
    return `${RECEIPT_PATH}?${SHARE_PHOTO_PARAM}=${SHARE_PHOTO_LOST}`;
  }
  const query = (["url", "text"] as const).flatMap((name) => {
    const value = form.get(name);
    // Capped here too, not only by the GET it leads to: this is what goes in
    // the Location header.
    const kept = typeof value === "string" ? clean(value) : "";
    return kept ? [`${name}=${encodeURIComponent(kept)}`] : [];
  });
  return query.length > 0 ? `${SHARE_PATH}?${query.join("&")}` : SHARE_PATH;
}

function isPhoto(value: FormDataEntryValue): boolean {
  return typeof value !== "string" && value.size > 0 && value.type.startsWith("image/");
}
