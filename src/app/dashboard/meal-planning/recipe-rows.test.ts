import { describe, expect, it } from "vitest";
import { toRecipeDetail, toRecipeRow } from "./recipe-rows";

const recipe = {
  id: "recipe-1",
  name: "Lasagne",
  instructions: "Layer the sheets\nBake it" as string | null,
  sourceUrl: "https://example.com/lasagne",
  notes: "Half the salt" as string | null,
  servings: 6,
  caloriesPerServing: 500,
  proteinGramsPerServing: null,
  carbsGramsPerServing: null,
  fatGramsPerServing: null,
  isFavorite: true,
  cookSoonAt: null,
  createdAt: new Date("2026-01-02T00:00:00.000Z"),
  tags: ["vegetarian", "no-longer-a-tag"],
  mealTypes: ["DINNER"],
  ingredients: [
    {
      id: "ing-1",
      name: "Pasta",
      quantity: 300,
      unit: "g",
      inventoryItemId: "item-1",
      untracked: false,
      rawText: "300 g pasta sheets, imported line",
      note: "fresh",
    },
  ],
  components: [
    { id: "comp-1", componentRecipeId: "recipe-2", quantity: 2, componentRecipe: { name: "Béchamel" } },
  ],
};

describe("toRecipeRow", () => {
  it("leaves the instructions, notes and imported lines out of what the page sends", () => {
    const sent = JSON.stringify(toRecipeRow(recipe));

    expect(sent).not.toContain("Layer the sheets");
    expect(sent).not.toContain("Half the salt");
    expect(sent).not.toContain("imported line");
  });

  it("keeps the display fields, with the short prep note", () => {
    expect(toRecipeRow(recipe)).toMatchObject({
      name: "Lasagne",
      hasInstructions: true,
      hasNotes: true,
      createdAt: "2026-01-02T00:00:00.000Z",
      tags: ["vegetarian"],
      ingredients: [{ id: "ing-1", note: "fresh" }],
      components: [{ componentRecipeName: "Béchamel", quantity: 2 }],
    });
  });

  it.each([null, "", " \n "])("says there are no instructions or notes for %j", (blank) => {
    expect(toRecipeRow({ ...recipe, instructions: blank, notes: blank })).toMatchObject({
      hasInstructions: false,
      hasNotes: false,
    });
  });
});

describe("toRecipeDetail", () => {
  it("adds the text, with each imported line on its own ingredient", () => {
    expect(toRecipeDetail(recipe)).toMatchObject({
      name: "Lasagne",
      instructions: "Layer the sheets\nBake it",
      notes: "Half the salt",
      ingredients: [{ id: "ing-1", rawText: "300 g pasta sheets, imported line" }],
    });
  });
});
