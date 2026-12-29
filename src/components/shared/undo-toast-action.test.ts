import { beforeEach, describe, expect, it, vi } from "vitest";

const { toastError, toastSuccess } = vi.hoisted(() => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));

vi.mock("sonner", () => ({ toast: { error: toastError, success: toastSuccess } }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));

import { undoToastAction } from "./undo-toast-action";

const copy = { label: "Undo", undoneMessage: "Undone", failedMessage: "Check your connection" };

describe("undoToastAction", () => {
  beforeEach(() => {
    toastError.mockReset();
    toastSuccess.mockReset();
  });

  it("says it was undone", async () => {
    undoToastAction({ ...copy, undo: async () => ({}) }).onClick();
    await vi.waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Undone"));
    expect(toastError).not.toHaveBeenCalled();
  });

  it("runs onUndone only once it was undone, and says nothing without a message", async () => {
    const onUndone = vi.fn();
    const undo = vi.fn<() => Promise<{ error?: string }>>().mockResolvedValueOnce({ error: "Gone" });
    undo.mockResolvedValueOnce({});
    const action = undoToastAction({ label: "Undo", failedMessage: "Check your connection", undo, onUndone });
    action.onClick();
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith("Gone"));
    expect(onUndone).not.toHaveBeenCalled();
    action.onClick();
    await vi.waitFor(() => expect(onUndone).toHaveBeenCalledTimes(1));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("shows the action's own refusal without offering Undo again", async () => {
    undoToastAction({ ...copy, undo: async () => ({ error: "It changed since" }) }).onClick();
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith("It changed since"));
  });

  it("offers the same Undo again when the request never arrives", async () => {
    const undo = vi.fn<() => Promise<{ error?: string }>>().mockRejectedValueOnce(new TypeError("Failed to fetch"));
    undo.mockResolvedValueOnce({});
    undoToastAction({ ...copy, undo }).onClick();
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    const [message, options] = toastError.mock.calls[0];
    expect(message).toBe("Check your connection");
    expect(options.action.label).toBe("Undo");

    options.action.onClick();
    await vi.waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Undone"));
    expect(undo).toHaveBeenCalledTimes(2);
  });
});
