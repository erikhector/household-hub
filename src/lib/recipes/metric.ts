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
const fahrenheitUnit = (bare: string) =>
  String.raw`(?:${DEGREE}\s*[Ff]|${DEGREE}?\s*(?:[Ff]ahrenheit|FAHRENHEIT)|\s*℉|(?<${bare}>\s?F))(?![\p{L}\p{N}])`;
const SEPARATOR = String.raw`\s*(?:[-–—/]|\b(?:to|till|or|eller|and|och|up\s+to|upp\s+till)\b(?:\s+(?:up\s+to|upp\s+till|about|around|even|ca|cirka)\b)?)\s*`;
// "350°F", or a range or choice, with the unit said once ("350–375°F") or
// on both numbers ("350°F to 375°F"), read together so both ends agree.
const FAHRENHEIT = new RegExp(
  String.raw`(?<![\p{L}\p{N}.,])(?:(?<first>${NUMBER})(?:(?<unit>${fahrenheitUnit("firstBare")})|${DEGREE})?(?<sep>${SEPARATOR}))?(?<last>${NUMBER})${fahrenheitUnit("bare")}`,
  "gu",
);
// The other end of a range that isn't clearly Fahrenheit ("350°F to 375",
// "0°F to -10°F"). Converting this end alone would mix the units.
const HALF_A_RANGE = new RegExp(
  String.raw`^${SEPARATOR}(?:[-−]\d|${NUMBER}(?:${DEGREE}|\s*(?:$|[.,;:)])))`,
  "u",
);

// A Celsius figure right beside it: the author already wrote both.
const CELSIUS_UNIT = String.raw`${DEGREE}?\s*(?:C|[Cc]elsius)(?![\p{L}\p{N}])`;
const CELSIUS_BEFORE = new RegExp(String.raw`\d${CELSIUS_UNIT}\s*[(/,;–—-]?\s*(?:or|eller)?\s*$`, "u");
const CELSIUS_AFTER = new RegExp(
  String.raw`^\s*[(/,;–—-]?\s*(?:(?:or|eller|about|ca\.?)\s+)?(?:${NUMBER}${DEGREE}?\s*(?:[-–—]|to|till)\s*)?${NUMBER}${CELSIUS_UNIT}`,
  "u",
);

// "Lower the heat by 25°F" is a difference, without the 32-degree offset, and
// mixing the two up gives a sub-zero oven. High numbers are temperatures
// unless the text says otherwise. A low one can be either, so it converts
// only when the words around it say which, and is left as written if not.
const MAX_BARE_DIFFERENCE = 75;
// No oven change is this big, and few cooking temperatures are this low.
const MIN_OVEN = 200;

/** A pattern where << and >> are the start and end of a word: \b is ASCII
 * only and would split "höj". */
const words = (pattern: string) =>
  new RegExp(
    pattern.replaceAll("<<", String.raw`(?<![\p{L}\p{N}])`).replaceAll(">>", String.raw`(?![\p{L}\p{N}])`),
    "iu",
  );

// "by about 25°F", "at least 40°F". "Up to" is only safe after "by":
// "raise the heat up to 50°F" can mean either.
const ABOUT = String.raw`(?:(?:about|around|roughly|approximately|only|just|another|an\s+(?:additional|extra)|a\s+further|at\s+(?:least|most)|no\s+more\s+than|as\s+much\s+as|between|ca\.?|cirka|ungefär|ytterligare|minst|högst|mellan)\s+)*`;
const UP_TO = String.raw`(?:(?:up\s+to|upp\s+till)\s+)?`;

const TURN = String.raw`turn(?:ing|ed)?(?=[^.,;]*\s(?:up|down)\s)|vrid(?=[^.,;]*\s(?:upp|ner|ned)\s)`;
const CHANGE_VERB = String.raw`(?:reduc(?:e|es|ed|ing)|lower(?:s|ed|ing)?|decreas(?:e|es|ed|ing)|drop(?:s|ped|ping)?|rais(?:e|es|ed|ing)|increas(?:e|es|ed|ing)|add(?:s|ed|ing)?|${TURN}|sänk(?:a|er|t)?|höj(?:a|er|t)?|minska[rt]?|öka[rt]?)`;
const HEAT_WORD = String.raw`(?:the|your|it|up|down|in|oven(?:['’]s)?|temperature|temp\.?|heat|setting|thermostat|upp|ner|ned|ugnen|ugnens|ugnsvärmen|ugnstemperaturen|värmen|temperaturen)`;

