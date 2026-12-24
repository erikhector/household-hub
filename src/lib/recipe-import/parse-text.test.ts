import { describe, expect, it } from "vitest";
import { en } from "@/lib/i18n/dictionaries/en";
import { sv } from "@/lib/i18n/dictionaries/sv";
import { format, plural } from "@/lib/i18n/format";
import { formatRecipeText } from "@/lib/recipe-text";
import { unitLabel } from "@/lib/units";
import { parseRecipeText, RECIPE_TEXT_MAX_LENGTH } from "./parse-text";

const NBSP = "\u00a0";

function parsed(text: string) {
  const result = parseRecipeText(text);
  if (!result.ok) throw new Error(`refused: ${result.error}`);
  return result.recipe;
}

/** One ingredient line as [quantity, unit, name]. */
function row(line: string) {
  const { ingredients } = parsed(`X\nIngredients\n${line}`);
  expect(ingredients).toHaveLength(1);
  return [ingredients[0].quantity, ingredients[0].unit, ingredients[0].name];
}

describe("parseRecipeText on Squirrel's own copy", () => {
  // `cup` is the display unit the shared tokenizer can't read in Swedish.
  const recipe = {
    name: "Långkok",
    instructions: "Bryn köttet\n2 dl vatten i grytan\n1. Rör om\n- Smaka av",
    notes: "Halva saltet räcker.\n\nIngredienser\nhttps://example.com/video\nKälla: https://example.com/old",
    sourceUrl: "https://example.com/recept/langkok",
    ingredients: [
      { name: "Högrev", quantity: 1500, unit: "g", note: "i bitar" },
      { name: "Buljong", quantity: 1250.5, unit: "g", note: null },
      { name: "Vetemjöl", quantity: 0.5, unit: "dl", note: null },
      { name: "Ris", quantity: 2, unit: "cup", note: null },
      { name: "Lagerblad", quantity: 3, unit: "pcs", note: null },
      { name: "Flingsalt", quantity: 0, unit: "", note: null },
    ],
  };

  it.each([
    { locale: "en", dict: en, pcs: "pcs", grouped: "1,250.5 g" },
    { locale: "sv", dict: sv, pcs: "st", grouped: `1${NBSP}250,5 g` },
  ])("reads everything back in $locale", ({ locale, dict, pcs, grouped }) => {
    const t = dict.mealPlanning;
    const text = formatRecipeText(
      recipe,
      {
        servings: format(plural(6, t.servingsCount), { count: 6 }),
        ingredients: t.ingredientsLabel,
        instructions: t.instructionsLabel,
        notes: t.recipeNotesLabel,
        source: t.recipeSourceLabel,
      },
      locale,
      (unit) => unitLabel(unit, dict.units),
    );
    expect(text).toContain(grouped);

    const back = parsed(text);
    expect(back).toMatchObject({
      name: recipe.name,
      servings: 6,
      instructions: recipe.instructions,
      notes: recipe.notes,
      sourceUrl: recipe.sourceUrl,
    });
    expect(back.ingredients.map(({ name, quantity, unit, note }) => ({ name, quantity, unit, note }))).toEqual([
      { name: "Högrev", quantity: 1500, unit: "g", note: "i bitar" },
      { name: "Buljong", quantity: 1250.5, unit: "g", note: undefined },
      { name: "Vetemjöl", quantity: 0.5, unit: "dl", note: undefined },
      { name: "Ris", quantity: 2, unit: "cup", note: undefined },
      { name: "Lagerblad", quantity: 3, unit: pcs, note: undefined },
      // No amount in the text: one of it, as in the other imports.
      { name: "Flingsalt", quantity: 1, unit: "pcs", note: undefined },
    ]);
  });
});

