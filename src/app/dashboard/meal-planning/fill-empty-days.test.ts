import { describe, expect, it } from "vitest";
import {
  followsTheme,
  nextSwap,
  proposeDinners,
  themeForDay,
  type RecipeCandidate,
} from "@/app/dashboard/meal-planning/fill-empty-days";
import type { RecipeTag } from "@/lib/recipe-tags";

const fav = (id: string, name = id) => ({ id, name, isFavorite: true });
const other = (id: string, name = id) => ({ id, name, isFavorite: false });
const days = ["2026-01-05", "2026-01-06", "2026-01-07"];

describe("proposeDinners", () => {
  it("gives each empty day a different favorite, in name order", () => {
    const result = proposeDinners({
      emptyDays: days,
      recipes: [fav("c", "Curry"), fav("a", "Aioli"), fav("b", "Bolognese")],
      plannedRecipeIds: new Set(),
    });
    expect(result).toEqual([
      { dateKey: "2026-01-05", recipeId: "a" },
      { dateKey: "2026-01-06", recipeId: "b" },
      { dateKey: "2026-01-07", recipeId: "c" },
    ]);
  });

  it("skips recipes already planned this week", () => {
    const result = proposeDinners({
      emptyDays: days,
      recipes: [fav("a"), fav("b"), fav("c"), fav("d")],
      plannedRecipeIds: new Set(["a", "b"]),
    });
    expect(result.map((p) => p.recipeId)).toEqual(["c", "d"]);
  });

  it("uses favorites first and then other recipes once favorites run out", () => {
    const result = proposeDinners({
      emptyDays: days,
      recipes: [other("a", "Aioli"), fav("z", "Zucchini bake"), other("b", "Bolognese"), other("c", "Curry")],
      plannedRecipeIds: new Set(),
    });
    expect(result.map((p) => p.recipeId)).toEqual(["z", "a", "b"]);
  });

  it("works for a household with no favorites at all", () => {
    const result = proposeDinners({ emptyDays: days, recipes: [other("b"), other("a")], plannedRecipeIds: new Set() });
    expect(result.map((p) => p.recipeId)).toEqual(["a", "b"]);
  });

  it("proposes fewer days rather than repeating a recipe", () => {
    const result = proposeDinners({ emptyDays: days, recipes: [fav("a")], plannedRecipeIds: new Set() });
    expect(result).toEqual([{ dateKey: "2026-01-05", recipeId: "a" }]);
  });

  it("proposes nothing without recipes or without empty days", () => {
    expect(proposeDinners({ emptyDays: days, recipes: [], plannedRecipeIds: new Set() })).toEqual([]);
    expect(proposeDinners({ emptyDays: [], recipes: [fav("a")], plannedRecipeIds: new Set() })).toEqual([]);
  });
});

describe("nextSwap", () => {
  const recipes = [fav("a"), fav("b"), fav("c")];

  it("moves to the next unused recipe, wrapping around", () => {
    expect(nextSwap({ currentId: "a", recipes, usedRecipeIds: new Set(["a"]) })).toBe("b");
    expect(nextSwap({ currentId: "c", recipes, usedRecipeIds: new Set(["c"]) })).toBe("a");
  });

  it("skips recipes used elsewhere in the week", () => {
    expect(nextSwap({ currentId: "a", recipes, usedRecipeIds: new Set(["a", "b"]) })).toBe("c");
  });

  it("walks from favorites into other recipes", () => {
    const mixed = [fav("a"), other("b"), other("c")];
    expect(nextSwap({ currentId: "a", recipes: mixed, usedRecipeIds: new Set(["a"]) })).toBe("b");
  });

  it("returns null when every other recipe is taken", () => {
    expect(nextSwap({ currentId: "a", recipes, usedRecipeIds: new Set(["a", "b", "c"]) })).toBeNull();
    expect(nextSwap({ currentId: "a", recipes: [fav("a")], usedRecipeIds: new Set(["a"]) })).toBeNull();
  });
});

