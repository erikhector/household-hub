// Pure helpers for the split dialogs' share inputs: computes the
// even-split amounts (in whole cents, so they always sum exactly to
// the total — no floating-point drift like a naive `amount / n`), used both
// when the split section is first enabled and by its "Split evenly" reset
// button. See REQUIREMENTS.md's "Household expense splitting" subsection.

import { parseMoney } from "@/lib/decimal-input";

/**
 * Splits `totalAmount` into `memberCount` amounts that sum exactly to it,
 * as evenly as possible — any leftover cent(s) from rounding go to the
 * first members in the list (e.g. splitting 10 three ways gives
 * `[3.34, 3.33, 3.33]`, matching how Splitwise-style apps resolve the
 * remainder rather than silently losing/gaining a cent).
 */
export function evenSplitAmounts(totalAmount: number, memberCount: number): number[] {
  if (memberCount <= 0 || !Number.isFinite(totalAmount)) return [];

  const totalCents = Math.round(totalAmount * 100);
  const base = Math.floor(totalCents / memberCount);
  const remainder = totalCents - base * memberCount;

  return Array.from({ length: memberCount }, (_, i) => (base + (i < remainder ? 1 : 0)) / 100);
}

/**
 * GAP-93: splits `totalAmount` by whole-percent weights (the household's
 * saved default split, 60/40 say), in whole cents like evenSplitAmounts so
 * the shares always sum exactly to the total. Each share is the weight's
 * part of the total truncated to the cent, and the last member with a
 * non-zero weight takes whatever cents are left, so a 0 % member never ends
 * up owing a stray cent. Weights are read relative to their own sum, so a
 * set that doesn't add up to 100 still splits the whole bill. With no
 * positive weight at all there is nothing to go on, so it falls back to an
 * even split rather than putting the whole bill on nobody.
 */
export function weightedSplitAmounts(totalAmount: number, weights: number[]): number[] {
  if (weights.length === 0 || !Number.isFinite(totalAmount)) return [];

  const clean = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const weightSum = clean.reduce((sum, w) => sum + w, 0);
  if (weightSum <= 0) return evenSplitAmounts(totalAmount, weights.length);

  const totalCents = Math.round(totalAmount * 100);
  const last = clean.reduce((found, w, i) => (w > 0 ? i : found), -1);
  const cents = clean.map((w, i) => (i === last ? 0 : Math.trunc((totalCents * w) / weightSum)));
  cents[last] = totalCents - cents.reduce((sum, c) => sum + c, 0);
  return cents.map((c) => c / 100);
}

/** A member as the split dialogs see it: `defaultSplitWeight` is
 * HouseholdMember.defaultSplitWeight (null or missing: no default saved). */
export type SplitSeedMember = { id: string; defaultSplitWeight?: number | null };

/** Whether the household has a saved default split (GAP-93): any member
 * with a weight. Members still at null then count as 0 %. */
export function hasDefaultSplit(members: SplitSeedMember[]): boolean {
  return members.some((m) => m.defaultSplitWeight != null);
}

/** Which split a new split's shares start from and follow: the household's
 * saved default (an even split when there is none), or an even split the
 * user asked for with "Split evenly". */
export type SplitSeed = "default" | "even";

/**
 * The shares a new split starts from, keyed by member id and formatted for
 * the share inputs: the household's default split when one is saved and
 * `seed` is "default", otherwise an even split. Every dialog that starts a
 * split seeds it from here (GAP-93), so a 60/40 household never retypes its
 * shares; a saved split (editing, a template's) never goes through it.
 */
export function seedShares(
  totalAmount: number,
  members: SplitSeedMember[],
  seed: SplitSeed = "default",
): Record<string, string> {
  const amounts =
    seed === "default" && hasDefaultSplit(members)
      ? weightedSplitAmounts(totalAmount, members.map((m) => m.defaultSplitWeight ?? 0))
      : evenSplitAmounts(totalAmount, members.length);
  return Object.fromEntries(members.map((m, i) => [m.id, (amounts[i] ?? 0).toFixed(2)]));
}

/** One member's row of a saved split (a transaction's, a recurring item's
 * or a planned bill's). `amountPaid` is optional: only a transaction's
 * split records payments. */
export type SavedSplitRow = { householdMemberId: string; amountOwed: number; amountPaid?: number };

