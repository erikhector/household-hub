import { describe, expect, it } from "vitest";
import { mealTypeForCook, mealTypeForHour } from "@/app/dashboard/meal-planning/meal-types";

describe("mealTypeForHour (kitchen loop)", () => {
  it("picks breakfast before 11, lunch before 16 and dinner after, never a snack", () => {
    expect(mealTypeForHour(0)).toBe("BREAKFAST");
    expect(mealTypeForHour(10)).toBe("BREAKFAST");
    expect(mealTypeForHour(11)).toBe("LUNCH");
    expect(mealTypeForHour(15)).toBe("LUNCH");
    expect(mealTypeForHour(16)).toBe("DINNER");
    expect(mealTypeForHour(23)).toBe("DINNER");
  });
});

// A13: a recipe tagged with exactly one meal type keeps it, whatever the hour.
describe("mealTypeForCook (kitchen loop)", () => {
  it("uses the recipe's only meal type, else the time of day", () => {
    expect(mealTypeForCook(17, ["BREAKFAST"])).toBe("BREAKFAST");
    expect(mealTypeForCook(8, ["DINNER"])).toBe("DINNER");
    expect(mealTypeForCook(17, ["BREAKFAST", "LUNCH"])).toBe("DINNER");
    expect(mealTypeForCook(12, [])).toBe("LUNCH");
    expect(mealTypeForCook(12)).toBe("LUNCH");
  });
});
