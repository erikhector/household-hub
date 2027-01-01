import type { NextRequest } from "next/server";
import { resolveSharePost, SHARE_PATH } from "@/lib/share-target";

// GAP-117: the manifest's `share_target` POST, when the service worker didn't
// answer it (src/lib/service-worker.js does, once it runs). Needs no session
// and stores nothing: it only sends the browser on to a /dashboard page, and
// proxy.ts takes a logged-out one through /login to it.
export async function POST(request: NextRequest) {
  let target = SHARE_PATH;
  try {
    target = resolveSharePost(await request.formData());
  } catch {
    // Not a form at all: the bare share path lands on the dashboard.
  }
  // 303, so the browser follows with a GET. NextResponse.redirect defaults to
  // 307, which would repeat the POST.
  return Response.redirect(new URL(target, request.nextUrl), 303);
}
