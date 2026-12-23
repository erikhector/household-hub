// No "server-only" import: node:async_hooks already keeps this out of any
// client bundle, and the marker package would break the unit tests that
// load session.ts unmocked.
import { AsyncLocalStorage } from "node:async_hooks";

// MCP-1: who an AI assistant's request to /api/mcp acts as. The MCP tools
// reuse the app's own Server Actions, so the agent gets exactly the rules,
// validation and tenancy checks the UI gets. Those actions find the caller
// through requireHousehold()/requireUserId() (src/lib/session.ts), which
// normally read the Auth.js session cookie. An assistant has no cookie, so
// the route verifies its token (src/lib/agent-tokens.ts) and runs the whole
// request inside runAsAgent(); the session helpers, the locale and the time
// zone look here first.
//
// AsyncLocalStorage rather than a module-level variable: route handlers run
// concurrently in one process, and a global would let one household's
// request see another's identity. The store only ever holds a principal the
// route verified, never anything read from the request body.
export type AgentPrincipal = {
  /** The AgentToken row's id, for audit and for the "last used" stamp. */
  tokenId: string;
  userId: string;
  /** The one household the token was made for. */
  householdId: string;
  /** The token maker's time zone (see AgentToken.timeZone). */
  timeZone: string;
  /** The token's creation time, checked against a later password change. */
  createdAt: Date;
};

const storage = new AsyncLocalStorage<AgentPrincipal>();

/** Runs `fn` with `principal` as the caller for everything it awaits. */
export function runAsAgent<T>(principal: AgentPrincipal, fn: () => T): T {
  return storage.run(principal, fn);
}

/** The agent this request acts as, or undefined for a normal browser request. */
export function getAgentPrincipal(): AgentPrincipal | undefined {
  return storage.getStore();
}

/**
 * Thrown by the session helpers instead of redirect() when an agent's token no
 * longer grants access (password changed since, or the user left the
 * household). A redirect means nothing to an MCP client; the route turns this
 * into a plain tool error.
 */
export class AgentAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentAccessError";
  }
}
