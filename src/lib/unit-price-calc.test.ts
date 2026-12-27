import { describe, expect, it } from "vitest";
import { computeItemPriceTrends, unitPricesByItem, type PurchaseRow } from "@/lib/unit-price-calc";

const day = (n: number) => new Date(2026, 0, n);

function row(overrides: Partial<PurchaseRow>): PurchaseRow {
  return {
    inventoryItemId: "milk",
    itemName: "Milk",
    price: 15,
    quantity: 1,
    unit: "pcs",
    store: "ICA",
    date: day(1),
    ...overrides,
  };
}

/** The unit prices of a single item's rows, oldest first. */
const prices = (rows: PurchaseRow[]) => unitPricesByItem(rows)[0].points.map((p) => p.price);

describe("unitPricesByItem", () => {
  it("divides each line's price by its quantity", () => {
    expect(prices([row({}), row({ price: 30, quantity: 2, date: day(2) })])).toEqual([15, 15]);
  });

  it("puts 500 g for 30 and 1 kg for 60 at the same price, whichever is newest", () => {
    const small = row({ price: 30, quantity: 500, unit: "g" });
    const large = row({ price: 60, quantity: 1, unit: "kg" });
    for (const rows of [
      [small, { ...large, date: day(2) }],
      [large, { ...small, date: day(2) }],
    ]) {
      expect(unitPricesByItem(rows)[0].unit).toBe("kg");
      expect(prices(rows)).toEqual([60, 60]);
    }
  });

  it("shows ml as per l, and keeps any other unit as the newest row has it", () => {
    const [item] = unitPricesByItem([row({ price: 12, quantity: 200, unit: "ml" })]);
    expect(item).toMatchObject({ unit: "l", points: [{ price: 60, quantity: 0.2 }] });
    expect(unitPricesByItem([row({ price: 12, quantity: 2, unit: "dl" })])[0].unit).toBe("dl");
  });

  it("ignores rows without a usable quantity or unit", () => {
    expect(
      prices([
        row({ price: 99, quantity: null }),
        row({ price: 99, quantity: 0 }),
        row({ price: 99, unit: null }),
        row({ price: 99, unit: " " }),
        row({ price: 0 }),
        row({ price: 15 }),
      ]),
    ).toEqual([15]);
  });

  it("goes by the newest usable row's unit and leaves out what doesn't convert to it", () => {
    const [item] = unitPricesByItem([
      row({ price: 20, quantity: 1, unit: "pcs", date: day(1) }),
      row({ price: 40, quantity: 2, unit: "l", date: day(2) }),
      row({ price: 99, quantity: null, unit: "pcs", date: day(3) }),
    ]);
    expect(item.unit).toBe("l");
    expect(item.points.map((p) => p.price)).toEqual([20]);
    expect(item.points[0].quantity).toBe(2);
  });

  it("counts different spellings of one unit as the same", () => {
    expect(prices([row({ unit: "st" }), row({ unit: "PCS", price: 16, date: day(2) })])).toEqual([15, 16]);
  });

  it("orders by date whatever order the rows come in", () => {
    expect(prices([row({ price: 20, date: day(5) }), row({ price: 10, date: day(1) })])).toEqual([10, 20]);
  });

  it("keeps items apart and leaves out one with nothing usable", () => {
    const items = unitPricesByItem([
      row({}),
      row({ inventoryItemId: "bread", itemName: "Bread", price: 30, unit: "bag" }),
      row({ inventoryItemId: "old", itemName: "Old", quantity: null, unit: null }),
    ]);
    expect(items.map((i) => [i.name, i.unit, i.points.length])).toEqual([
      ["Milk", "pcs", 1],
      ["Bread", "bag", 1],
    ]);
  });
});

describe("computeItemPriceTrends", () => {
  const trends = (rows: PurchaseRow[]) => computeItemPriceTrends(unitPricesByItem(rows));

  it("reads 1 for 15 then 2 for 30 as no change", () => {
    const result = trends([
      row({}),
      row({ date: day(2) }),
      row({ price: 30, quantity: 2, date: day(3) }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].changePercent).toBe(0);
  });

  it("is exactly 0 when only the division differs in its last decimal", () => {
    // 4.2 / 3 is 1.4000000000000001 in floating point.
    const [trend] = trends([
      row({ price: 1.4 }),
      row({ price: 1.4, date: day(2) }),
      row({ price: 4.2, quantity: 3, date: day(3) }),
    ]);
    expect(trend.points[2].price).not.toBe(1.4);
    expect(trend.changePercent).toBe(0);
  });

  // The sparkline stretches whatever spread it gets to its full height, so an
  // unchanged price has to reach it as equal numbers, not as nearly equal ones.
  it.each([
    ["1.40, 1.40, then 3 for 4.20", [row({ price: 1.4 }), row({ price: 1.4 }), row({ price: 4.2, quantity: 3 })]],
    ["19.90, 19.90, then 3 for 59.70", [row({ price: 19.9 }), row({ price: 19.9 }), row({ price: 59.7, quantity: 3 })]],
    [
      // 52.00 for 437 g reads back as 118.993 per kg.
      "119 per kg, then 437 g of it rounded to 52.00",
      [
        row({ price: 119, unit: "kg" }),
        row({ price: 119, unit: "kg" }),
        row({ price: 52, quantity: 437, unit: "g" }),
      ],
    ],
  ])("draws an unchanged price as a flat line: %s", (_, rows) => {
    const [trend] = trends(rows);
    expect(new Set(trend.points.map((p) => p.price)).size).toBeGreaterThan(1);
    expect(trend.chartPrices).toHaveLength(3);
    expect(new Set(trend.chartPrices).size).toBe(1);
    // Can be -0, which the card's number format shows without a sign.
    expect(trend.changePercent).toBeCloseTo(0);
  });

  it("draws a change the percentage shows, and one that came and went", () => {
    const pricesOf = (values: number[]) =>
      trends(values.map((price, i) => row({ price, date: day(i + 1) })))[0];
    expect(pricesOf([100, 100, 100.1])).toMatchObject({ changePercent: 0.1, chartPrices: [100, 100, 100.1] });
    expect(pricesOf([15, 20, 15])).toMatchObject({ changePercent: 0, chartPrices: [15, 20, 15] });
  });

  it("compares the first unit price with the latest", () => {
    const [trend] = trends([
      row({ price: 20 }),
      row({ price: 15, date: day(2) }),
      row({ price: 30, quantity: 2, date: day(3) }),
    ]);
    expect(trend.changePercent).toBe(-25);
  });

  it("needs 3 comparable purchases, not 3 rows", () => {
    expect(trends([row({}), row({ date: day(2) }), row({ quantity: null, date: day(3) })])).toEqual([]);
  });

  it("puts the item with the most purchases first", () => {
    const three = (id: string) =>
      [1, 2, 3].map((n) => row({ inventoryItemId: id, itemName: id, date: day(n) }));
    const result = trends([...three("a"), ...three("b"), row({ inventoryItemId: "b", itemName: "b" })]);
    expect(result.map((t) => t.name)).toEqual(["b", "a"]);
  });
});
