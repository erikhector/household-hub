import { describe, expect, it } from "vitest";
import { en } from "@/lib/i18n/dictionaries/en";
import { addMissingToastText } from "@/components/meal-planning/add-missing-toast";

const dict = en.mealPlanning;

describe("addMissingToastText", () => {
  it("counts rows added", () => {
    expect(addMissingToastText(dict, { addedCount: 2, toppedUpCount: 0 }, "Weekly")).toBe(
      'Added 2 items to "Weekly"',
    );
    expect(addMissingToastText(dict, { addedCount: 1 }, "Weekly")).toBe('Added 1 item to "Weekly"');
  });

  it("says rows were topped up when nothing new landed, instead of 'already on the list' (kitchen loop)", () => {
    expect(addMissingToastText(dict, { addedCount: 0, toppedUpCount: 1 }, "Weekly")).toBe(
      'Topped up 1 item on "Weekly"',
    );
  });

  it("names both counts when some rows were added and others topped up", () => {
    expect(addMissingToastText(dict, { addedCount: 2, toppedUpCount: 3 }, "Weekly")).toBe(
      'Added 2, topped up 3 on "Weekly"',
    );
  });

  it("says everything was already there only when nothing changed", () => {
    expect(addMissingToastText(dict, { addedCount: 0, toppedUpCount: 0 }, "Weekly")).toBe(
      'Everything was already on "Weekly"',
    );
    expect(addMissingToastText(dict, {}, "Weekly")).toBe('Everything was already on "Weekly"');
  });
});
