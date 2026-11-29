import { tagsFromSchemaOrgDiet, type RecipeTag } from "@/lib/recipe-tags";
import { htmlToText } from "./html";
import { parseIngredientLine } from "./parse-ingredient";
import type { ParsedRecipe } from "./types";

// ---------------------------------------------------------------------------
// JSON-LD extraction
// ---------------------------------------------------------------------------

// The `type` attribute value is usually quoted, but HTML5 also allows an
// unquoted value when it contains no whitespace/quotes/`=`/`<`/`>` —
// `application/ld+json` qualifies, and real sites use this (e.g. Yoast
// SEO's `<script type=application/ld+json class=yoast-schema-graph>`,
// found on a huge share of WordPress recipe blogs). The lookahead after the
// unquoted alternative stops it from matching a value that merely starts
// with `application/ld+json` followed by more non-delimiter characters.
const JSON_LD_SCRIPT_RE =
  /<script[^>]*type\s*=\s*(?:["']application\/ld\+json["']|application\/ld\+json(?=[\s/>]))[^>]*>([\s\S]*?)<\/script>/gi;

/** Extract the raw text content of every `<script type="application/ld+json">` block. */
export function extractJsonLdBlocks(html: string): string[] {
  const blocks: string[] = [];
  for (const match of html.matchAll(JSON_LD_SCRIPT_RE)) {
    if (match[1] !== undefined) blocks.push(match[1]);
  }
  return blocks;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

type JsonLdNode = Record<string, unknown>;

function tryParseJson(raw: string): unknown | undefined {
  for (const candidate of [raw, decodeHtmlEntities(raw)]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

// "Recipe", but also the prefixed spellings some generators emit
// ("schema:Recipe", "http://schema.org/Recipe").
function isRecipeType(type: unknown): boolean {
  return typeof type === "string" && /(?:^|[/:])Recipe$/.test(type);
}

function isRecipeNode(node: JsonLdNode): boolean {
  const t = node["@type"];
  return Array.isArray(t) ? t.some(isRecipeType) : isRecipeType(t);
}

// Deep enough for `@graph` → WebPage → `mainEntity` → Recipe and an
// ItemList's `itemListElement` → ListItem → `item`, shallow enough that a
// pathological block can't make the walk expensive.
const MAX_SEARCH_DEPTH = 8;

/**
 * Every Recipe node in a parsed block, in document order. Walks every
 * property, not just `@graph`, because real sites also nest the Recipe
 * under a WebPage's `mainEntity` or in an ItemList. A Recipe's own
 * properties aren't searched: a nested Recipe there is a related link.
 */
function collectRecipeNodes(value: unknown, out: JsonLdNode[], depth = 0): void {
  if (depth > MAX_SEARCH_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) collectRecipeNodes(item, out, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    const node = value as JsonLdNode;
    if (isRecipeNode(node)) {
      out.push(node);
      return;
    }
    for (const child of Object.values(node)) collectRecipeNodes(child, out, depth + 1);
  }
}

function hasIngredients(node: JsonLdNode): boolean {
  return recipeIngredientLines(node).length > 0;
}

/**
 * Scan every JSON-LD block for an object whose `@type` includes "Recipe"
 * (top level, in a top-level array, in an `@graph`, or nested deeper).
 * When there are several — the page's recipe plus "more recipes" teasers,
 * which often come first and carry only a name and an image — the first
 * one with ingredients wins, else the first one found. Null if none.
 */
export function findRecipeNode(jsonLdBlocks: string[]): JsonLdNode | null {
  const found: JsonLdNode[] = [];
  for (const block of jsonLdBlocks) {
    const parsed = tryParseJson(block.trim());
    if (parsed !== undefined) collectRecipeNodes(parsed, found);
  }
  return found.find(hasIngredients) ?? found[0] ?? null;
}

// ---------------------------------------------------------------------------
// Ingredient lines
// ---------------------------------------------------------------------------

/**
 * schema.org says `recipeIngredient` is an array of strings, but sites
 * also send one newline- or `<br>`-joined string, ingredient groups as
 * `HowToSection`s with the lines in `itemListElement` (the group's own
 * name, "Till degen", is a heading, not an ingredient, so it's dropped),
 * or `HowToSupply`-style objects with the line in `name`/`text`. All of it
 * comes out as one plain-text line per ingredient, with any markup or
 * HTML entities the site left in ("Mac &amp; cheese") cleaned up.
 */
function ingredientLines(value: unknown, depth = 0): string[] {
  // Same bound as the Recipe search: real groups nest two or three levels
  // (array → HowToSection → itemListElement → line), and a hostile page's
  // thousands-deep array would otherwise overflow the stack.
  if (depth > MAX_SEARCH_DEPTH) return [];
  if (typeof value === "string") {
    return value
      .split(/\r?\n|<br\s*\/?>/i)
      .map((line) => htmlToText(line))
      .filter(Boolean);
  }
  if (Array.isArray(value)) return value.flatMap((item) => ingredientLines(item, depth + 1));
  if (value && typeof value === "object") {
    const node = value as JsonLdNode;
    if (node.itemListElement !== undefined) return ingredientLines(node.itemListElement, depth + 1);
    if (typeof node.text === "string") return ingredientLines(node.text, depth + 1);
    if (typeof node.name === "string") return ingredientLines(node.name, depth + 1);
  }
  return [];
}

// The older `ingredients` field some sites still emit is the fallback, used
// whenever `recipeIngredient` yields no lines (missing, or an empty array).
// Both choosing the recipe node and mapping it read this, so a teaser with
// `recipeIngredient: []` and real `ingredients` counts the same in each.
function recipeIngredientLines(node: JsonLdNode): string[] {
  const lines = ingredientLines(node.recipeIngredient);
  return lines.length > 0 ? lines : ingredientLines(node.ingredients);
}

// ---------------------------------------------------------------------------
// Instruction flattening
// ---------------------------------------------------------------------------

function flattenInstructionItem(item: unknown): string {
  if (typeof item === "string") return item.trim();
  if (item && typeof item === "object") {
    const node = item as JsonLdNode;
    if (Array.isArray(node.itemListElement)) {
      return node.itemListElement
        .map((sub) => flattenInstructionItem(sub))
        .filter(Boolean)
        .join("\n");
    }
    if (typeof node.text === "string") return node.text.trim();
    if (typeof node.name === "string") return node.name.trim();
  }
  return "";
}

/**
 * schema.org's `recipeInstructions` can be a plain string, an array of
 * strings, or an array of `HowToStep`/`HowToSection` objects. Flatten to
 * plain text, one step per line.
 */
export function flattenInstructions(value: unknown): string {
  if (!value) return "";
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((item) => flattenInstructionItem(item))
      .filter(Boolean)
      .join("\n");
  }
  return flattenInstructionItem(value);
}

// ---------------------------------------------------------------------------
// Mapping a JSON-LD Recipe node to the form's shape
// ---------------------------------------------------------------------------

export function mapJsonLdToRecipe(node: JsonLdNode): ParsedRecipe {
  const name = typeof node.name === "string" ? htmlToText(node.name) : "";

  const ingredients = recipeIngredientLines(node).flatMap(parseIngredientLine);

  const instructions = flattenInstructions(node.recipeInstructions);

  return { name, instructions, ingredients };
}

export function hasAnyContent(recipe: ParsedRecipe): boolean {
  return Boolean(recipe.name || recipe.ingredients.length > 0 || recipe.instructions);
}

export function parseJsonLdRecipe(html: string): (ParsedRecipe & { tags: RecipeTag[] }) | null {
  const node = findRecipeNode(extractJsonLdBlocks(html));
  if (!node) return null;
  const recipe = mapJsonLdToRecipe(node);
  return hasAnyContent(recipe) ? { ...recipe, tags: tagsFromSchemaOrgDiet(node.suitableForDiet) } : null;
}