// A saved split's column keyed by member id and formatted for the inputs.
// A member the split doesn't name (one who joined after it was saved) gets
// 0.00, so the editor has a row for everyone in the household.
function savedColumn(
  splits: SavedSplitRow[],
  members: { id: string }[],
  pick: (s: SavedSplitRow) => number | undefined,
): Record<string, string> {
  const byMember = new Map(splits.map((s) => [s.householdMemberId, pick(s) ?? 0]));
  return Object.fromEntries(members.map((m) => [m.id, (byMember.get(m.id) ?? 0).toFixed(2)]));
}

/**
 * The shares a split dialog opens with (MAINT-132: one definition for the
 * transaction, recurring-item and planned-bill dialogs). A saved split wins,
 * so editing shows what was saved; with none (undefined or empty) the
 * shares start from seedShares, the household's default split or an even
 * one, of `totalAmount`.
 */
export function savedOrSeededShares(
  splits: SavedSplitRow[] | undefined,
  totalAmount: number,
  members: SplitSeedMember[],
): Record<string, string> {
  if (splits && splits.length > 0) return savedColumn(splits, members, (s) => s.amountOwed);
  return seedShares(totalAmount, members);
}

/**
 * Who has paid what when the transaction dialog opens, the "Paid" column's
 * counterpart to savedOrSeededShares. A saved split keeps its payments; a
 * new one defaults to the signed-in member having paid the whole `amount`
 * (the raw amount input, passed through as typed, "0" while it's empty),
 * the same default the old single "Paid by" select had, and the user lowers
 * it (or adds another member's payment) when the bill was paid partly.
 */
export function savedOrDefaultPaid(
  splits: SavedSplitRow[] | undefined,
  amount: string,
  members: { id: string }[],
  currentMemberId: string,
): Record<string, string> {
  if (splits && splits.length > 0) return savedColumn(splits, members, (s) => s.amountPaid);
  return Object.fromEntries(members.map((m) => [m.id, m.id === currentMemberId ? amount || "0" : "0"]));
}

// Same tolerance the actions use (SPLIT_SUM_TOLERANCE in
// src/app/dashboard/budget/transaction-actions.ts) — floating-point noise, not a real
// mismatch.
const TOLERANCE = 0.01;

/**
 * What's left of the bill to split once the shares typed so far are taken
 * out, so the dialogs can say "176 of 476 left to split" as the user types
 * instead of only that the shares don't add up. Positive while there's
 * still some to assign, negative when the shares add up to more than the
 * bill. Summed in whole cents, like evenSplitAmounts, so 0.1 + 0.2 of a
 * 0.3 bill leaves exactly 0 rather than floating-point dust. That makes
 * it exact, so the dialogs treat any non-zero remainder as a mismatch: a
 * cent stricter than the server's 0.01 float tolerance, so a split the
 * dialog lets through is never one the server turns down, and a stray
 * cent is shown rather than hidden. Unparseable inputs count as 0, like
 * the rest of the form's live totals.
 */
export function shareRemainder(amount: string, shares: Record<string, string>): number {
  const toCents = (v: string) => Math.round((parseMoney(v) || 0) * 100);
  const shareCents = Object.values(shares).reduce((sum, v) => sum + toCents(v), 0);
  return (toCents(amount) - shareCents) / 100;
}

export type SplitFormCheck = {
  shareTotal: number;
  paidTotal: number;
  /** See shareRemainder: what's still to split (negative: over-split). */
  shareRemainder: number;
  /** The shares don't add up to the bill. */
  shareMismatch: boolean;
  /** More has been paid than the bill is for. */
  overpaid: boolean;
  /** What's still unpaid on the bill (0 when fully paid or overpaid). */
  leftDue: number;
};

/**
 * Live validation for the split editor's share and "paid" columns — the
 * same two rules the server re-checks (shares sum to the amount, payments
 * don't exceed it), so the dialog can warn and disable submit before a
 * round trip. Inputs are the raw strings from the decimal inputs ("12,5"
 * or "12.5", read by parseMoney); anything unparseable counts as 0, like the rest of the form's live totals.
 */
export function checkSplitForm(
  amount: string,
  shares: Record<string, string>,
  paid: Record<string, string>,
): SplitFormCheck {
  const total = parseMoney(amount) || 0;
  const shareTotal = Object.values(shares).reduce((sum, v) => sum + (parseMoney(v) || 0), 0);
  const paidTotal = Object.values(paid).reduce((sum, v) => sum + (parseMoney(v) || 0), 0);
  const remainder = shareRemainder(amount, shares);
  return {
    shareTotal,
    paidTotal,
    shareRemainder: remainder,
    shareMismatch: remainder !== 0,
    overpaid: paidTotal - total > TOLERANCE,
    leftDue: total - paidTotal > TOLERANCE ? total - paidTotal : 0,
  };
}
