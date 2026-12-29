import { guardRequest } from "@/components/shared/guard-request";
import type { AutoAddedItem } from "@/lib/shopping/default-list";

type UpdateResult = { error?: string; updated?: number; autoAdded?: AutoAddedItem[] };
type CreateResult = { error?: string; added?: number };

/**
 * A restock shelf scan saves in two requests: new amounts for the rows that
 * matched an item, and new items for the rest. Either can be lost or refused
 * on its own, so this reports them apart: `pending` keeps the rows of the
 * half that didn't get through, and a retry then can't create the other
 * half's items a second time (UX-231).
 */
export async function saveShelfRestock<Row extends { matchedItemId?: string }>(
  rows: Row[],
  save: {
    update: (rows: (Row & { matchedItemId: string })[]) => Promise<UpdateResult>;
    create: (rows: Row[]) => Promise<CreateResult>;
  },
  requestFailedMessage: string,
): Promise<{ error?: string; updated: number; added: number; autoAdded?: AutoAddedItem[]; pending: Row[] }> {
  const matched = rows.filter((row): row is Row & { matchedItemId: string } => Boolean(row.matchedItemId));
  const unmatched = rows.filter((row) => !row.matchedItemId);
  const [updateResult, createResult] = await Promise.all([
    matched.length > 0 ? guardRequest(() => save.update(matched), { error: requestFailedMessage }) : ({} as UpdateResult),
    unmatched.length > 0 ? guardRequest(() => save.create(unmatched), { error: requestFailedMessage }) : ({} as CreateResult),
  ]);
  return {
    error: updateResult.error || createResult.error,
    updated: updateResult.updated ?? 0,
    added: createResult.added ?? 0,
    autoAdded: updateResult.autoAdded,
    pending: rows.filter((row) => (row.matchedItemId ? updateResult.error : createResult.error)),
  };
}
