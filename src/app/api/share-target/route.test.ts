import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// GAP-117: a share can arrive logged out, so the handler must never ask who
// it is. Reading the session at all fails the test.
const auth = vi.fn(() => {
  throw new Error("the share POST must not read the session");
});
vi.mock("@/lib/auth", () => ({ auth }));

import { POST } from "./route";

async function share(fields: Record<string, string | File>) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  const res = await POST(new NextRequest("http://localhost:3000/api/share-target", { method: "POST", body }));
  return { status: res.status, location: new URL(res.headers.get("location")!) };
}

const photo = (type = "image/jpeg", bytes = "jpeg") => new File([bytes], "receipt.jpg", { type });

describe("POST /api/share-target", () => {
  it("sends a link on to the GET share with a 303", async () => {
    const { status, location } = await share({ title: "Pasta", url: "https://example.com/pasta?a=1&b=2" });
    expect(status).toBe(303);
    expect(location.origin).toBe("http://localhost:3000");
    expect(location.pathname).toBe("/dashboard/share");
    expect(Object.fromEntries(location.searchParams)).toEqual({ url: "https://example.com/pasta?a=1&b=2" });
  });

  it("sends text on the same way", async () => {
    const { status, location } = await share({ text: "Milk 1 l\nEggs & bacon" });
    expect(status).toBe(303);
    expect(location.pathname).toBe("/dashboard/share");
    // A multipart body's line breaks are CRLF.
    expect(location.searchParams.get("text")?.replaceAll("\r\n", "\n")).toBe("Milk 1 l\nEggs & bacon");
  });

  it("sends a photo, even with text, to the shopping lists to be picked there", async () => {
    const { status, location } = await share({ text: "My receipt", receipt: photo() });
    expect(status).toBe(303);
    expect(location.pathname + location.search).toBe("/dashboard/shopping-list?sharedPhoto=lost");
  });

  it("ignores a file that isn't an image, and an empty one", async () => {
    for (const receipt of [photo("application/pdf"), photo("image/png", "")]) {
      const { location } = await share({ text: "Milk", receipt });
      expect(location.pathname + location.search).toBe("/dashboard/share?text=Milk");
    }
  });

  it("caps long text, so the redirect fits in a header", async () => {
    const { location } = await share({ text: "å".repeat(20_000) });
    expect(location.search.length).toBeLessThanOrEqual(4000 + "?text=".length);
  });

  it("lands on the bare share path for an empty or unreadable body", async () => {
    expect((await share({ title: "Hi" })).location.pathname).toBe("/dashboard/share");
    const res = await POST(new NextRequest("http://localhost:3000/api/share-target", { method: "POST", body: "nope" }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("http://localhost:3000/dashboard/share");
  });
});
