import type { NextRequest } from "next/server";
import { handlers } from "@/lib/auth";
import { getSignedInUserId } from "@/lib/session";

// BUG-7: Auth.js answers /api/auth/session from the cookie alone, so it would
// still give a logged-out session's name and email. Nothing in the app calls
// it, but it is reachable, so it follows the same rule as everything else.
function unlessRevoked(handler: (request: NextRequest) => Promise<Response>) {
  return async (request: NextRequest) => {
    if (request.nextUrl.pathname === "/api/auth/session" && !(await getSignedInUserId())) {
      return Response.json(null, { headers: { "Cache-Control": "private, no-cache, no-store" } });
    }
    return handler(request);
  };
}

export const GET = unlessRevoked(handlers.GET);
export const POST = unlessRevoked(handlers.POST);
