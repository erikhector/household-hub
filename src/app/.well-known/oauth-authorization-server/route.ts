import { connection } from "next/server";
import { authorizationServerMetadata, corsPreflight, OAUTH_CORS_HEADERS, oauthUrls } from "@/lib/oauth";

// MCP-2: RFC 8414 authorization server metadata. The issuer is the app's
// origin with no path, so this sits at the root's well-known path. See
// src/lib/oauth.ts for the endpoints it lists.

export async function GET() {
  await connection();
  const urls = await oauthUrls();
  if (!urls) return new Response(null, { status: 404, headers: OAUTH_CORS_HEADERS });
  return Response.json(authorizationServerMetadata(urls), {
    headers: { ...OAUTH_CORS_HEADERS, "Cache-Control": "public, max-age=3600" },
  });
}

export function OPTIONS() {
  return corsPreflight();
}
