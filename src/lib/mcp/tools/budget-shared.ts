import { z } from "zod";
import { dayKey } from "@/lib/mcp/context";

// MCP-6: what the household budget tools (budget.ts) and the personal budget
// tools (personal-budget.ts) have in common. Both budgets' Server Actions
// read the same form fields, so the tools build those forms the same way.

export const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const categoryType = z.enum(["INCOME", "EXPENSE", "SAVINGS"]);
export const frequency = z.enum(["WEEKLY", "MONTHLY", "YEARLY"]);
const money = z.number().positive();

/** A category's optional settings, as create and update tools take them.
 * null clears a setting on update. */
export const categorySettings = {
  monthlyLimit: money
    .nullable()
    .optional()
    .describe("Monthly spending limit (EXPENSE categories); null removes it."),
  rolloverEnabled: z
    .boolean()
    .optional()
    .describe("Carry what's left of the limit into the next month. Kept only with a limit."),
  goalAmount: money.nullable().optional().describe("Savings goal (SAVINGS categories); null removes it."),
  goalDate: dateKey.nullable().optional().describe("Target date for the savings goal; null removes it."),
};

type StoredCategory = {
  name: string;
  monthlyLimit: number | null;
  rolloverEnabled: boolean;
  goalAmount: number | null;
  goalDate: Date | null;
};

type CategoryPatch = {
  name?: string;
  monthlyLimit?: number | null;
  rolloverEnabled?: boolean;
  goalAmount?: number | null;
  goalDate?: string | null;
};

/** The category form's fields: the stored category with the assistant's
 * changes on top, since the update actions replace every field (an empty
 * limit field removes the limit). Which settings a type keeps is still the
 * action's call. */
export function categoryFormValues(stored: StoredCategory, patch: CategoryPatch): Record<string, unknown> {
  const pick = <K extends keyof CategoryPatch>(key: K, current: CategoryPatch[K]) =>
    patch[key] === undefined ? current : patch[key];
  return {
    name: pick("name", stored.name),
    monthlyLimit: pick("monthlyLimit", stored.monthlyLimit) ?? "",
    rolloverEnabled: pick("rolloverEnabled", stored.rolloverEnabled),
    goalAmount: pick("goalAmount", stored.goalAmount) ?? "",
    goalDate: pick("goalDate", dayKey(stored.goalDate)) ?? "",
  };
}

/** Fields of a new category, for the create actions' form. */
export function newCategoryFormValues(input: { name: string; type: string } & CategoryPatch): Record<string, unknown> {
  return {
    name: input.name,
    type: input.type,
    monthlyLimit: input.monthlyLimit ?? undefined,
    rolloverEnabled: input.rolloverEnabled,
    goalAmount: input.goalAmount ?? undefined,
    goalDate: input.goalDate ?? undefined,
  };
}

/** A household split by share: who owes how much of the amount. */
export const shareSplit = z
  .array(z.object({ memberId: z.string(), share: z.number().min(0) }))
  .describe("Split between household members (memberId from get_household); the shares must add up to the amount.");

/** A transaction's split: each member's share and what they paid of it. */
export const paidSplit = z
  .array(z.object({ memberId: z.string(), share: z.number().min(0), paid: z.number().min(0).optional() }))
  .describe(
    "Split between household members (memberId from get_household): each one's share, which must add up to the amount, and what they paid towards it (0 when left out).",
  );

/** The repeated split fields the household forms read (`getAll`, aligned
 * by index). An empty or missing split leaves splitting off. */
export function splitFormValues(
  splits: { memberId: string; share: number; paid?: number }[] | null | undefined,
  { withPaid }: { withPaid: boolean },
): Record<string, unknown> {
  if (!splits || splits.length === 0) return {};
  return {
    splitEnabled: true,
    splitMemberId: splits.map((s) => s.memberId),
    splitAmount: splits.map((s) => s.share),
    ...(withPaid ? { splitPaid: splits.map((s) => s.paid ?? 0) } : {}),
  };
}

/** A stored split row in the shape the tools read and write. */
export function splitOut(split: { householdMemberId: string; amountOwed: number; amountPaid?: number }) {
  return {
    memberId: split.householdMemberId,
    share: split.amountOwed,
    ...(split.amountPaid === undefined ? {} : { paid: split.amountPaid }),
  };
}

// --- Retries (GAP-103) --------------------------------------------------------
// An assistant whose call times out may send it again, which would log the
// money twice. add_transaction, record_repayment and add_personal_transaction
// therefore look for the row the first call made before creating another, as
// register_receipt and cook_recipe do. Two calls that overlap can still both
// miss each other's row and both create one.

const RETRY_WINDOW_MS = 5 * 60 * 1000;

/** The `createdAt` filter for a row a retried call could have made. */
export function withinRetryWindow() {
  return { gte: new Date(Date.now() - RETRY_WINDOW_MS) };
}

export const allowDuplicate = z
  .boolean()
  .optional()
  .describe(
    "Create it even though an identical one was just created. Only when the user means a second one (two equal bus tickets), never to retry a call.",
  );

const cents = (amount: number) => Math.round(amount * 100);

type LoggedMoney = { amount: number; date: Date; description?: string | null };

/** Whether a stored row holds the amount (to the cent), date and description
 * a call asks for. Compared here rather than in the query: a date that
 * doesn't exist (2026-02-31) then matches nothing and reaches the action,
 * and the description is trimmed as the action trims it. */
export function sameMoney(row: LoggedMoney, call: { amount: number; date: string; description?: string }): boolean {
  return (
    cents(row.amount) === cents(call.amount) &&
    dayKey(row.date) === call.date &&
    (row.description ?? "").trim() === (call.description ?? "").trim()
  );
}

/** Whether two splits give every member the same share and payment, to the
 * cent and in any order. What each one paid counts, since that decides who
 * owes whom. A member with neither is left out, as createTransactionAction
 * doesn't store them. */
export function sameSplit(
  a: readonly { memberId: string; share: number; paid?: number }[],
  b: readonly { memberId: string; share: number; paid?: number }[],
): boolean {
  const key = (splits: typeof a) =>
    splits
      .map((s) => ({ memberId: s.memberId, share: cents(s.share), paid: cents(s.paid ?? 0) }))
      .filter((s) => s.share > 0 || s.paid > 0)
      .map((s) => `${s.memberId}|${s.share}|${s.paid}`)
      .sort()
      .join("\n");
  return key(a) === key(b);
}
