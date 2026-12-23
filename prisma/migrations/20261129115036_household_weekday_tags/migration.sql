-- GAP-95: weekday themes for "Fill empty days" (seven RECIPE_TAGS keys,
-- Monday first, "" for no theme). Empty by default, which reads as no themes.
ALTER TABLE "Household" ADD COLUMN "weekdayTags" TEXT[] DEFAULT ARRAY[]::TEXT[];