// GAP-94: the course (Recipe.mealTypes) and the household's required diet
// (Household.requiredTags) shape what Fill proposes.
describe("course and household diet", () => {
  const veg: RecipeTag[] = ["vegetarian"];
  const recipe = (id: string, rest: Partial<Omit<RecipeCandidate, "id" | "name">> = {}): RecipeCandidate => ({
    id,
    name: id,
    isFavorite: false,
    ...rest,
  });

  it("never proposes a recipe whose course is set without dinner", () => {
    const result = proposeDinners({
      emptyDays: days,
      recipes: [
        recipe("a-porridge", { isFavorite: true, mealTypes: ["BREAKFAST"] }),
        recipe("b-salad", { mealTypes: ["LUNCH", "DINNER"] }),
        recipe("c-stew"),
      ],
      plannedRecipeIds: new Set(),
    });
    expect(result.map((p) => p.recipeId)).toEqual(["b-salad", "c-stew"]);
  });

  it("never swaps to a recipe whose course is set without dinner", () => {
    const recipes = [recipe("a"), recipe("b", { mealTypes: ["BREAKFAST"] }), recipe("c")];
    expect(nextSwap({ currentId: "a", recipes, usedRecipeIds: new Set(["a"]) })).toBe("c");
    expect(nextSwap({ currentId: "a", recipes, usedRecipeIds: new Set(["a", "c"]) })).toBeNull();
  });

  it("puts recipes that meet the diet first within favorites and within the rest", () => {
    const recipes = [
      recipe("a-fav-meat", { isFavorite: true }),
      recipe("b-fav-veg", { isFavorite: true, tags: veg }),
      recipe("c-meat"),
      recipe("d-vegan", { tags: ["vegan"] }),
    ];
    const result = proposeDinners({
      emptyDays: [...days, "2026-01-08"],
      recipes,
      plannedRecipeIds: new Set(),
      requiredTags: veg,
    });
    expect(result.map((p) => p.recipeId)).toEqual(["b-fav-veg", "a-fav-meat", "d-vegan", "c-meat"]);
  });

  it("keeps recipes that miss the diet as a later choice, never dropping them", () => {
    const result = proposeDinners({
      emptyDays: days,
      recipes: [recipe("a-meat"), recipe("b-untagged")],
      plannedRecipeIds: new Set(),
      requiredTags: veg,
    });
    expect(result.map((p) => p.recipeId)).toEqual(["a-meat", "b-untagged"]);
  });

  it("swaps through diet-matching recipes before the others", () => {
    const recipes = [recipe("a-meat"), recipe("b-veg", { tags: veg }), recipe("c-veg", { tags: veg })];
    const requiredTags = veg;
    expect(nextSwap({ currentId: "b-veg", recipes, usedRecipeIds: new Set(["b-veg"]), requiredTags })).toBe("c-veg");
    expect(nextSwap({ currentId: "c-veg", recipes, usedRecipeIds: new Set(["c-veg"]), requiredTags })).toBe("a-meat");
  });

  it("changes nothing for a household without a diet or courses", () => {
    const result = proposeDinners({
      emptyDays: days,
      recipes: [recipe("c"), recipe("a", { tags: veg }), recipe("b")],
      plannedRecipeIds: new Set(),
    });
    expect(result.map((p) => p.recipeId)).toEqual(["a", "b", "c"]);
  });
});