describe("parseRecipeText on other text", () => {
  it("reads a message with chat formatting, bullets and numbered steps", () => {
    expect(
      parsed(
        [
          "\ufeff*Pannkakor*",
          "https://example.com/pannkakor",
          "Farmors klassiker",
          "",
          "*Ingredienser (4 portioner):*",
          "• 3 dl mjöl",
          "• 1 gul lök, hackad",
          "---",
          "salt och peppar",
          "",
          "## Gör så här",
          "1) Vispa smeten",
          "Steg 2: Stek i 10 minuter",
          "3",
          "Servera",
          "",
          "Tips",
          "Godast med sylt",
        ].join("\r\n"),
      ),
    ).toEqual({
      name: "Pannkakor",
      servings: 4,
      sourceUrl: "https://example.com/pannkakor",
      ingredients: [
        { name: "mjöl", quantity: 3, unit: "dl", rawText: "3 dl mjöl" },
        { name: "gul lök", quantity: 1, unit: "pcs", note: "hackad", rawText: "1 gul lök, hackad" },
        { name: "salt", quantity: 1, unit: "pcs", rawText: "salt och peppar" },
        { name: "peppar", quantity: 1, unit: "pcs", rawText: "salt och peppar" },
      ],
      instructions: "Vispa smeten\nStek i 10 minuter\nServera",
      notes: "Godast med sylt",
    });
  });

  it("collects a second ingredients heading and skips sub-headings", () => {
    const recipe = parsed(
      "Cake\nIngredients for the base\n2 eggs\nMethod\nMix\nIngredients for the icing\nTopping:\n1 dl cream",
    );
    expect(recipe.ingredients.map((i) => i.name)).toEqual(["eggs", "cream"]);
    expect(recipe.instructions).toBe("Mix");
  });

  it.each([
    ["Soup\nServes 4\nIngredients\n1 onion", 4],
    ["Soup\nIngredients\n4-6 servings\n1 onion", 4],
    ["Soup\nIngredients for 3\n1 onion", 3],
    ["Soup\nAntal portioner: 2\nIngredienser\n1 lök", 2],
    ["Soup\nIngredients\n1 onion", null],
    ["Soup\n9999 portions\nIngredients\n1 onion", null],
  ])("reads the servings of %j as %s", (text, servings) => {
    expect(parsed(text).servings).toBe(servings);
  });

  it("only takes an http(s) source, and leaves the name empty when there is none", () => {
    const recipe = parsed("Ingredients\n1 onion\nNotes\nSource: javascript:alert(1)");
    expect(recipe).toMatchObject({ name: "", sourceUrl: null, notes: "Source: javascript:alert(1)" });
  });

  it("refuses a text with no ingredients under a heading", () => {
    for (const text of ["", "Pancakes\n3 dl flour\n2 eggs", "Pancakes\nIngredients\n\nMethod\nMix"]) {
      expect(parseRecipeText(text)).toEqual({ ok: false, error: "noIngredients" });
    }
  });

  it("refuses more than a recipe can hold rather than cutting it", () => {
    const head = "X\nIngredients\n1 onion\n";
    for (const text of [
      "x".repeat(RECIPE_TEXT_MAX_LENGTH + 1),
      `${head}Method\n${"a".repeat(4001)}`,
      `${head}Notes\n${"a".repeat(2001)}`,
      head + "1 onion\n".repeat(100),
    ]) {
      expect(parseRecipeText(text)).toEqual({ ok: false, error: "tooLong" });
    }
  });

  it("clamps a long name and ingredient to what the save accepts", () => {
    const recipe = parsed(`${"n".repeat(200)}\nIngredients\n${"i".repeat(400)}`);
    expect(recipe.name).toHaveLength(120);
    expect(recipe.ingredients[0].name).toHaveLength(120);
    expect(recipe.ingredients[0].rawText).toHaveLength(300);
  });

  it("stays fast on hostile text", () => {
    const start = performance.now();
    for (const unit of ["1 ", "1 500 ", "till ", "(", "a, ", "* ", "1-"]) {
      parseRecipeText(`X\nIngredients\n${unit.repeat(6000).slice(0, 19_000)}`);
      parseRecipeText(`X\nIngredients\n1 onion\nMethod\n${unit.repeat(1000)}`);
    }
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("grouped thousands", () => {
  it.each([
    ["1 500 g flour", 1500, "g", "flour"],
    [`1${NBSP}500 g flour`, 1500, "g", "flour"],
    ["1\u202f500g flour", 1500, "g", "flour"],
    ["1 250,5 g flour", 1250.5, "g", "flour"],
    ["1,250.5 g flour", 1250.5, "g", "flour"],
    ["1 000 000 g flour", 1000000, "g", "flour"],
    ["ca 1 500 g flour", 1500, "g", "flour"],
    ["Till degen: 1 500 g mjöl", 1500, "g", "mjöl"],
    ["500–1 500 g flour", 1500, "g", "flour"],
    ["Vetemjöl 1 500 g", 1500, "g", "Vetemjöl"],
    [`1${NBSP}500 hekto flour`, 1500, "pcs", "hekto flour"],
    // Already read by the shared tokenizer, and unchanged.
    ["1,500 g flour", 1500, "g", "flour"],
    ["1 1/2 dl flour", 1.5, "dl", "flour"],
  ])("reads %j", (line, quantity, unit, name) => {
    expect(row(line)).toEqual([quantity, unit, name]);
  });

  it.each([
    "2 400 g tins tomatoes",
    "2 400g tins tomatoes",
    `2${NBSP}400 g burkar tomater`,
    "2 400 g small tins tomatoes",
    "2 400 g-burkar tomater",
    "2 400 gramsburkar tomater",
    "2 200–250 g steaks",
    "2 100% cacao bars",
  ])("keeps the pack count of %j", (line) => {
    expect(row(line)[0]).toBe(2);
  });

  it("keeps the line as it was written", () => {
    expect(parsed(`X\nIngredients\n- 1${NBSP}500 g flour`).ingredients[0].rawText).toBe("1 500 g flour");
  });

  it.each([
    ["2 koppar mjöl", 2, "cup", "mjöl"],
    ["½ kopp mjöl", 0.5, "cup", "mjöl"],
    ["4 fl oz cream", 4, "fl oz", "cream"],
    ["2 pints stock", 2, "pint", "stock"],
    ["2 cups flour", 2, "cups", "flour"],
  ])("reads the unit of %j", (line, quantity, unit, name) => {
    expect(row(line)).toEqual([quantity, unit, name]);
  });
});
