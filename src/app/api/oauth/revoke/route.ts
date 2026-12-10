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

// Rate limits, keyed like the token endpoint's (see its comment): a
// connector such as claude.ai's disconnects every user from a few shared
// egress IPs under one client_id, so a plain per-IP limit would answer a
// busy moment's revocations with 429 and leave those grants live.
// - per registered client and IP: a flood ceiling only;
// - per IP for a client_id that isn't registered: tight, since no real
//   client sends one, and it keeps the client lookup from being a free
//   way past the limits.
const WINDOW_MS = 10 * 60 * 1000;
const PER_CLIENT_IP_LIMIT = 3000;
const UNKNOWN_CLIENT_PER_IP_LIMIT = 60;

function tooManyRequests() {
  return oauthError("too_many_requests", "Too many requests. Try again later.", 429, { "Retry-After": "600" });
}

export async function POST(request: Request) {
  const params = await readFormParams(request);
  const token = params?.get("token");
  const clientId = params?.get("client_id");
  if (!token) return oauthError("invalid_request", "token is required");
  if (!clientId) return oauthError("invalid_client", "client_id is required", 401);

  const ip = clientIp(request);
  try {
    const client =
      clientId.length <= 100
        ? await prisma.oAuthClient.findUnique({ where: { id: clientId }, select: { id: true } })
        : null;
    if (!client) {
      if (!(await checkRateLimit(`oauth-revoke-unknown:${ip}`, UNKNOWN_CLIENT_PER_IP_LIMIT, WINDOW_MS))) {
        return tooManyRequests();
      }
      return oauthError("invalid_client", "Unknown client", 401);
    }
    if (!(await checkRateLimit(`oauth-revoke:${clientId}:${ip}`, PER_CLIENT_IP_LIMIT, WINDOW_MS))) {
      return tooManyRequests();
    }

    const hash = hashAgentToken(token);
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
