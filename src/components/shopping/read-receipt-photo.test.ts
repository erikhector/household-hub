import { beforeEach, describe, expect, it, vi } from "vitest";

const { scanReceiptPhotoAction, fileToResizedDataUrl, createWorker, recognize, terminate } = vi.hoisted(() => {
  const recognize = vi.fn();
  const terminate = vi.fn(async () => {});
  return {
    scanReceiptPhotoAction: vi.fn(),
    fileToResizedDataUrl: vi.fn(),
    recognize,
    terminate,
    createWorker: vi.fn(async () => ({ recognize, terminate })),
  };
});

vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message === "NEXT_REDIRECT") throw error;
  },
}));
vi.mock("@/lib/actions/receipt-scan", () => ({ scanReceiptPhotoAction }));
vi.mock("@/lib/image-resize", () => ({ fileToResizedDataUrl }));
vi.mock("tesseract.js", () => ({ createWorker }));

import { readReceiptPhoto } from "./read-receipt-photo";

const file = {} as File;
const milk = { name: "Milk", quantity: 1, price: 15 };

function read(isCurrent: () => boolean = () => true, onOcrStart = vi.fn()) {
  return readReceiptPhoto(file, { isCurrent, onOcrStart });
}

beforeEach(() => {
  vi.clearAllMocks();
  fileToResizedDataUrl.mockResolvedValue("data:image/jpeg;base64,AAAA");
});

describe("readReceiptPhoto", () => {
  it("returns the model's lines, in the household currency when it found none", async () => {
    scanReceiptPhotoAction.mockResolvedValue({ lines: [milk] });
    await expect(read()).resolves.toEqual({ status: "read", lines: [milk], currency: "SEK" });
    scanReceiptPhotoAction.mockResolvedValue({ lines: [milk], currency: "EUR" });
    await expect(read()).resolves.toMatchObject({ currency: "EUR" });
  });

  // MAINT-142: this rejection used to go uncaught, and the dialog kept spinning.
  it("reports a request that never arrives as a failed scan", async () => {
    scanReceiptPhotoAction.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(read()).resolves.toEqual({ status: "failed", reason: "analysis" });
  });

  it("passes the router's redirect on", async () => {
    scanReceiptPhotoAction.mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(read()).rejects.toThrow("NEXT_REDIRECT");
  });

  it.each([
    [{ error: "rate_limited" }, "rateLimited"],
    [{ error: "provider_busy" }, "providerBusy"],
    [{ error: "invalid_photo" }, "analysis"],
    [{ lines: [] }, "noLines"],
  ])("turns %j into %s", async (answer, reason) => {
    scanReceiptPhotoAction.mockResolvedValue(answer);
    await expect(read()).resolves.toEqual({ status: "failed", reason });
  });

  it("reports a photo that can't be decoded without uploading it", async () => {
    fileToResizedDataUrl.mockRejectedValue(new Error("decode"));
    await expect(read()).resolves.toEqual({ status: "failed", reason: "unreadable" });
    expect(scanReceiptPhotoAction).not.toHaveBeenCalled();
  });

  describe("with no provider configured", () => {
    beforeEach(() => scanReceiptPhotoAction.mockResolvedValue({ error: "not_configured" }));

    it("reads the photo with OCR", async () => {
      recognize.mockResolvedValue({ data: { text: "Mjölk 15,90 kr" } });
      const onOcrStart = vi.fn();
      await expect(read(() => true, onOcrStart)).resolves.toMatchObject({
        status: "read",
        lines: [{ name: "Mjölk", price: 15.9 }],
        currency: "SEK",
      });
      expect(onOcrStart).toHaveBeenCalledOnce();
      expect(terminate).toHaveBeenCalledOnce();
    });

    it("frees the worker and reports an OCR failure", async () => {
      recognize.mockRejectedValue(new Error("wasm"));
      await expect(read()).resolves.toEqual({ status: "failed", reason: "unreadable" });
      expect(terminate).toHaveBeenCalledOnce();
    });
  });

  describe("once cancelled", () => {
    /** Current for the first `checks` questions, cancelled after that. */
    const cancelledAfter = (checks: number) => () => checks-- > 0;

    it("doesn't upload a photo cancelled while it was resized", async () => {
      await expect(read(cancelledAfter(0))).resolves.toEqual({ status: "superseded" });
      expect(scanReceiptPhotoAction).not.toHaveBeenCalled();
    });

    it.each([
      ["lines", () => scanReceiptPhotoAction.mockResolvedValue({ lines: [milk] })],
      ["an error", () => scanReceiptPhotoAction.mockRejectedValue(new TypeError("Failed to fetch"))],
    ])("drops %s that arrive late", async (_what, answer) => {
      answer();
      await expect(read(cancelledAfter(1))).resolves.toEqual({ status: "superseded" });
    });

    it("doesn't start the OCR, and drops one that finishes late", async () => {
      scanReceiptPhotoAction.mockResolvedValue({ error: "not_configured" });
      await expect(read(cancelledAfter(1))).resolves.toEqual({ status: "superseded" });
      expect(createWorker).not.toHaveBeenCalled();
      recognize.mockResolvedValue({ data: { text: "Mjölk 15,90 kr" } });
      await expect(read(cancelledAfter(2))).resolves.toEqual({ status: "superseded" });
    });
  });
});
