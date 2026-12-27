// BUG-7: proxy.ts sends a signed-in visitor from the logged-out pages to the
// dashboard. It can't tell a revoked session from a live one, so it must never
// catch a form's POST, or nobody could log in from /login while the browser
// holds a revoked cookie.
import { describe, expect, it, vi } from "vitest";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";

// Auth.js's wrapper hands the callback a request with `auth` on it; the test
// sets that itself, so the callback is all that runs.
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));

const { default: handler, config } = await import("./proxy");
const proxy = handler as unknown as (req: NextRequest) => Response | undefined;

function run(method: string, path: string, signedIn: boolean) {
  const request = new NextRequest(`http://localhost:3000${path}`, { method });
  return proxy(Object.assign(request, { auth: signedIn ? { user: { id: "u1" } } : null }));
}

describe("proxy", () => {
  it.each(["/", "/login", "/signup"])("sends a signed-in page load of %s to the dashboard", (path) => {
    expect(run("GET", path, true)?.headers.get("location")).toBe("http://localhost:3000/dashboard");
  });

  it.each(["/", "/login", "/signup"])("lets a Server Action on %s through, signed in or not", (path) => {
    expect(run("POST", path, true)).toBeUndefined();
    expect(run("POST", path, false)).toBeUndefined();
  });

  it.each(["GET", "POST"])("sends a signed-out %s under /dashboard to the login page", (method) => {
    expect(run(method, "/dashboard/tasks?tab=1", false)?.headers.get("location")).toBe(
      "http://localhost:3000/login?next=%2Fdashboard%2Ftasks%3Ftab%3D1",
    );
  });
});

// BUG-8: whatever runs through the proxy is answered with a renewed session
// cookie, and a prefetch's answer can land after a login and undo it.
describe("proxy matcher", () => {
  const matches = (url: string, headers: Record<string, string> = {}) =>
    unstable_doesMiddlewareMatch({ config, nextConfig: {}, url, headers });
  const pages = ["/", "/login", "/signup", "/dashboard", "/dashboard/tasks?tab=1"];

  it.each(pages)("runs for a page load of %s and for a click on a link to it", (url) => {
    expect(matches(url)).toBe(true);
    expect(matches(url, { rsc: "1", "next-router-state-tree": "x" })).toBe(true);
  });

  // Next sends a number for the kind of prefetch, so any value counts.
  it.each(pages)("skips every kind of prefetch of %s", (url) => {
    for (const kind of ["1", "2", "3"]) {
      expect(matches(url, { rsc: "1", "next-router-prefetch": kind })).toBe(false);
    }
  });

  it.each(["/api/health", "/_next/static/chunk.js", "/_next/image", "/favicon.ico"])("never runs for %s", (url) => {
    expect(matches(url)).toBe(false);
  });
});