// "by 25°F", also above the low numbers after a change verb. "Med" is also
// Swedish for "with", so it needs the verb, in the same instruction ("höj
// värmen och grädda med…" is two), and no noun after the number.
const SAME_INSTRUCTION = String.raw`(?:(?!\s(?:and|then|before|while|when|until|och|sedan|så|innan|medan|när|tills)\s)[^.,;:()!?&])*`;
const BY = words(String.raw`<<(?:by|within)\s+${UP_TO}${ABOUT}$`);
const CHANGE_BY = words(String.raw`<<${CHANGE_VERB}>>${SAME_INSTRUCTION}\s(?<by>by|med)\s+${UP_TO}${ABOUT}$`);
// "Reduce the oven temperature 25°F": only heat words in between, and the
// clause goes on or ends after it. "Add 70°F water" is a temperature.
const CHANGE_BARE = words(String.raw`<<${CHANGE_VERB}>>\s+(?:${HEAT_WORD}\s+)*${ABOUT}$`);
const CLAUSE_GOES_ON = words(
  String.raw`^\s*(?:$|[.,;:!?()–—]|(?:and|or|for|if|when|while|after|during|until|then|to|from|every|per|each|halfway|again|increments|intervals|steps|och|eller|för|om|när|medan|efter|tills|sedan|till|från|var|varje)>>)`,
);
// "Bake 25°F lower", but not "at 165°F lower the heat". "25°F more" and "a
// 25°F drop" only when nothing makes the number a temperature ("at 40°F more
// than 2 hours").
const NOT_AN_ORDER = String.raw`(?!\s+(?:the\s+(?:heat|oven|temperature)|heat|oven|temperature|rack|shelf))`;
const COMPARED = words(String.raw`^\s+(?:lower|higher|hotter|cooler|lägre|högre)>>${NOT_AN_ORDER}`);
const COMPARED_LOOSELY = words(String.raw`^\s+(?:less|more(?!\s+or\s)|below|above|drop|reduction|decrease|increase|difference)>>${NOT_AN_ORDER}`);

// What makes a low number a temperature: "to 40°F", "below 40°F", or, with
// no talk of a change in the clause, "reaches 40°F" and "from 40°F".
const AT = words(String.raw`<<(?:at|(?<!\b(?:up|upp|close)\s)(?:to|till)|below|under|above|vid)\s+${ABOUT}$`);
const READS = words(String.raw`(?:<<(?:from|från|between|mellan|until|reach(?:es)?|reads?|registers?|hits?)\s+${ABOUT}|<<(?:room\s+temperature|rumstemperatur)[\s(,:]+${ABOUT})$`);
const OR_BELOW = words(String.raw`^\s+(?:or|eller)\s+(?:below|under|colder|above|warmer|kallare|varmare)>>`);
const CHANGE_TALK = words(String.raw`<<(?:${CHANGE_VERB}>>|adjust|vary|varies|chang|differ|ris(?:e|es|ing)>>|climb|fall|swing|fluctuat|subtract|cut>>|go\s+(?:up|down)>>|off>>|justera|ändra|varier|stig|sjunk)`);
// "Runs 25°F hot", "to 25°F under the usual", "at 5°F per minute".
const OVEN_IS_OFF = words(String.raw`^\s+(?:too|off|out|hot|cold|under|over|per|fel)>>`);

type Reading = "temperature" | "difference" | null;

/** Whether a Fahrenheit number is a temperature or a change of one, from the
 * words around it. Null when they don't settle it. */
function readFahrenheit(value: number, before: string, after: string): Reading {
  const low = value <= MAX_BARE_DIFFERENCE;
  const isAt = AT.test(before);
  const isGiven = isAt || READS.test(before);
  const changeBy = CHANGE_BY.exec(before)?.groups!.by.toLowerCase();
  if (changeBy === "by" || (changeBy === "med" && CLAUSE_GOES_ON.test(after))) {
    return value < MIN_OVEN ? "difference" : null;
  }
  if (low && BY.test(before)) return "difference";
  if (value < MIN_OVEN) {
    if (COMPARED.test(after)) return low || !isGiven ? "difference" : null;
    if (COMPARED_LOOSELY.test(after)) return low && !isGiven ? "difference" : null;
    // "Reduce the heat 150°F" may mean "to".
    if (CHANGE_BARE.test(before) && CLAUSE_GOES_ON.test(after)) return low ? "difference" : null;
  }
  if (!low) return "temperature";
  if (OVEN_IS_OFF.test(after)) return null;
  if (isAt) return "temperature";
  const clause = before.split(/[.;:!?]\s/).at(-1)!;
  return !CHANGE_TALK.test(clause) && (READS.test(before) || OR_BELOW.test(after)) ? "temperature" : null;
}

