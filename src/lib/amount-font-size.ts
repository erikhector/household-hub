// A money figure that shrinks to fit its box on one line. `break-words` alone
// splits it mid-word ("k" / "r" on two lines): Intl puts no-break spaces
// inside the figure, so it has nowhere better to wrap. Instead the size is
// the box's width (100cqi, so an ancestor must be an `@container`) shared by
// the figure's characters, about 0.55em each in our bold faces with tabular
// digits. Only a figure too long even at `min` still wraps, as a last resort,
// rather than overflowing.
export function amountFontSize(amount: string, { min, max }: { min: string; max: string }): string {
  return `clamp(${min}, calc(100cqi / ${(amount.length * 0.55).toFixed(2)}), ${max})`;
}
