import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as Sentry from "@sentry/nextjs";
import { AgentAccessError } from "@/lib/agent-context";
import { logger } from "@/lib/logger";

// MCP-1: how the MCP tools (src/lib/mcp/tools/) answer. Every result is JSON
// text, which is what assistants read most reliably, and a refusal comes
// back as a tool error (isError) carrying the same translated message the
// app would show in a toast, so the assistant can relay it as is.

export function toolOk(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data ?? { ok: true }) }] };
}

export function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/**
 * The tool result for a Server Action's return value: its `error` as a tool
 * error, otherwise `data` (or the action's own result when none is given).
 */
export function fromActionResult(result: { error?: string } & object, data?: unknown): CallToolResult {
  if (result.error) return toolError(result.error);
  return toolOk(data ?? { ok: true, ...result });
}

/** A redirect() thrown by an action, which in the UI only moves the page. */
function isRedirect(error: unknown): boolean {
  return redirectTarget(error) !== null;
}

/** The path a redirect() error points at, or null for any other error.
 * Next encodes it in the digest as "NEXT_REDIRECT;<type>;<url>;<status>;". */
export function redirectTarget(error: unknown): string | null {
  const digest = (error as { digest?: unknown } | null)?.digest;
  if (typeof digest !== "string" || !digest.startsWith("NEXT_REDIRECT;")) return null;
  return digest.split(";")[2] ?? null;
}

/**
 * Calls an action that ends on redirect() when it succeeds (the UI then
 * opens the page it made) and returns where it was going, or its result
 * when it answered without redirecting (a validation error).
 */
export async function callRedirecting<T>(fn: () => Promise<T>): Promise<{ result?: T; redirectTo?: string }> {
  try {
    return { result: await fn() };
  } catch (error) {
    const target = redirectTarget(error);
    if (target === null) throw error;
    return { redirectTo: target };
  }
}

/**
 * What to tell the assistant about something a tool threw. Messages from
 * AgentAccessError are meant for the user; anything else is logged and
 * replaced by a generic one, as toFriendlyError does for the UI. runTool uses
 * it for a whole call, a tool that answers per row for one row of it.
 */
export function thrownErrorMessage(error: unknown): string {
  if (error instanceof AgentAccessError) return error.message;
  logger.error("Unexpected error in MCP tool", { error });
  Sentry.captureException(error);
  return "Something went wrong. Please try again.";
}

/**
 * Runs a tool body and turns anything it throws into a tool error, so a
 * failure never surfaces as a protocol error with a stack trace.
 */
export async function runTool(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    // Actions that end on a redirect in the UI (going to the page they
    // made) have done their work by the time they throw it.
    if (isRedirect(error)) return toolOk({ ok: true });
    return toolError(thrownErrorMessage(error));
  }
}

/** FormData for a form action, from plain values. Arrays become repeated
 * fields (FormData.getAll), booleans the "on" a checkbox sends, and
 * null/undefined are left out, as an empty form field would be. */
export function toFormData(values: Record<string, unknown>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const entry of value) form.append(key, String(entry));
    } else if (typeof value === "boolean") {
      if (value) form.append(key, "on");
    } else {
      form.append(key, String(value));
    }
  }
  return form;
}
