-- AlterTable
ALTER TABLE "MealPlanPick" ADD COLUMN     "freeformIngredients" TEXT,
ADD COLUMN     "note" TEXT;

-- AlterTable
ALTER TABLE "MealPlanTemplateEntry" ADD COLUMN     "freeformIngredients" TEXT,
ADD COLUMN     "note" TEXT;
