import { describe, expect, it } from "vitest";
import { extractJsonLdBlocks, findRecipeNode, flattenInstructions, mapJsonLdToRecipe } from "./parse-jsonld";

describe("extractJsonLdBlocks", () => {
  it("extracts a single ld+json script block", () => {
    const html = `<html><head><script type="application/ld+json">{"a":1}</script></head></html>`;
    expect(extractJsonLdBlocks(html)).toEqual([`{"a":1}`]);
  });

  it("extracts multiple blocks", () => {
    const html = `
      <script type="application/ld+json">{"a":1}</script>
      <p>hi</p>
      <script type="application/ld+json">{"b":2}</script>
    `;
    expect(extractJsonLdBlocks(html)).toEqual([`{"a":1}`, `{"b":2}`]);
  });

  it("matches attribute order/quoting variations", () => {
    const html = `<script id="x" type='application/ld+json'>{"a":1}</script>`;
    expect(extractJsonLdBlocks(html)).toEqual([`{"a":1}`]);
  });

  it("matches an unquoted type attribute (e.g. Yoast SEO on WordPress)", () => {
    const html = `<script type=application/ld+json class=yoast-schema-graph>{"a":1}</script>`;
    expect(extractJsonLdBlocks(html)).toEqual([`{"a":1}`]);
  });

  it("does not match an unquoted attribute value that merely starts with the type", () => {
    const html = `<script type=application/ld+jsonish>{"a":1}</script>`;
    expect(extractJsonLdBlocks(html)).toEqual([]);
  });

  it("returns an empty array when there are no ld+json blocks", () => {
    expect(extractJsonLdBlocks("<html><body>no scripts here</body></html>")).toEqual([]);
  });

  it("ignores scripts of other types", () => {
    const html = `<script type="application/javascript">var a = 1;</script>`;
    expect(extractJsonLdBlocks(html)).toEqual([]);
  });
});

describe("findRecipeNode", () => {
  it("finds a plain Recipe object", () => {
    const block = JSON.stringify({ "@type": "Recipe", name: "Soup" });
    expect(findRecipeNode([block])).toEqual({ "@type": "Recipe", name: "Soup" });
  });

  it("finds a Recipe whose @type is an array", () => {
    const block = JSON.stringify({ "@type": ["Recipe", "Thing"], name: "Soup" });
    const found = findRecipeNode([block]);
    expect(found?.name).toBe("Soup");
  });

  it("finds a Recipe nested inside an @graph array", () => {
    const block = JSON.stringify({
      "@graph": [{ "@type": "WebPage" }, { "@type": "Recipe", name: "Stew" }],
    });
    const found = findRecipeNode([block]);
    expect(found?.name).toBe("Stew");
  });

  it("finds a Recipe inside a top-level array", () => {
    const block = JSON.stringify([{ "@type": "Organization" }, { "@type": "Recipe", name: "Cake" }]);
    const found = findRecipeNode([block]);
    expect(found?.name).toBe("Cake");
  });

  it("returns null when no block contains a Recipe", () => {
    const block = JSON.stringify({ "@type": "WebPage" });
    expect(findRecipeNode([block])).toBeNull();
  });

  it("skips unparsable blocks without throwing", () => {
    expect(findRecipeNode(["{not valid json"])).toBeNull();
  });

  it("recovers a Recipe from an HTML-entity-escaped block", () => {
    const block = `{&quot;@type&quot;:&quot;Recipe&quot;,&quot;name&quot;:&quot;Soup&quot;}`;
    const found = findRecipeNode([block]);
    expect(found?.name).toBe("Soup");
  });

  it("checks later blocks when an earlier one has no Recipe", () => {
    const blocks = [JSON.stringify({ "@type": "WebPage" }), JSON.stringify({ "@type": "Recipe", name: "Pie" })];
    expect(findRecipeNode(blocks)?.name).toBe("Pie");
  });
});


