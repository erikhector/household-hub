import { describe, expect, it } from "vitest";
import { splitLinks } from "@/lib/linked-text";

const links = (text: string) => splitLinks(text).filter((part) => part.href !== null);

describe("splitLinks", () => {
  it("finds two addresses in one note and keeps the text and line breaks around them", () => {
    const note = "Menu: https://example.com/menu\nor http://school.example/lunch?week=2 on Fridays";
    expect(splitLinks(note)).toEqual([
      { text: "Menu: ", href: null },
      { text: "https://example.com/menu", href: "https://example.com/menu" },
      { text: "\nor ", href: null },
      { text: "http://school.example/lunch?week=2", href: "http://school.example/lunch?week=2" },
      { text: " on Fridays", href: null },
    ]);
  });

  it.each([
    ["See https://example.com/a.", "https://example.com/a", "."],
    ["(see https://example.com/a)", "https://example.com/a", ")"],
    ["(see https://example.com/a).", "https://example.com/a", ")."],
    ["Is it https://example.com/a?!", "https://example.com/a", "?!"],
    ['"https://example.com/a"', "https://example.com/a", '"'],
  ])("leaves the punctuation after the address out of the link: %s", (note, address, after) => {
    const parts = splitLinks(note);
    expect(links(note).map((part) => part.text)).toEqual([address]);
    expect(parts.at(-1)).toEqual({ text: after, href: null });
  });

  it("keeps a bracket the address opened itself", () => {
    const address = "https://en.wikipedia.org/wiki/Leek_(vegetable)";
    expect(links(`(${address})`)).toEqual([{ text: address, href: address }]);
  });

  it("shows the address as typed and links its normalised form", () => {
    expect(splitLinks("HTTPS://Example.com")).toEqual([{ text: "HTTPS://Example.com", href: "https://example.com/" }]);
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,<b>x</b>",
    "ftp://example.com/a",
    "example.com",
    "https://",
    `https://example.com/${"a".repeat(2048)}`,
    "Just a note\nwith two lines",
  ])("leaves text that isn't a usable http(s) address alone: %.40s", (note) => {
    expect(splitLinks(note)).toEqual([{ text: note, href: null }]);
  });

  it("gives back exactly the typed text when joined", () => {
    const note = "a https://. b https://example.com/x, https://example.com/y…\n\nc";
    expect(splitLinks(note).map((part) => part.text).join("")).toBe(note);
    expect(splitLinks("")).toEqual([]);
  });
});
