// MCP-1: how the MCP tools turn actions' results and failures into tool
// results (src/lib/mcp/result.ts).
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn() } }));

const { callRedirecting, fromActionResult, redirectTarget, runTool, toFormData, toolOk } = await import(
  "@/lib/mcp/result"
);
const { AgentAccessError } = await import("@/lib/agent-context");

function redirectError(path: string) {
  return Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${path};307;` });
}

afterEach(() => vi.clearAllMocks());

describe("toFormData", () => {
  it("encodes values the way a browser form would", () => {
    const form = toFormData({ title: "Dishes", count: 2, on: true, off: false, none: null, gone: undefined, ids: ["a", "b"] });
    expect(form.get("title")).toBe("Dishes");
    expect(form.get("count")).toBe("2");
    expect(form.get("on")).toBe("on");
    expect(form.has("off")).toBe(false);
    expect(form.has("none")).toBe(false);
    expect(form.has("gone")).toBe(false);
    expect(form.getAll("ids")).toEqual(["a", "b"]);
  });
});

describe("fromActionResult", () => {
  it("turns an action's error into a tool error", () => {
    expect(fromActionResult({ error: "Category not found" })).toEqual({
      isError: true,
      content: [{ type: "text", text: "Category not found" }],
    });
  });

  it("answers with the given data on success", () => {
    expect(fromActionResult({}, { id: "x" })).toEqual(toolOk({ id: "x" }));
  });
});

describe("redirects", () => {
  it("reads the target of a redirect() error, and nothing else", () => {
    expect(redirectTarget(redirectError("/dashboard/shopping-list/abc"))).toBe("/dashboard/shopping-list/abc");
    expect(redirectTarget(new Error("boom"))).toBeNull();
  });

  it("callRedirecting returns the target, or the result, and rethrows real errors", async () => {
    expect(await callRedirecting(async () => { throw redirectError("/x"); })).toEqual({ redirectTo: "/x" });
    expect(await callRedirecting(async () => ({ error: "no" }))).toEqual({ result: { error: "no" } });
    await expect(callRedirecting(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  });
});

describe("runTool", () => {
  it("relays an access error's own message", async () => {
    const result = await runTool(async () => { throw new AgentAccessError("Token revoked"); });
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "Token revoked" }] });
  });

  it("hides an unexpected error behind a generic message", async () => {
    const result = await runTool(async () => { throw new Error("secret stack detail"); });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("secret stack detail");
  });

  it("treats a redirect as success", async () => {
    expect((await runTool(async () => { throw redirectError("/x"); })).isError).toBeUndefined();
  });
});
