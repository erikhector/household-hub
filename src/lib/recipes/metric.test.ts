import { describe, expect, it } from "vitest";
import { hasFahrenheit, hasUsAmounts, toMetricAmount, withCelsius } from "./metric";

describe("toMetricAmount", () => {
  it.each([
    // Volumes: quarters of a dl, halves from 2 dl, litres from 10 dl.
    [1, "cup", 2.5, "dl"],
    [2, "cups", 5, "dl"],
    [0.5, "cup", 1.25, "dl"],
    [1 / 3, "cup", 0.75, "dl"],
    [0.25, "cup", 0.5, "dl"],
    [2, "fl oz", 0.5, "dl"],
    [4, "floz", 1.25, "dl"],
    [1, "pint", 4.5, "dl"],
    [2, "pints", 9.5, "dl"],
    [1, "quart", 9.5, "dl"],
    [2, "quarts", 1.9, "l"],
    [1, "gallon", 3.8, "l"],
    [2, "gallons", 7.6, "l"],
    // Weights.
    [1, "oz", 30, "g"],
    [8, "ounces", 225, "g"],
    [1, "ounce", 30, "g"],
    [1, "lb", 450, "g"],
    [0.5, "pound", 225, "g"],
    [3, "lbs", 1.35, "kg"],
    [5, "pounds", 2.25, "kg"],
    [1, " Cup ", 2.5, "dl"],
  ])("%d %s is %d %s", (quantity, unit, toQuantity, toUnit) => {
    expect(toMetricAmount(quantity, unit)).toEqual({ quantity: toQuantity, unit: toUnit });
  });

  it("keeps small amounts measurable, and never rounds one away", () => {
    expect(toMetricAmount(0.25, "oz")).toEqual({ quantity: 7, unit: "g" });
    expect(toMetricAmount(0.5, "fl oz")).toEqual({ quantity: 0.15, unit: "dl" });
    expect(toMetricAmount(0.01, "fl oz")).toEqual({ quantity: 0.05, unit: "dl" });
    expect(toMetricAmount(0.01, "oz")).toEqual({ quantity: 1, unit: "g" });
  });

  it("moves to the bigger unit when rounding reaches it", () => {
    // 9.84 dl and 998 g.
    expect(toMetricAmount(4.1, "cups")).toEqual({ quantity: 1, unit: "l" });
    expect(toMetricAmount(2.2, "lb")).toEqual({ quantity: 1, unit: "kg" });
  });

  it("rounds a scaled amount once, after scaling", () => {
    // 1/3 cup for 4 cooked for 12: 2.4 dl, not three times the rounded 0.75.
    expect(toMetricAmount((1 / 3) * 3, "cup")).toEqual({ quantity: 2.5, unit: "dl" });
    // 1 lb for 4 cooked for 2 and for 10.
    expect(toMetricAmount(1 * (2 / 4), "lb")).toEqual({ quantity: 225, unit: "g" });
    expect(toMetricAmount(1 * (10 / 4), "lb")).toEqual({ quantity: 1.15, unit: "kg" });
  });

  it.each(["tsp", "tbsp", "msk", "krm", "pinch", "pcs", "clove", "can", "dl", "l", "ml", "g", "kg", "smidgen", ""])(
    "leaves %j alone",
    (unit) => {
      expect(toMetricAmount(2, unit)).toBeNull();
    },
  );

  it("has nothing to convert without an amount", () => {
    expect(toMetricAmount(0, "cup")).toBeNull();
    expect(toMetricAmount(NaN, "cup")).toBeNull();
  });
});

