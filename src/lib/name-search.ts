// The search boxes that filter the household's own names: Inventory, the
// item catalog and the Recipes tab (with the assistant's list_recipes). A
// pure matcher over rows already loaded. No "use server", no Prisma: safe in
// Client Components and unit-tested directly.
//
// Not `normalizeForSearch` (recipe-catalog/rank.ts), on purpose: that one
// keeps å, ä and ö apart from a and o, because it also decides which
// ingredients count as in the pantry and searches a large catalog, where a
// wrong match misleads. Here an extra hit costs less than a miss: a household
// told it has no "kottfars" adds or buys Köttfärs again. See REQUIREMENTS.md,
// "Pantry matching uses both languages".

const MARKS = /\p{M}/gu;

/** Does `name` contain what the person typed? Case never matters. Accents,
 * and the dots and ring of å, ä and ö, only matter when the typed text has
 * some itself: "kottfars" finds "Köttfärs", but "får" doesn't find
 * "Farinsocker". A blank query matches everything. */
export function nameMatchesSearch(name: string, query: string): boolean {
  // NFC, so a letter stored as base plus combining mark (macOS file names,
  // some imports) equals the same letter typed as one character.
  const typed = query.trim().toLowerCase().normalize("NFC");
  const own = name.toLowerCase().normalize("NFC");
  if (own.includes(typed)) return true;
  const plain = typed.normalize("NFD");
  if (plain.search(MARKS) !== -1) return false;
  return own.normalize("NFD").replace(MARKS, "").includes(plain);
}