// "-10°F" is a freezer's; "Oven -350°F" is a dash. Below freezing is no
// cooking temperature, so it stays as written.
const MINUS_BEFORE = /(?:^|[\s(])[-−]$/u;

const nearestFive = (value: number) => Math.round(value / 5) * 5;

const toCelsius = (value: number, reading: Reading) =>
  reading === "difference" ? Math.max(5, nearestFive((value * 5) / 9)) : nearestFive(((value - 32) * 5) / 9);

/** Two Fahrenheit numbers joined by a range or a choice. Both convert or
 * neither does, so one range never shows two units. */
function convertPair(
  match: string,
  { first, last, sep, bothUnits }: { first: number; last: number; sep: string; bothUnits: boolean },
  before: string,
  after: string,
): string {
  const high = Math.max(first, last);
  const farApart = Math.min(first, last) < high * 0.6;

  // Too far apart to be one range, the two may say different things:
  // "raise it 25°F to 375°F", "at 350°F or 25°F lower".
  if (farApart && high > MAX_BARE_DIFFERENCE && (bothUnits || last < first)) {
    const start = readFahrenheit(first, before, match.slice(match.indexOf(sep)) + after);
    const end = readFahrenheit(last, before + match.slice(0, match.indexOf(sep)) + sep, after);
    if (start === null || end === null) return match;
    // "by 50°F to 100°F": a range, or a change and its target?
    if (start === "difference" && last < MIN_OVEN) return match;
    return `${toCelsius(first, start)}°C${sep}${toCelsius(last, end)}°C`;
  }

  const reading = readFahrenheit(high, before, after);
  // "At 40°F or 10°F lower" is a temperature and a change.
  const isMixed = (AT.test(before) || READS.test(before)) && (COMPARED.test(after) || COMPARED_LOOSELY.test(after));
  if (reading === null || isMixed) return match;
  if (farApart && !bothUnits) {
    if (reading === "temperature") {
      // The first isn't a temperature on the same scale: "gas mark 4 or
      // 350°F", "180/350°F". Convert the second alone when the text gives a
      // choice; otherwise ("0 to 40°F", "25 or 50°F") leave it as written.
      return last >= MIN_OVEN && /\/|or|eller/.test(sep) ? `${match.slice(0, match.indexOf(sep))}${sep}${toCelsius(last, reading)}°C` : match;
    }
    // "By 25 degrees to 150°F" may be a change and its target.
    if (last > MAX_BARE_DIFFERENCE && /to|till/.test(sep)) return match;
  }
  const start = toCelsius(first, reading);
  const end = toCelsius(last, reading);
  return start === end ? `${end}°C` : `${start}${bothUnits ? "°C" : ""}${sep}${end}°C`;
}

/** A step with its Fahrenheit temperatures in Celsius, to the nearest 5.
 * Everything else in the text is left as written, and so is a temperature
 * with no clear F, already given in Celsius beside it, or low enough to be a
 * change of temperature when the text doesn't say which it is. */
export function withCelsius(step: string): string {
  return step.replace(FAHRENHEIT, (match, ...args) => {
    const groups = args.at(-1) as Record<string, string | undefined>;
    const offset = args.at(-3) as number;
    const before = step.slice(0, offset);
    const after = step.slice(offset + match.length);
    if (CELSIUS_BEFORE.test(before) || CELSIUS_AFTER.test(after) || HALF_A_RANGE.test(after)) return match;

    const last = Number(groups.last!.replace(",", "."));
    if (last < 100 && (groups.bare !== undefined || MINUS_BEFORE.test(before))) return match;
    if (groups.first === undefined) {
      const reading = readFahrenheit(last, before, after);
      return reading === null ? match : `${toCelsius(last, reading)}°C`;
    }
    const first = Number(groups.first.replace(",", "."));
    if (first < 100 && groups.firstBare !== undefined) return match;
    return convertPair(match, { first, last, sep: groups.sep!, bothUnits: groups.unit !== undefined }, before, after);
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