describe("flattenInstructions", () => {
  it("returns a plain string unchanged (trimmed)", () => {
    expect(flattenInstructions("  Mix everything.  ")).toBe("Mix everything.");
  });

  it("joins an array of strings with newlines", () => {
    expect(flattenInstructions(["Step one.", "Step two."])).toBe("Step one.\nStep two.");
  });

  it("flattens an array of HowToStep objects", () => {
    const steps = [
      { "@type": "HowToStep", text: "Preheat oven." },
      { "@type": "HowToStep", text: "Bake for 20 minutes." },
    ];
    expect(flattenInstructions(steps)).toBe("Preheat oven.\nBake for 20 minutes.");
  });

  it("flattens a HowToSection with nested HowToStep items", () => {
    const sections = [
      {
        "@type": "HowToSection",
        name: "Prep",
        itemListElement: [
          { "@type": "HowToStep", text: "Chop onions." },
          { "@type": "HowToStep", text: "Boil water." },
        ],
      },
    ];
    expect(flattenInstructions(sections)).toBe("Chop onions.\nBoil water.");
  });

  it("returns an empty string for null/undefined", () => {
    expect(flattenInstructions(null)).toBe("");
    expect(flattenInstructions(undefined)).toBe("");
  });

  it("skips array entries it can't flatten", () => {
    expect(flattenInstructions(["Step one.", {}, "Step two."])).toBe("Step one.\nStep two.");
  });
});

describe("mapJsonLdToRecipe", () => {
  it("maps name, ingredients, and instructions from a full Recipe node", () => {
    const node = {
      "@type": "Recipe",
      name: "Tomato Soup",
      recipeIngredient: ["2 cups tomatoes", "1 tbsp olive oil", "salt to taste"],
      recipeInstructions: [
        { "@type": "HowToStep", text: "Simmer tomatoes." },
        { "@type": "HowToStep", text: "Blend until smooth." },
      ],
    };
    expect(mapJsonLdToRecipe(node)).toEqual({
      name: "Tomato Soup",
      instructions: "Simmer tomatoes.\nBlend until smooth.",
      ingredients: [
        { name: "tomatoes", quantity: 2, unit: "cups", rawText: "2 cups tomatoes" },
        { name: "olive oil", quantity: 1, unit: "tbsp", rawText: "1 tbsp olive oil" },
        { name: "salt to taste", quantity: 1, unit: "pcs", rawText: "salt to taste" },
      ],
    });
  });

  it("falls back to the legacy `ingredients` field when `recipeIngredient` is absent", () => {
    const node = { "@type": "Recipe", name: "Toast", ingredients: ["2 slices bread"] };
    expect(mapJsonLdToRecipe(node).ingredients).toEqual([{ name: "bread", quantity: 2, unit: "slices", rawText: "2 slices bread" }]);
  });

  it("handles a missing name gracefully", () => {
    const node = { "@type": "Recipe", recipeIngredient: ["1 egg"] };
    expect(mapJsonLdToRecipe(node).name).toBe("");
  });
});


// Shapes real recipe sites send that schema.org's "array of strings" doesn't
// cover. Assertions read `rawText` so they test which lines come out, not
// how parse-ingredient.ts splits each one.
describe("mapJsonLdToRecipe — non-standard recipeIngredient shapes", () => {
  const lines = (node: Record<string, unknown>) => mapJsonLdToRecipe(node).ingredients.map((i) => i.rawText);

  it("splits a single newline-joined string into one row per line", () => {
    expect(lines({ "@type": "Recipe", recipeIngredient: "3 dl vetemjöl\r\n2 ägg\n\n1 krm salt\n" })).toEqual([
      "3 dl vetemjöl",
      "2 ägg",
      "1 krm salt",
    ]);
  });

  it("splits a <br>-joined string", () => {
    expect(lines({ "@type": "Recipe", recipeIngredient: ["2 dl mjölk<br>50 g smör<br />1 tsk socker"] })).toEqual([
      "2 dl mjölk",
      "50 g smör",
      "1 tsk socker",
    ]);
  });

  it("flattens HowToSection groups and drops the group headings", () => {
    const node = {
      "@type": "Recipe",
      recipeIngredient: [
        { "@type": "HowToSection", name: "Till degen", itemListElement: ["5 dl vetemjöl", "25 g jäst"] },
        {
          "@type": "HowToSection",
          name: "Till fyllningen",
          itemListElement: [{ "@type": "HowToSupply", name: "100 g smör" }, { text: "1 msk kanel" }],
        },
      ],
    };
    expect(lines(node)).toEqual(["5 dl vetemjöl", "25 g jäst", "100 g smör", "1 msk kanel"]);
  });

  it("decodes HTML entities and strips markup a site left in its JSON-LD", () => {
    const node = { "@type": "Recipe", name: "Mac &amp; cheese", recipeIngredient: ["200 g <b>cheddar</b> &#8211; riven"] };
    const recipe = mapJsonLdToRecipe(node);
    expect(recipe.name).toBe("Mac & cheese");
    expect(recipe.ingredients.map((i) => i.rawText)).toEqual(["200 g cheddar – riven"]);
  });

  it("falls back to `ingredients` when `recipeIngredient` is present but empty", () => {
    expect(lines({ "@type": "Recipe", recipeIngredient: [], ingredients: ["1 egg"] })).toEqual(["1 egg"]);
  });
});

