import { unstable_rethrow } from "next/navigation";
import { scanReceiptPhotoAction } from "@/lib/actions/receipt-scan";
import { HOUSEHOLD_BASE_CURRENCY } from "@/lib/currency";
import { fileToResizedDataUrl } from "@/lib/image-resize";
import { detectReceiptCurrency, parseReceiptText } from "@/lib/receipt-parsing";

export type ReceiptLine = { name: string; quantity: number; price: number; barcode?: string };

export type ReceiptPhotoResult =
  | { status: "read"; lines: ReceiptLine[]; currency: string }
  | { status: "failed"; reason: "analysis" | "rateLimited" | "providerBusy" | "unreadable" | "noLines" }
  /** The scan was cancelled or replaced while it ran: show nothing. */
  | { status: "superseded" };

function outcome(lines: ReceiptLine[], currency: string): ReceiptPhotoResult {
  return lines.length > 0 ? { status: "read", lines, currency } : { status: "failed", reason: "noLines" };
}

/** OCR + regex fallback (receipt-parsing.ts), used only when no vision
 * provider is configured server-side — see scanReceiptPhotoAction. */
async function readWithOcr(file: File): Promise<ReceiptPhotoResult> {
  try {
    const { createWorker } = await import("tesseract.js");
    const worker = await createWorker(["eng", "swe"]);
    let text: string;
    try {
      text = (await worker.recognize(file)).data.text;
    } finally {
      await worker.terminate();
    }
    return outcome(parseReceiptText(text), detectReceiptCurrency(text, HOUSEHOLD_BASE_CURRENCY));
  } catch {
    return { status: "failed", reason: "unreadable" };
  }
}

/**
 * Photo → receipt lines, for both receipt dialogs (through useReceiptScan):
 * the vision model first, Tesseract when none is configured. Every way it can
 * go wrong comes back as a result, including a request that never arrives
 * (weak signal in the shop), which rejects the action's promise and used to
 * leave the dialog on "Reading your receipt" for good (MAINT-142).
 *
 * `isCurrent` is asked after each wait. A cancelled scan stops there, so it
 * doesn't go on to upload the photo or start the OCR for nobody.
 */
export async function readReceiptPhoto(
  file: File,
  { isCurrent, onOcrStart }: { isCurrent: () => boolean; onOcrStart: () => void },
): Promise<ReceiptPhotoResult> {
  let dataUrl: string;
  try {
    dataUrl = await fileToResizedDataUrl(file);
  } catch {
    return isCurrent() ? { status: "failed", reason: "unreadable" } : { status: "superseded" };
  }
  if (!isCurrent()) return { status: "superseded" };

  let result: Awaited<ReturnType<typeof scanReceiptPhotoAction>>;
  try {
    result = await scanReceiptPhotoAction(dataUrl);
  } catch (error) {
    // An expired session's redirect is a rejection too; the router needs it.
    unstable_rethrow(error);
    result = { error: "request_failed" };
  }
  if (!isCurrent()) return { status: "superseded" };

  switch (result.error) {
    case undefined:
      return outcome(result.lines ?? [], result.currency ?? HOUSEHOLD_BASE_CURRENCY);
    case "not_configured": {
      onOcrStart();
      const read = await readWithOcr(file);
      return isCurrent() ? read : { status: "superseded" };
    }
    case "rate_limited":
      return { status: "failed", reason: "rateLimited" };
    case "provider_busy":
      return { status: "failed", reason: "providerBusy" };
    default:
      return { status: "failed", reason: "analysis" };
  }
}
