import { Fragment } from "react";
import { format } from "@/lib/i18n/format";
import { splitLinks } from "@/lib/linked-text";

/**
 * GAP-113: a note's text with its http(s) addresses as links that open in a
 * new tab. Used on the notes board, a recipe's notes and Cook mode, so an
 * address looks and behaves the same in all three. It renders only text nodes
 * and `<a>`s (no HTML strings) and never fetches the page. The parent keeps
 * the line breaks (`whitespace-pre-*`) and wraps a long address
 * (`break-words`).
 *
 * Not for text inside a button or a tappable row (a shopping line's note):
 * a link there would take the tap meant for the row.
 */
export function LinkedText({
  text,
  linkLabel,
}: {
  text: string;
  /** The link's accessible name, with `{address}` in it. */
  linkLabel: string;
}) {
  return splitLinks(text).map((part, index) =>
    part.href ? (
      // Running text, so exempt from the 44px rule (M3). The attribute says
      // so to expectTouchTargets when a note is nothing but an address.
      <a
        key={index}
        href={part.href}
        target="_blank"
        rel="noopener noreferrer"
        data-running-text
        aria-label={format(linkLabel, { address: part.text })}
        className="underline underline-offset-4"
      >
        {part.text}
      </a>
    ) : (
      <Fragment key={index}>{part.text}</Fragment>
    ),
  );
}