describe("findRecipeNode — several Recipe-ish nodes", () => {
  it("prefers the Recipe with ingredients over a teaser listed before it in the @graph", () => {
    const block = JSON.stringify({
      "@graph": [
        { "@type": "Recipe", name: "Related: Pancakes", image: "x.jpg" },
        { "@type": "Recipe", name: "Waffles", recipeIngredient: ["3 dl mjölk"] },
      ],
    });
    expect(findRecipeNode([block])?.name).toBe("Waffles");
  });

  it("prefers a later block's Recipe with ingredients over an earlier block's teaser", () => {
    const blocks = [
      JSON.stringify({ "@type": "Recipe", name: "Teaser" }),
      JSON.stringify({ "@type": "Recipe", name: "Real", recipeIngredient: "1 egg" }),
    ];
    expect(findRecipeNode(blocks)?.name).toBe("Real");
  });

  it("falls back to the first Recipe when none has ingredients", () => {
    const block = JSON.stringify([
      { "@type": "Recipe", name: "First" },
      { "@type": "Recipe", name: "Second" },
    ]);
    expect(findRecipeNode([block])?.name).toBe("First");
  });

  it("finds a Recipe under a WebPage's mainEntity", () => {
    const block = JSON.stringify({
      "@graph": [{ "@type": "WebPage", mainEntity: { "@type": "Recipe", name: "Pytt i panna" } }],
    });
    expect(findRecipeNode([block])?.name).toBe("Pytt i panna");
  });

  it("recognises prefixed Recipe types", () => {
    expect(findRecipeNode([JSON.stringify({ "@type": "schema:Recipe", name: "A" })])?.name).toBe("A");
    expect(findRecipeNode([JSON.stringify({ "@type": ["http://schema.org/Recipe"], name: "B" })])?.name).toBe("B");
    expect(findRecipeNode([JSON.stringify({ "@type": "NotARecipeThing", name: "C" })])).toBeNull();
  });
});

// Review of #1858.
describe("findRecipeNode / mapJsonLdToRecipe — review fixes", () => {
  it("counts the `ingredients` fallback when `recipeIngredient` is empty, like the mapping does", () => {
    const block = JSON.stringify([
      { "@type": "Recipe", name: "Real", recipeIngredient: [], ingredients: ["1 egg"] },
      { "@type": "Recipe", name: "Other", recipeIngredient: ["2 dl mjölk"] },
    ]);
    expect(findRecipeNode([block])?.name).toBe("Real");
  });

  it("stops at a deeply nested recipeIngredient instead of overflowing the stack", () => {
    let nested: unknown = "1 egg";
    for (let i = 0; i < 100_000; i++) nested = [nested];
    const recipe = mapJsonLdToRecipe({ "@type": "Recipe", name: "Deep", recipeIngredient: [["2 dl mjölk"], nested] });
    expect(recipe.ingredients.map((i) => i.name)).toEqual(["mjölk"]);
  });
});
