import { normalizeSourceUrl } from "@/lib/recipe-source";

// GAP-113 — finds the web addresses in a note so they can be shown as links
// (src/components/shared/linked-text.tsx). Only text that spells out http://
// or https:// counts: guessing at "ica.se" would also link "ca.2 dl" and the
// like. Each address goes through normalizeSourceUrl, the same check the
// recipe source link gets, so nothing but http(s) can reach an `href`.

/** A run of a note: plain text, or an address with the `href` it opens. */
export type TextPart = { text: string; href: string | null };

// Quotes and angle brackets end an address: people wrap one in them, and a
// real address has them escaped.
const ADDRESS = /\bhttps?:\/\/[^\s<>"“”«»]+/gi;
const TRAILING_PUNCTUATION = ".,;:!?…'’";
const OPENING: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

const count = (text: string, char: string) => text.split(char).length - 1;

/** Drops the sentence's own punctuation from the end of an address. A closing
 * bracket is the sentence's only when the address didn't open it, so
 * "…/wiki/Leek_(vegetable)" keeps its own. */
function trimAddress(address: string): string {
  let end = address.length;
  while (end > 0) {
    const last = address[end - 1];
    const opening = OPENING[last];
    const kept = address.slice(0, end);
    const stray = opening ? count(kept, last) > count(kept, opening) : TRAILING_PUNCTUATION.includes(last);
    if (!stray) break;
    end -= 1;
  }
  return address.slice(0, end);
}

/** Splits text into plain parts and http(s) addresses, in order. Joining the
 * parts' `text` gives back exactly what was typed, line breaks included. */
export function splitLinks(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let plainFrom = 0;
  for (const match of text.matchAll(ADDRESS)) {
    const address = trimAddress(match[0]);
    const href = normalizeSourceUrl(address);
    if (!href) continue;
    if (match.index > plainFrom) parts.push({ text: text.slice(plainFrom, match.index), href: null });
    parts.push({ text: address, href });
    plainFrom = match.index + address.length;
  }
  if (plainFrom < text.length) parts.push({ text: text.slice(plainFrom), href: null });
  return parts;
}
