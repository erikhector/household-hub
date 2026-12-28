import { describe, expect, it, vi } from "vitest";

const { lookupBarcodeAction } = vi.hoisted(() => ({ lookupBarcodeAction: vi.fn() }));

vi.mock("@/lib/actions/barcode", () => ({ lookupBarcodeAction }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));

import { lookupBarcode } from "./lookup-barcode";

describe("lookupBarcode", () => {
  it("returns the product", async () => {
    lookupBarcodeAction.mockResolvedValueOnce({ name: "Oat drink", category: "Drinks" });
    await expect(lookupBarcode("7310865000000")).resolves.toEqual({ name: "Oat drink", category: "Drinks" });
    expect(lookupBarcodeAction).toHaveBeenCalledWith("7310865000000");
  });

  it("carries on as if no product was found when the request never arrives", async () => {
    lookupBarcodeAction.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(lookupBarcode("7310865000000")).resolves.toEqual({ name: null, category: null });
  });
});
