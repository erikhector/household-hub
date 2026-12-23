import { connection } from "next/server";
import { corsPreflight, OAUTH_CORS_HEADERS, oauthUrls, protectedResourceMetadata } from "@/lib/oauth";

// MCP-2: RFC 9728 protected resource metadata for /api/mcp. An MCP client
// finds it through the resource_metadata URL in /api/mcp's 401 (the
// path-suffixed copy beside this file), or here as the spec's fallback, and
// learns from it which authorization server to sign in with (this app). See
// src/lib/oauth.ts.
//
// 404 when OAuth isn't available (production without APP_URL; see
// oauthIssuer), so a client falls back to asking for a token.

export async function GET() {
  // Per request: the URLs come from APP_URL at run time, never from a build.
  await connection();
  const urls = await oauthUrls();
  if (!urls) return new Response(null, { status: 404, headers: OAUTH_CORS_HEADERS });
  return Response.json(protectedResourceMetadata(urls), {
    headers: { ...OAUTH_CORS_HEADERS, "Cache-Control": "public, max-age=3600" },
  });
}

export function OPTIONS() {
  return corsPreflight();
}
