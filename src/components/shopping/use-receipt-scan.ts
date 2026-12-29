"use client";

import { useRef, useState } from "react";
import { unstable_rethrow } from "next/navigation";
import { readReceiptPhoto, type ReceiptLine } from "@/components/shopping/read-receipt-photo";

type Phase = "idle" | "analyzing" | "reading" | "review" | "applying" | "error";

type ReceiptScanDict = {
  analysisFailedError: string;
  rateLimitedError: string;
  providerBusyError: string;
  ocrError: string;
  noLinesFound: string;
  unconfirmedError: string;
};

/**
 * MAINT-142: the scan and the save behind both receipt dialogs
 * (ReceiptScanDialog, RegisterReceiptDialog). It owns the phase and the error
 * line; each dialog builds and keeps its own review rows from `onRead`.
 *
 * Results are tied to the scan they came from by a counter: cancelling or
 * picking another photo moves it on, and whatever an older scan still brings
 * back is dropped. Without it a cancelled photo's late lines opened as the
 * review of the next one.
 */
export function useReceiptScan(dict: ReceiptScanDict) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // One per reported error, so a repeat of the same text counts as a new one
  // (see ReceiptReviewError).
  const [errorCount, setErrorCount] = useState(0);
  const scanCount = useRef(0);

  /** Remembers the scan on screen now; the returned check says whether it
   * still is. For a dialog's own requests made during the review. */
  function trackScan(): () => boolean {
    const id = scanCount.current;
    return () => scanCount.current === id;
  }

  function reportError(message: string) {
    setErrorMessage(message);
    setErrorCount((count) => count + 1);
  }

  /** Back to nothing, letting go of any scan still running. */
  function reset() {
    scanCount.current += 1;
    setPhase("idle");
    setErrorMessage(null);
  }

  /** Opens the review step without a photo; the dialog sets its own rows. */
  function reviewByHand() {
    setErrorMessage(null);
    setPhase("review");
  }

  async function scan(file: File, onRead: (lines: ReceiptLine[], currency: string) => void) {
    reset();
    const isCurrent = trackScan();
    setPhase("analyzing");
    const result = await readReceiptPhoto(file, { isCurrent, onOcrStart: () => setPhase("reading") });
    if (result.status === "superseded") return;
    if (result.status === "failed") {
      reportError(
        {
          analysis: dict.analysisFailedError,
          rateLimited: dict.rateLimitedError,
          providerBusy: dict.providerBusyError,
          unreadable: dict.ocrError,
          noLines: dict.noLinesFound,
        }[result.reason],
      );
      setPhase("error");
      return;
    }
    onRead(result.lines, result.currency);
    setPhase("review");
  }

  /** Saves the review. Null means it's back on screen with the reason. A
   * request that rejects may still have been saved, with only its answer
   * lost, so the message then says that rather than "couldn't save". */
  async function apply<R extends { error?: string }>(save: () => Promise<R>): Promise<R | null> {
    setPhase("applying");
    setErrorMessage(null);
    let error: string | undefined;
    try {
      const result = await save();
      if (!result.error) return result;
      error = result.error;
    } catch (thrown) {
      unstable_rethrow(thrown);
      error = dict.unconfirmedError;
    }
    setPhase("review");
    reportError(error);
    return null;
  }

  return { phase, errorMessage, errorCount, reportError, trackScan, reset, reviewByHand, scan, apply };
}
