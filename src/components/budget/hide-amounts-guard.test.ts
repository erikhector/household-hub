// GAP-97: one budget component formatting money on its own would print its
// figure to someone who asked for amounts to be hidden. So everything under
// these folders formats money through createBudgetMoneyFormat or its hook
// (useBudgetMoneyFormat), and a new exception has to be added here on purpose.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const COMPONENTS = path.resolve(__dirname, "..");

const EXCEPTIONS = [
  // The chart's scale, which it masks itself.
  "charts/bar-chart.tsx",
  // Shop prices of single items, and percentages.
  "budget/cost-analyzer.tsx",
];

describe("money on the budget pages", () => {
  it("is never formatted without the viewer's Hide amounts choice", () => {
    const own = ["budget", "personal-budget", "charts"].flatMap((folder) =>
      readdirSync(path.join(COMPONENTS, folder))
        .filter((file) => file.endsWith(".tsx"))
        .map((file) => `${folder}/${file}`)
        .filter((file) =>
          /\bcreateMoneyFormat\(\w|new Intl\.NumberFormat\(|style: "currency"/.test(
            readFileSync(path.join(COMPONENTS, file), "utf8"),
          ),
        ),
    );
    expect(own.sort()).toEqual([...EXCEPTIONS].sort());
  });
});
