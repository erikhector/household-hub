import { describe, expect, it } from "vitest";
import { recipeMatchesQuery } from "@/app/dashboard/meal-planning/recipe-search";

const lasagne = {
  name: "Lasagne",
  ingredients: [{ name: "Minced beef" }, { name: "Pasta sheets" }],
  components: [{ componentRecipeName: "Béchamel sauce" }],
};

describe("recipeMatchesQuery", () => {
  it("matches the name, an ingredient or a sub-recipe, ignoring case and outer spaces", () => {
    for (const query of ["LASAG", " beef ", "sauce"]) {
      expect(recipeMatchesQuery(lasagne, query), query).toBe(true);
    }
  });

  it("finds an accented name typed without its accents", () => {
    expect(recipeMatchesQuery(lasagne, "bechamel")).toBe(true);
  });

  it("rejects a query found in none of them", () => {
    expect(recipeMatchesQuery(lasagne, "chicken")).toBe(false);
  });

  it("matches everything on a blank query", () => {
    expect(recipeMatchesQuery(lasagne, "  ")).toBe(true);
  });
});
