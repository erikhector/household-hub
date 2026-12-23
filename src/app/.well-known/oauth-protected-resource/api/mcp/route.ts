// MCP-2: the path-suffixed form of the protected resource metadata
// (RFC 9728 §3.1: /.well-known/oauth-protected-resource + the resource's
// path), which /api/mcp's 401 points at. Same document as the bare form.
export { GET, OPTIONS } from "@/app/.well-known/oauth-protected-resource/route";
