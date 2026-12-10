import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { runAsAgent } from "@/lib/agent-context";
import { bearerTokenFrom, findAgentPrincipal } from "@/lib/agent-tokens";
import { checkRateLimit } from "@/lib/rate-limit";
import { createSquirrelMcpServer } from "@/lib/mcp/server";
import { oauthUrls } from "@/lib/oauth";

// MCP-1: Squirrel's MCP endpoint (Streamable HTTP). An AI assistant sends
// `Authorization: Bearer <token>` with a token made on the Profile page;
// every tool then runs as that user in that token's household (see
// src/lib/agent-context.ts and REQUIREMENTS.md's "MCP server").
//
// Under /api, which src/proxy.ts's matcher leaves alone, so the login
// redirect never runs for it: the token is checked here instead.
//
// Stateless: no MCP session id and no server-sent event stream. Each POST
// gets a fresh server and transport and a plain JSON answer, which suits
// serverless hosting (no long-lived connection to keep on one instance) and
// is all the tools need, since none of them streams progress. GET (the
// optional notification stream) and DELETE (ending a session) answer 405,
// as the spec allows for a server without them.

// Generous for an assistant working through a long list of changes, low
// enough that a leaked token can't be used to hammer the database.
const MCP_RATE_LIMIT = 300;
const MCP_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

function jsonRpcError(status: number, message: string, headers: Record<string, string> = {}) {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32001, message }, id: null },
    { status, headers },
  );
}

async function unauthorized(tokenSent: boolean) {
  // The WWW-Authenticate header tells an MCP client this is bearer auth.
  // MCP-2: resource_metadata (RFC 9728 §5.1) points a connector that can't
  // take a pasted token at the OAuth sign-in instead (src/lib/oauth.ts), and
  // invalid_token tells one whose access token has expired to refresh it.
  const urls = await oauthUrls();
  const challenge = [
    'Bearer realm="squirrel"',
    ...(tokenSent ? ['error="invalid_token"'] : []),
    ...(urls ? [`resource_metadata="${urls.resourceMetadata}"`] : []),
  ].join(", ");
  return jsonRpcError(401, "Missing or invalid access token. Create one on your Squirrel profile page.", {
    "WWW-Authenticate": challenge,
  });
}

export async function POST(request: Request) {
  const header = request.headers.get("authorization");
  const token = bearerTokenFrom(header);
  if (!token) return unauthorized(Boolean(header));

  const principal = await findAgentPrincipal(token);
  if (!principal) return unauthorized(true);

  if (!(await checkRateLimit(`mcp:${principal.tokenId}`, MCP_RATE_LIMIT, MCP_RATE_LIMIT_WINDOW_MS))) {
    return jsonRpcError(429, "Too many requests. Wait a few minutes and try again.", { "Retry-After": "600" });
  }

  // One JSON-RPC message per request. The SDK still accepts a batch (an
  // array of up to 100 messages, run concurrently), which the current MCP
  // spec has dropped and no client needs; allowing it would let one request
  // past the rate limit carry 100 tool calls.
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonRpcError(400, "Request body must be a JSON-RPC message.");
  }
  if (Array.isArray(body)) {
    return jsonRpcError(400, "Batched requests aren't supported; send one message per request.");
  }

  return runAsAgent(principal, async () => {
    const server = createSquirrelMcpServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request, { parsedBody: body });
    } finally {
      await server.close();
    }
  });
}

function methodNotAllowed() {
  return jsonRpcError(405, "Method not allowed.", { Allow: "POST" });
}

export async function GET() {
  return methodNotAllowed();
}

export async function DELETE() {
  return methodNotAllowed();
}
