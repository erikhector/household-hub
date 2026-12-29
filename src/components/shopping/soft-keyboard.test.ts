import { describe, expect, it } from "vitest";
import { createKeyboardTracker, isTextField } from "./soft-keyboard";

describe("createKeyboardTracker", () => {
  it("reads a big drop in height as the keyboard opening and the way back as it closing", () => {
    const track = createKeyboardTracker({ width: 412, height: 839 });
    expect(track({ width: 412, height: 549 })).toBe("open");
    expect(track({ width: 412, height: 839 })).toBe("closed");
    expect(track({ width: 412, height: 549 })).toBe("open");
  });

  it("ignores the browser's own toolbar coming and going", () => {
    const track = createKeyboardTracker({ width: 412, height: 839 });
    expect(track({ width: 412, height: 783 })).toBeNull();
    expect(track({ width: 412, height: 839 })).toBeNull();
  });

  it("adds up a keyboard that slides in over several resizes, and reports each step after that", () => {
    const track = createKeyboardTracker({ width: 412, height: 839 });
    expect(track({ width: 412, height: 739 })).toBeNull();
    expect(track({ width: 412, height: 639 })).toBe("open");
    expect(track({ width: 412, height: 549 })).toBe("grew");
    expect(track({ width: 412, height: 839 })).toBe("closed");
  });

  it("reports an open keyboard growing, every time, but not shrinking back", () => {
    const track = createKeyboardTracker({ width: 320, height: 568 });
    expect(track({ width: 320, height: 318 })).toBe("open");
    expect(track({ width: 320, height: 278 })).toBe("grew");
    expect(track({ width: 320, height: 278 })).toBeNull();
    expect(track({ width: 320, height: 318 })).toBeNull();
    expect(track({ width: 320, height: 278 })).toBe("grew");
    expect(track({ width: 320, height: 568 })).toBe("closed");
    expect(track({ width: 320, height: 512 })).toBeNull();
  });

  it("sees a keyboard close that was already open when tracking began", () => {
    const track = createKeyboardTracker({ width: 412, height: 549 });
    expect(track({ width: 412, height: 839 })).toBe("closed");
  });

  it("does not take a rotation for a keyboard", () => {
    const track = createKeyboardTracker({ width: 412, height: 839 });
    expect(track({ width: 839, height: 412 })).toBeNull();
    expect(track({ width: 412, height: 839 })).toBeNull();
    expect(track({ width: 412, height: 549 })).toBe("open");
  });
});

describe("isTextField", () => {
  const el = (tagName: string, props: object = {}) => ({ tagName, ...props }) as unknown as Element;

  it("is true for what brings up the on-screen keyboard", () => {
    expect(isTextField(el("INPUT", { type: "text" }))).toBe(true);
    expect(isTextField(el("INPUT", { type: "search" }))).toBe(true);
    expect(isTextField(el("TEXTAREA"))).toBe(true);
    expect(isTextField(el("DIV", { isContentEditable: true }))).toBe(true);
  });

  it("is false for a list row's checkbox, a picker, a button and nothing", () => {
    expect(isTextField(el("INPUT", { type: "checkbox" }))).toBe(false);
    expect(isTextField(el("INPUT", { type: "file" }))).toBe(false);
    expect(isTextField(el("SELECT"))).toBe(false);
    expect(isTextField(el("BUTTON", { role: "combobox" }))).toBe(false);
    expect(isTextField(null)).toBe(false);
  });
});
