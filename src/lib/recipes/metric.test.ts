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
    ["En ugn med 350°F", "En ugn med 175°C"],
  ])("converts a difference without the offset: %s", (step, expected) => {
    expect(withCelsius(step)).toBe(expected);
  });

  it.each([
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
