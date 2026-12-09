import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { reportError } from "@/lib/report-error";
import { hashAgentToken } from "@/lib/agent-tokens";
import { clientIp, corsPreflight, oauthError, oauthJson, readFormParams } from "@/lib/oauth";

// MCP-2: token revocation (RFC 7009), for a connector that disconnects.
// Either of a grant's tokens (access or refresh) ends the whole grant, the
// same as Revoke on the Profile page. Only the client the grant was issued
// to can end it this way. The answer is 200 whether or not anything matched
// (RFC 7009 §2.2), so it can't be used to test tokens.

const REVOKE_RATE_LIMIT = 60;
const REVOKE_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export async function POST(request: Request) {
  if (!(await checkRateLimit(`oauth-revoke:${clientIp(request)}`, REVOKE_RATE_LIMIT, REVOKE_RATE_LIMIT_WINDOW_MS))) {
    return oauthError("too_many_requests", "Too many requests. Try again later.", 429, { "Retry-After": "600" });
  }

  const params = await readFormParams(request);
  const token = params?.get("token");
  const clientId = params?.get("client_id");
  if (!token) return oauthError("invalid_request", "token is required");
  if (!clientId) return oauthError("invalid_client", "client_id is required", 401);

  const hash = hashAgentToken(token);
  try {
    await prisma.agentToken.deleteMany({
      where: { clientId, OR: [{ tokenHash: hash }, { refreshTokenHash: hash }] },
    });
  } catch (error) {
    reportError("OAuth token revocation failed", error);
    return oauthError("server_error", "Something went wrong. Try again.", 500);
  }
  return oauthJson({});
}

export function OPTIONS() {
  return corsPreflight();
}
