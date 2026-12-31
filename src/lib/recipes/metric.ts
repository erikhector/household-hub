import { canonicalUnit, convertQuantity } from "@/lib/units";

// GAP-115: a US recipe's amounts and oven temperatures as a metric kitchen
// measures them, for reading only. The recipe's sheet and Cook mode show
// these on request; nothing here feeds a save, the pantry, a shopping list
// or what cooking deducts, which all keep the recipe's own units. Volume
// never becomes weight (see units.ts), and spoons stay spoons: a Swedish
// kitchen has them too.

const US_VOLUMES = new Set(["cup", "fl oz", "floz", "pint", "pints", "quart", "quarts", "gallon", "gallons"]);
const US_WEIGHTS = new Set(["oz", "lb"]);

type Amount = { quantity: number; unit: string };

/** To the nearest `step`, without float drift (0.15, not 0.15000000000000002).
 * Never down to nothing: a trace of something is still in the recipe. */
function roundToStep(value: number, step: number): number {
  return Number((Math.max(1, Math.round(value / step)) * step).toFixed(2));
}

// Steps a dl set or a jug can hit: quarters of a dl up to 2 dl, halves up to
// a litre, then whole dl. Below a quarter dl a step is 5 ml (one teaspoon),
// or a splash (half a fl oz) would nearly double.
function metricVolume(dl: number): Amount {
  const rounded = roundToStep(dl, dl < 0.25 ? 0.05 : dl < 2 ? 0.25 : dl < 10 ? 0.5 : 1);
  return rounded < 10 ? { quantity: rounded, unit: "dl" } : { quantity: roundToStep(rounded / 10, 0.1), unit: "l" };
}

// Single grams only while they matter (¼ oz of yeast is 7 g), then what a
// kitchen scale is read to.
function metricWeight(g: number): Amount {
  if (g >= 1000) return { quantity: roundToStep(g / 1000, 0.05), unit: "kg" };
  const rounded = roundToStep(g, g < 25 ? 1 : g < 250 ? 5 : 10);
  return rounded < 1000 ? { quantity: rounded, unit: "g" } : { quantity: 1, unit: "kg" };
}

/** A US amount in dl/l or g/kg, or null when there is nothing to convert:
 * a metric, spoon, counted or unknown unit, or no amount. Pass the amount
 * as shown (already scaled to the portions), so it's rounded only once. */
export function toMetricAmount(quantity: number, unit: string): Amount | null {
  if (!(quantity > 0)) return null;
  const canonical = canonicalUnit(unit);
  if (US_VOLUMES.has(canonical)) return metricVolume(convertQuantity(quantity, canonical, "dl")!);
  if (US_WEIGHTS.has(canonical)) return metricWeight(convertQuantity(quantity, canonical, "g")!);
  return null;
}

const NUMBER = String.raw`\d{1,4}(?:[.,]\d{1,2})?(?!\d)`;
const DEGREE = String.raw`(?:\s*[°º˚]|[\s-]*(?:[Dd]egrees?|DEGREES?|deg\.?|grader))`;
// Fahrenheit has to be said: a degree sign or word followed by F, the word
// itself, or a bare capital F ("350F"), which only counts after three digits.
const FAHRENHEIT_UNIT = String.raw`(?:${DEGREE}\s*[Ff]|${DEGREE}?\s*(?:[Ff]ahrenheit|FAHRENHEIT)|\s*℉|(?<bare>\s?F))(?![\p{L}\p{N}])`;
// "350°F", or a range or choice whose unit is said once ("350–375°F").
const FAHRENHEIT = new RegExp(
  String.raw`(?<![\p{L}\p{N}.,])(?:(?<first>${NUMBER})${DEGREE}?(?<sep>\s*(?:[-–—/]|\b(?:to|till|or|eller|and|och)\b)\s*))?(?<last>${NUMBER})${FAHRENHEIT_UNIT}`,
  "gu",
);

// A Celsius figure right beside it: the author already wrote both.
const CELSIUS_UNIT = String.raw`${DEGREE}?\s*(?:C|[Cc]elsius)(?![\p{L}\p{N}])`;
const CELSIUS_BEFORE = new RegExp(String.raw`\d${CELSIUS_UNIT}\s*[(/,;–—-]?\s*(?:or|eller)?\s*$`, "u");
const CELSIUS_AFTER = new RegExp(
  String.raw`^\s*[(/,;–—-]?\s*(?:(?:or|eller|about|ca\.?)\s+)?(?:${NUMBER}${DEGREE}?\s*(?:[-–—]|to|till)\s*)?${NUMBER}${CELSIUS_UNIT}`,
  "u",
);

// "Lower the heat by 25°F" is a difference, without the 32-degree offset.
// Capped, because "med" is also Swedish for "with".
const DIFFERENCE_BEFORE = /(?<!\p{L})(?:by|within|med)\s+(?:(?:about|another|ca|cirka)\s+)?$/iu;
const DIFFERENCE_AFTER = /^\s+(?:lower|higher|less|more|hotter|cooler|lägre|högre)(?!\p{L})/iu;
const MAX_DIFFERENCE = 75;
// "-10°F" is a freezer's; "Oven -350°F" is a dash. Below freezing is no
// cooking temperature, so it stays as written.
const MINUS_BEFORE = /(?:^|[\s(])[-−]$/u;

const nearestFive = (value: number) => Math.round(value / 5) * 5;

/** A step with its Fahrenheit temperatures in Celsius, to the nearest 5.
 * Everything else in the text is left as written, and so is a temperature
 * with no clear F or already given in Celsius beside it. */
export function withCelsius(step: string): string {
  return step.replace(FAHRENHEIT, (match, ...args) => {
    const groups = args.at(-1) as Record<string, string | undefined>;
    const offset = args.at(-3) as number;
    const before = step.slice(0, offset);
    const after = step.slice(offset + match.length);
    if (CELSIUS_BEFORE.test(before) || CELSIUS_AFTER.test(after)) return match;

    const last = Number(groups.last!.replace(",", "."));
    if (last < 100 && (groups.bare !== undefined || MINUS_BEFORE.test(before))) return match;
    const isDifference = last <= MAX_DIFFERENCE && (DIFFERENCE_BEFORE.test(before) || DIFFERENCE_AFTER.test(after));
    const celsius = (value: number) =>
      isDifference ? Math.max(5, nearestFive((value * 5) / 9)) : nearestFive(((value - 32) * 5) / 9);

    const end = celsius(last);
    if (groups.first === undefined) return `${end}°C`;
    const first = Number(groups.first.replace(",", "."));
    // Far apart, the first number isn't a temperature on the same scale:
    // "gas mark 4 or 350°F", "180/350°F". Convert the second alone when the
    // text gives a choice; otherwise ("0 to 40°F") leave it all as written.
    if (first < last * 0.6) {
      return /\/|or|eller/.test(groups.sep!) ? `${match.slice(0, match.indexOf(groups.sep!))}${groups.sep}${end}°C` : match;
    }
    const start = celsius(first);
    return start === end ? `${end}°C` : `${start}${groups.sep}${end}°C`;
  });
}

/** Whether "Show in metric" would change anything in these ingredients. */
export function hasUsAmounts(ingredients: readonly Amount[]): boolean {
  return ingredients.some(({ quantity, unit }) => toMetricAmount(quantity, unit) !== null);
}

/** Whether "Show in metric" would change anything in these steps. */
export function hasFahrenheit(steps: readonly string[]): boolean {
  return steps.some((step) => withCelsius(step) !== step);
}
