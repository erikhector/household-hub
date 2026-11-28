import { describe, expect, it } from "vitest";
import { mealTypeForHour } from "@/app/dashboard/meal-planning/meal-types";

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
