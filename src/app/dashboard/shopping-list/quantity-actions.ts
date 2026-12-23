"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import type { ActionState } from "@/lib/actions/auth";
import { fail, toFriendlyError, v, zodFail } from "@/lib/actions/errors";
import { invalidateHome } from "@/lib/household-cache";
import { applyRowQuantityChange, type RowQuantityChange } from "@/lib/shopping/row-quantity-step";

// The importer's cap on a row's quantity; the floor is "above zero" (a row
// with nothing to buy is deleted, not stepped to 0).
const MAX_QUANTITY = 100_000;

const changeSchema = z.object({
  itemId: z.string().min(1),
  change: z.union([
    // −/+: a step either way, never zero.
    z.object({ by: z.number().finite().min(-MAX_QUANTITY).max(MAX_QUANTITY).refine((n) => n !== 0) }),
    // A sheet chip: the amount itself.
    z.object({ to: z.number().finite().min(0.01, v("quantityPositive")).max(MAX_QUANTITY) }),
  ]),
});

// Compare-and-set attempts before giving up: each is lost only to another
// write to this very row landing between its read and its write.
const ATTEMPTS = 3;

/**
 * The shopping row's −/+ stepper and its amount sheet: changes an unbought
 * row's quantity, in the unit it already has, without opening the edit
 * dialog. A step (`{ by }`) is applied to the amount the server holds, not
 * the one the tapping screen last saw, so it adds to another member's
 * change instead of overwriting it. The write is conditional on that
 * amount (and on `purchased: false`), and retried if the row moved in
 * between, so the result is rounded to 2 decimals and never reaches 0.
 *
 * Household-scoped through the row's list like every item action. Only an
 * unticked row on an ACTIVE list can change: a ticked row's amount is what
 * was bought (put away and receipts read it), and a completed or archived
 * list is read-only. The estimated price is left alone, the same as an
 * amount changed in the edit dialog.
 */
export async function changeShoppingListItemQuantityAction(
  itemId: string,
  change: RowQuantityChange,
): Promise<ActionState> {
  const { household } = await requireHousehold();

  const parsed = changeSchema.safeParse({ itemId, change });
  if (!parsed.success) return await zodFail(parsed.error);

  let listId: string | null = null;
  try {
    for (let attempt = 0; attempt < ATTEMPTS && listId === null; attempt++) {
      const item = await prisma.shoppingListItem.findFirst({
        where: { id: parsed.data.itemId, shoppingList: { householdId: household.id, status: "ACTIVE" } },
        select: { id: true, shoppingListId: true, quantity: true, purchased: true },
      });
      if (!item) return await fail("itemNotFound");
      if (item.purchased) return await fail("quantityItemPurchased");

      const next = applyRowQuantityChange(item.quantity, parsed.data.change);
      if (next <= 0) return await fail("quantityPositive");
      if (next > MAX_QUANTITY) return await fail("invalidValue");

      const { count } = await prisma.shoppingListItem.updateMany({
        where: { id: item.id, purchased: false, quantity: item.quantity },
        data: { quantity: next },
      });
      if (count === 1) listId = item.shoppingListId;
    }
  } catch (error) {
    return toFriendlyError(error);
  }
  if (listId === null) return await fail("generic");

  invalidateHome(household.id);
  revalidatePath(`/dashboard/shopping-list/${listId}`);
  return {};
}
