import { guardRequest } from "@/components/shared/guard-request";
import { lookupBarcodeAction, type BarcodeLookupResult } from "@/lib/actions/barcode";

/** The product lookup for a scanned code. A request that never arrives
 * counts as "no product found" (UX-231): the code itself is already read, so
 * the scan goes on and the user types the name. */
export function lookupBarcode(barcode: string): Promise<BarcodeLookupResult> {
  return guardRequest(() => lookupBarcodeAction(barcode), { name: null, category: null });
}