describe("withCelsius", () => {
  it.each([
    ["Bake at 350°F for 30 minutes.", "Bake at 175°C for 30 minutes."],
    ["Bake at 350 degrees F.", "Bake at 175°C."],
    ["Bake at 350 degrees Fahrenheit.", "Bake at 175°C."],
    ["Preheat to 425 °F", "Preheat to 220°C"],
    ["Preheat to 400ºF, then 325˚F", "Preheat to 205°C, then 165°C"],
    ["Preheat to 400℉", "Preheat to 205°C"],
    ["Preheat to 350F", "Preheat to 175°C"],
    ["Preheat to 350 F.", "Preheat to 175°C."],
    ["Preheat to 350 Fahrenheit", "Preheat to 175°C"],
    ["A 350-degree F oven", "A 175°C oven"],
    ["Värm ugnen till 350 grader Fahrenheit", "Värm ugnen till 175°C"],
    ["Until it reads 165°F", "Until it reads 75°C"],
    ["Water at 98.6°F", "Water at 35°C"],
    ["Keep under 40°F", "Keep under 5°C"],
    ["Freeze at 0°F", "Freeze at -20°C"],
  ])("%s", (step, expected) => {
    expect(withCelsius(step)).toBe(expected);
  });

  it.each([
    ["Bake at 350-375°F", "Bake at 175-190°C"],
    ["Bake at 350° to 375°F", "Bake at 175 to 190°C"],
    ["Bake at 350°F to 375°F", "Bake at 175°C to 190°C"],
    ["Between 325 and 350 degrees F", "Between 165 and 175°C"],
    ["Bake at 325 degrees to 350 degrees F", "Bake at 165 to 175°C"],
    ["Bake at 325/350°F", "Bake at 165/175°C"],
    // Both ends round to the same 5.
    ["Cook to 145–150°F", "Cook to 65°C"],
    ["Gas mark 4 or 350°F", "Gas mark 4 or 175°C"],
    ["Gas 4/350°F", "Gas 4/175°C"],
  ])("reads a range or a choice: %s", (step, expected) => {
    expect(withCelsius(step)).toBe(expected);
  });

  it.each([
    ["Lower the heat by 25°F", "Lower the heat by 15°C"],
    ["Bake 25 degrees F lower", "Bake 15°C lower"],
    ["Stay within 5°F", "Stay within 5°C"],
    ["Stay within 5°F of 165°F", "Stay within 5°C of 75°C"],
    // The change verb alone says it, with or without "by".
    ["Reduce the oven temperature 25°F and bake 10 minutes more", "Reduce the oven temperature 15°C and bake 10 minutes more"],
    ["Lower the heat 25 degrees F for a glass pan", "Lower the heat 15°C for a glass pan"],
    ["Raise the oven temperature 50°F", "Raise the oven temperature 30°C"],
    ["Decrease oven temp about 25°F.", "Decrease oven temp about 15°C."],
    ["Increase the heat another 25°F, then bake", "Increase the heat another 15°C, then bake"],
    ["Turn the oven down 25°F", "Turn the oven down 15°C"],
    ["Turn up the heat 50°F", "Turn up the heat 30°C"],
    ["Add 25°F for a metal pan", "Add 15°C for a metal pan"],
    ["Raise the heat in 25°F increments", "Raise the heat in 15°C increments"],
    ["Reduce heat 25°F every 10 minutes", "Reduce heat 15°C every 10 minutes"],
    ["Bake at 400°F, then reduce the heat 25°F", "Bake at 205°C, then reduce the heat 15°C"],
    ["Raise the oven temperature 25°F to 375°F", "Raise the oven temperature 15°C to 190°C"],
    ["Reduce the heat from 375°F by 25°F", "Reduce the heat from 190°C by 15°C"],
    ["Reduce heat by up to 25°F", "Reduce heat by up to 15°C"],
    ["Reduce the heat by at least 25°F", "Reduce the heat by at least 15°C"],
    // Past the size a bare number is trusted at, "by" still says it.
    ["Reduce the oven temperature by 100°F", "Reduce the oven temperature by 55°C"],
    ["Bake 100°F lower", "Bake 55°C lower"],
    ["Set the oven 25°F below the usual", "Set the oven 15°C below the usual"],
    ["A 25°F drop is fine", "A 15°C drop is fine"],
    // Both ends of a range are differences, however far apart.
    ["Reduce the heat 25-50°F", "Reduce the heat 15-30°C"],
    ["Lower the heat by 10 to 25°F", "Lower the heat by 5 to 15°C"],
    ["Lower the heat by between 25 and 50°F", "Lower the heat by between 15 and 30°C"],
    ["Reduce the oven temperature by 25°F to 50°F", "Reduce the oven temperature by 15°C to 30°C"],
    ["Reduce the heat 25°F or 50°F", "Reduce the heat 15°C or 30°C"],
    ["Bake at 350°F or 25°F lower in a fan oven", "Bake at 175°C or 15°C lower in a fan oven"],
    ["Sänk värmen med 25°F till 50°F", "Sänk värmen med 15°C till 30°C"],
    ["Sänk värmen 25°F", "Sänk värmen 15°C"],
    ["Höj ugnstemperaturen med 50°F", "Höj ugnstemperaturen med 30°C"],
    ["Minska värmen med upp till 25°F", "Minska värmen med upp till 15°C"],
  ])("converts a difference without the offset: %s", (step, expected) => {
    expect(withCelsius(step)).toBe(expected);
  });

  it.each([
    ["En ugn med 350°F", "En ugn med 175°C"],
    // A change verb with the new temperature, not the size of the change.
    ["Reduce the heat to 325°F", "Reduce the heat to 165°C"],
    ["Reduce the heat to 40°F", "Reduce the heat to 5°C"],
    ["Lower the temperature to about 70°F", "Lower the temperature to about 20°C"],
    ["Raise the dough's temperature to 75°F", "Raise the dough's temperature to 25°C"],
    ["Sänk temperaturen till 40°F", "Sänk temperaturen till 5°C"],
    ["Reduce the heat and hold at 70°F", "Reduce the heat and hold at 20°C"],
    ["Lower the heat, 325°F, and bake", "Lower the heat, 165°C, and bake"],
    ["Reduce oven temperature 325°F", "Reduce oven temperature 165°C"],
    ["Reduce the oven from 400 to 350°F", "Reduce the oven from 205 to 175°C"],
    ["Add the yeast to 110°F water", "Add the yeast to 45°C water"],
    ["Add 110°F water", "Add 45°C water"],
    // An unrelated change verb in the instruction before.
    ["Höj värmen och grädda i ugn med 350°F", "Höj värmen och grädda i ugn med 175°C"],
    ["Minska farten och blanda med 110°F vatten", "Minska farten och blanda med 45°C vatten"],
    ["Höj värmen sedan grädda i ugn med 350°F", "Höj värmen sedan grädda i ugn med 175°C"],
    ["Öka mängden med 110°F vatten", "Öka mängden med 45°C vatten"],
    ["Reduce the speed then bake at 350°F", "Reduce the speed then bake at 175°C"],
    // The unit on both ends.
    ["Store between 35°F and 40°F", "Store between 0°C and 5°C"],
    ["Rise at 70°F to 80°F", "Rise at 20°C to 25°C"],
    ["Cool from 375°F to 70°F", "Cool from 190°C to 20°C"],
    // Low, but plainly a temperature.
    ["Let it rise at 75°F", "Let it rise at 25°C"],
    ["Chill until it reaches 40°F", "Chill until it reaches 5°C"],
    ["Refrigerate (40°F or below)", "Refrigerate (5°C or below)"],
    ["Bring to room temperature (70°F)", "Bring to room temperature (20°C)"],
    ["Store between 35 and 40°F", "Store between 0 and 5°C"],
    ["When the oil is at 165°F lower the heat", "When the oil is at 75°C lower the heat"],
    ["When it hits 165°F increase the heat", "When it hits 75°C increase the heat"],
    ["When the milk is 165°F lower the heat", "When the milk is 75°C lower the heat"],
    ["Pour the 110°F milk over", "Pour the 45°C milk over"],
    ["Cook until it reads 165°F more or less", "Cook until it reads 75°C more or less"],
  ])("converts a temperature with the offset: %s", (step, expected) => {
    expect(withCelsius(step)).toBe(expected);
  });

  it.each([
    // A low number the text doesn't say is a temperature or a difference.
    "Ovens can run 25°F hot",
    "Your oven may be as much as 50°F off",
    "Bake with a tolerance of ±25°F",
    "Adjust the oven from 25 to 50°F",
    "Reduce the heat up to 25°F",
    "Set the oven to 25°F below the usual",
    "Keep at 40°F more than 2 hours",
    "Bake at 100°F lower",
    "Set the oven to 25°F under the usual",
    "Reduce 40°F stock",
    "Add 70°F water",
    "Lower the eggs into 40°F water",
    "Blanda med 70°F vatten",
    // Both ends or neither.
    "The temperature will rise 5°F to 10°F as it rests",
    "The temperature will rise from 5 to 10°F",
    "Water should be 70°F to 75°F",
    "Drop the temperature from 75°F to 40°F",
    "Freeze at 0°F to -10°F",
    "Bake at 350°F to 375 degrees",
    "Chill at 40°F or 10°F lower",
    "Chill at 25 or 50°F",
    "Bake at 350°F to 375°F (175-190°C)",
    // The change, or the new temperature?
    "Reduce the heat by 50°F to 100°F",
    "Reduce the heat by 25 degrees to 325°F",
    "Reduce the heat 150°F",
    // No clear F.
    "Bake at 350 for 30 minutes",
    "Bake at 350° for 30 minutes",
    "Bake at 350 degrees for 30 minutes",
    "Bake at 175°C",
    "Add 350 flour tortillas",
    "Fold in 2 F",
    "Use 350 Freezer bags",
    // Amounts in the steps stay as written.
    "Add 2 cups of flour and 8 oz of butter",
    // The author already gave the Celsius.
    "Bake at 350°F (175°C)",
    "Bake at 350°F/180°C/gas 4",
    "Bake at 180°C (350°F)",
    "Bake at 180C/350F",
    "Bake at 350-375°F (175-190°C)",
    "Bake at 350 degrees F (about 175 degrees C)",
    // Not cooking temperatures the text makes clear.
    "Freeze at -10°F",
    "Keep between 0 and 40°F",
    "Mix 1,000°F",
    "",
  ])("leaves %j as written", (step) => {
    expect(withCelsius(step)).toBe(step);
  });

  it("converts the other temperatures in a step that has one in both", () => {
    expect(withCelsius("Sear at 450°F, then bake at 350°F (175°C)")).toBe("Sear at 230°C, then bake at 350°F (175°C)");
  });
});

describe("what the switch is shown for", () => {
  it("finds a US amount among metric ones", () => {
    expect(hasUsAmounts([{ quantity: 3, unit: "dl" }, { quantity: 1, unit: "lb" }])).toBe(true);
    expect(hasUsAmounts([{ quantity: 3, unit: "dl" }, { quantity: 1, unit: "tbsp" }, { quantity: 0, unit: "cup" }])).toBe(false);
    expect(hasUsAmounts([])).toBe(false);
  });

  it("finds a Fahrenheit temperature in the steps", () => {
    expect(hasFahrenheit(["Mix", "Bake at 350°F"])).toBe(true);
    expect(hasFahrenheit(["Mix", "Bake at 350°F (175°C)", "Rest at 20°C"])).toBe(false);
  });
});
