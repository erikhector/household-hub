-- Placeholder unit prices (see isPlaceholderAmount in
-- src/lib/shopping/unit-price.ts). A row added by name alone is "1 g" when
-- its item counts in grams, and the price of the whole pack paid for it was
-- divided by that 1 g: 89 kr of mince became 89 kr per gram, and the next
-- "500 g" row was estimated at 44 500 kr. The code no longer learns a unit
-- price from an amount of at most one gram or millilitre; this clears what
-- it learned before.

-- Grams or millilitres in one of each unit, for the units that can measure
-- at most 1 g/ml (the generic table in src/lib/units.ts).
CREATE TEMP TABLE "_placeholder_unit" (unit TEXT PRIMARY KEY, base DOUBLE PRECISION NOT NULL);
INSERT INTO "_placeholder_unit" (unit, base) VALUES
  ('mg', 0.001), ('g', 1), ('gram', 1), ('grams', 1), ('kg', 1000), ('kilogram', 1000), ('kilograms', 1000),
  ('oz', 28.35), ('ounce', 28.35), ('ounces', 28.35), ('lb', 453.6), ('lbs', 453.6), ('pound', 453.6), ('pounds', 453.6),
  ('ml', 1), ('milliliter', 1), ('milliliters', 1), ('millilitre', 1), ('millilitres', 1), ('krm', 1),
  ('cl', 10), ('dl', 100), ('l', 1000), ('liter', 1000), ('liters', 1000), ('litre', 1000), ('litres', 1000),
  ('tsp', 5), ('teaspoon', 5), ('teaspoons', 5), ('tsk', 5), ('tbsp', 15), ('tablespoon', 15), ('tablespoons', 15), ('msk', 15);

-- Items whose newest recorded price was paid for a placeholder amount: that
-- line is what set lastKnownPrice.
CREATE TEMP TABLE "_placeholder_item" AS
SELECT i.id, i."lastKnownPrice", lower(trim(i.unit)) AS unit
FROM "InventoryItem" i
JOIN LATERAL (
  SELECT ph.quantity, ph.unit
  FROM "PriceHistory" ph
  WHERE ph."inventoryItemId" = i.id
  ORDER BY ph.date DESC
  LIMIT 1
) newest ON TRUE
JOIN "_placeholder_unit" u ON u.unit = lower(trim(newest.unit))
WHERE i."lastKnownPrice" IS NOT NULL
  AND newest.quantity IS NOT NULL
  AND newest.quantity * u.base <= 1;

-- Open rows still carrying the estimate scaled from that price (500 g ×
-- 89 = 44 500), not one somebody typed or a receipt recorded.
UPDATE "ShoppingListItem" r
SET "estimatedPrice" = NULL
FROM "_placeholder_item" p
WHERE r."inventoryItemId" = p.id
  AND r.purchased = FALSE
  AND r."priceRecordedAt" IS NULL
  AND r."estimatedPrice" IS NOT NULL
  AND lower(trim(r.unit)) = p.unit
  AND abs(r."estimatedPrice" - round((p."lastKnownPrice" * r.quantity)::numeric, 2)) < 0.01;

UPDATE "InventoryItem" i
SET "lastKnownPrice" = NULL
FROM "_placeholder_item" p
WHERE i.id = p.id;

-- Keep every price, but without the placeholder amount, like a pre-GAP-9
-- row: nothing compares or scales it per unit any more.
UPDATE "PriceHistory" ph
SET quantity = NULL, unit = NULL
FROM "_placeholder_unit" u
WHERE u.unit = lower(trim(ph.unit))
  AND ph.quantity IS NOT NULL
  AND ph.quantity * u.base <= 1;

DROP TABLE "_placeholder_item";
DROP TABLE "_placeholder_unit";
