"use server";

// GAP-93: the household's saved default split (HouseholdMember.
// defaultSplitWeight), edited by the owner in the Household page's Default
// split card (src/components/household/default-split-setting.tsx). Every
// new split in the budget dialogs starts from it (seedShares in
// src/components/budget/split-amounts.ts) instead of an even split.
//
// Owner-only, like the budget month and the currency: it changes what
// every member's new splits default to, so it's a household-wide money
// decision, not day-to-day use. Contributors see it read-only.

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import type { ActionState } from "@/lib/actions/auth";
import { fail, toFriendlyError } from "@/lib/actions/errors";

// Whole percentages. The form's inputs are `inputMode="numeric"`, but the
// value arrives as text, so it's parsed strictly: "60" yes, "60.5", "" or
// "-5" no.
const weightSchema = z
  .string()
  .trim()
  .regex(/^\d{1,3}$/)
  .transform(Number)
  .pipe(z.number().int().min(0).max(100));

/**
 * Saves one whole-percent weight per member (`memberId` and `weight`
 * fields, aligned by index). The weights must cover every member of the
 * session's household exactly once (re-checked against the database, so a
 * member id from another household, or a stale form missing someone who
 * just joined, is refused rather than half-applied) and sum to 100.
 */
export async function setDefaultSplitAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const { household, role } = await requireHousehold();
  if (role !== "OWNER") return await fail("defaultSplitOwnerOnly");

  const memberIds = formData.getAll("memberId").map(String);
  const rawWeights = formData.getAll("weight").map(String);
  if (memberIds.length === 0 || memberIds.length !== rawWeights.length || new Set(memberIds).size !== memberIds.length) {
    return await fail("invalidInput");
  }
  const weights: number[] = [];
  for (const raw of rawWeights) {
    const parsed = weightSchema.safeParse(raw);
    if (!parsed.success) return await fail("defaultSplitWholePercent");
    weights.push(parsed.data);
  }
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (total !== 100) return await fail("defaultSplitSum", { total });

  try {
    const members = await prisma.householdMember.findMany({
      where: { householdId: household.id },
      select: { id: true },
    });
    const householdIds = new Set(members.map((m) => m.id));
    if (members.length !== memberIds.length || !memberIds.every((id) => householdIds.has(id))) {
      return await fail("defaultSplitMembersChanged");
    }
    // updateMany scoped by householdId too, so even a race with a member
    // leaving can't write another household's row.
    await prisma.$transaction(
      memberIds.map((id, i) =>
        prisma.householdMember.updateMany({
          where: { id, householdId: household.id },
          data: { defaultSplitWeight: weights[i] },
        }),
      ),
    );
  } catch (error) {
    return toFriendlyError(error);
  }

  // The budgets' dialogs and Personal Budget's "Split with household" read it.
  revalidatePath("/dashboard", "layout");
  return {};
}

/** Drops the saved default, so new splits start even again. A click action. */
export async function clearDefaultSplitAction(): Promise<ActionState> {
  const { household, role } = await requireHousehold();
  if (role !== "OWNER") return await fail("defaultSplitOwnerOnly");

  try {
    await prisma.householdMember.updateMany({
      where: { householdId: household.id },
      data: { defaultSplitWeight: null },
    });
  } catch (error) {
    return toFriendlyError(error);
  }

  revalidatePath("/dashboard", "layout");
  return {};
}