// GAP-95: a weekday theme ("Meatless Monday") draws a recipe carrying its tag
// first. 2026-01-05 is a Monday, so days[0..2] are Monday to Wednesday.
describe("weekday themes", () => {
  const recipe = (id: string, rest: Partial<Omit<RecipeCandidate, "id" | "name">> = {}): RecipeCandidate => ({
    id,
    name: id,
    isFavorite: false,
    ...rest,
  });
  const vegMonday = ["vegetarian", null, null, null, null, null, null] as const;

  it("reads the theme for a date, Monday first", () => {
    const week = [null, null, "quick", null, null, null, "vegan"] as const;
    expect(themeForDay("2026-01-05", vegMonday)).toBe("vegetarian");
    expect(themeForDay("2026-01-07", week)).toBe("quick");
    expect(themeForDay("2026-01-11", week)).toBe("vegan");
    expect(themeForDay("2026-01-06", vegMonday)).toBeNull();
    expect(themeForDay("2026-01-05", [])).toBeNull();
  });

  it("counts a vegan recipe as following a vegetarian theme", () => {
    expect(followsTheme({ tags: ["vegan"] }, "vegetarian")).toBe(true);
    expect(followsTheme({ tags: ["quick"] }, "vegetarian")).toBe(false);
    expect(followsTheme({ tags: ["vegan"] }, null)).toBe(false);
    expect(followsTheme(undefined, "vegan")).toBe(false);
  });

  it("fills a themed day with a recipe carrying the tag, ahead of favorites", () => {
    const result = proposeDinners({
      emptyDays: days,
      recipes: [
        recipe("a-fav", { isFavorite: true }),
        recipe("b-fav", { isFavorite: true }),
        recipe("z-veg", { tags: ["vegetarian"] }),
      ],
      plannedRecipeIds: new Set(),
      weekdayTags: vegMonday,
    });
    expect(result).toEqual([
      { dateKey: "2026-01-05", recipeId: "z-veg" },
      { dateKey: "2026-01-06", recipeId: "a-fav" },
      { dateKey: "2026-01-07", recipeId: "b-fav" },
    ]);
  });

  it("keeps the theme's recipe for the themed day even when an earlier day is plain", () => {
    const wedVeg = [null, null, "vegetarian", null, null, null, null] as const;
    const result = proposeDinners({
      emptyDays: days,
      recipes: [recipe("a-veg", { isFavorite: true, tags: ["vegetarian"] }), recipe("b"), recipe("c")],
      plannedRecipeIds: new Set(),
      weekdayTags: wedVeg,
    });
    expect(result.map((p) => p.recipeId)).toEqual(["b", "c", "a-veg"]);
  });

  it("falls back to the normal order once no recipe with the tag is left, never repeating one", () => {
    const monTueVeg = ["vegetarian", "vegetarian", null, null, null, null, null] as const;
    const result = proposeDinners({
      emptyDays: days,
      recipes: [
        recipe("a-fav", { isFavorite: true }),
        recipe("b"),
        recipe("v-veg", { tags: ["vegetarian"] }),
        recipe("w-veg", { tags: ["vegetarian"] }),
      ],
      // The week already has the other vegetarian recipe planned.
      plannedRecipeIds: new Set(["w-veg"]),
      weekdayTags: monTueVeg,
    });
    expect(result).toEqual([
      { dateKey: "2026-01-05", recipeId: "v-veg" },
      { dateKey: "2026-01-06", recipeId: "a-fav" },
      { dateKey: "2026-01-07", recipeId: "b" },
    ]);
    expect(new Set(result.map((p) => p.recipeId)).size).toBe(result.length);
  });

  it("doesn't let a themed day that falls back take another themed day's only match", () => {
    // Monday is Vegetarian with no vegetarian recipe left; Tuesday is Quick
    // and its only quick recipe comes first in the normal order. Monday must
    // fall back to something else so Tuesday still gets its quick dinner.
    const monVegTueQuick = ["vegetarian", "quick", null, null, null, null, null] as const;
    const result = proposeDinners({
      emptyDays: days.slice(0, 2),
      recipes: [recipe("a-quick", { isFavorite: true, tags: ["quick"] }), recipe("b")],
      plannedRecipeIds: new Set(),
      weekdayTags: monVegTueQuick,
    });
    expect(result).toEqual([
      { dateKey: "2026-01-05", recipeId: "b" },
      { dateKey: "2026-01-06", recipeId: "a-quick" },
    ]);
  });

  it("leaves the last plain day out, not the themed one, when recipes run short", () => {
    const result = proposeDinners({
      emptyDays: days,
      recipes: [recipe("a"), recipe("v-veg", { tags: ["vegetarian"] })],
      plannedRecipeIds: new Set(),
      weekdayTags: vegMonday,
    });
    expect(result).toEqual([
      { dateKey: "2026-01-05", recipeId: "v-veg" },
      { dateKey: "2026-01-06", recipeId: "a" },
    ]);
  });

  it("swaps a themed day through the recipes carrying the tag first", () => {
    const recipes = [recipe("a"), recipe("b-veg", { tags: ["vegetarian"] }), recipe("c-vegan", { tags: ["vegan"] })];
    const theme = "vegetarian" as const;
    expect(nextSwap({ currentId: "b-veg", recipes, usedRecipeIds: new Set(["b-veg"]), theme })).toBe("c-vegan");
    expect(nextSwap({ currentId: "c-vegan", recipes, usedRecipeIds: new Set(["c-vegan"]), theme })).toBe("a");
    expect(nextSwap({ currentId: "a", recipes, usedRecipeIds: new Set(["a", "b-veg"]), theme })).toBe("c-vegan");
  });
});
