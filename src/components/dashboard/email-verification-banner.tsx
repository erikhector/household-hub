"use client";

// Unobtrusive banner shown only while the signed-in user's email is
// unverified (see src/app/dashboard/layout.tsx, which fetches
// User.emailVerifiedAt alongside requireHousehold() and only renders this
// when it's null). Soft gate only — see AGENTS.md's task L spec /
// docs/archive/PRODUCTION_READINESS.md: the rest of the dashboard stays fully usable
// regardless, this is purely a nudge with a resend action.
//
// Dismissible via a session cookie (EMAIL_VERIFICATION_DISMISSED_COOKIE):
// mirrors the SIDEBAR_COOKIE pattern in src/components/dashboard/sidebar.tsx
// — set directly via document.cookie (no server action) and read back
// server-side in DashboardLayout. Deliberately has no max-age, so it's a
// true session cookie: the browser drops it when the session ends and the
// banner reappears next visit for as long as the account stays unverified,
// per docs/archive/UX_FRICTION_BACKLOG.md item 1's "remind me later" fix direction.
// EmailForm on the Profile page (src/components/profile/email-form.tsx)
// shows the same resend action for anyone who dismissed this and wants it
// back.

import { useActionState, useState } from "react";
import { MailWarning, X } from "lucide-react";
import { guardFormAction } from "@/components/shared/guard-form-action";
import { Button, wrappingButtonClass } from "@/components/ui/button";
import { resendVerificationEmailAction, type ResendVerificationState } from "@/lib/actions/auth";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { cn } from "@/lib/utils";
import { PendingLabel } from "@/components/ui/pending-label";

export const EMAIL_VERIFICATION_DISMISSED_COOKIE = "email_verification_dismissed";

const initialState: ResendVerificationState = {};

export function EmailVerificationBanner({
  dict,
  requestFailed,
}: {
  dict: Dictionary["emailVerification"];
  /** `errors.requestFailed`, for a request that never arrives (UX-225). */
  requestFailed: string;
}) {
  const [state, formAction, pending] = useActionState(
    guardFormAction(resendVerificationEmailAction, requestFailed),
    initialState,
  );
  const [dismissed, setDismissed] = useState(false);

  if (dismissed) return null;

  function dismiss() {
    // No max-age: a session cookie, so it clears itself once the browser
    // session ends (see the file-level comment above for why that's the
    // right lifetime here).
    document.cookie = `${EMAIL_VERIFICATION_DISMISSED_COOKIE}=1; path=/; SameSite=Lax`;
    setDismissed(true);
  }

  return (
    // UX-248: the message and the resend button share a wrapping box, so only
    // the button drops below when they don't fit side by side (a small phone,
    // large text). The icon and the ✕ stay outside it, on the first line. The
    // message's basis is what it keeps next to the button: enough for its
    // longest word, and little enough that a 412 px phone still gets one row.
    // Above 150 % text the ✕ is 44 px rather than rem (`large-text:`, UX-160),
    // which leaves the width to the message. The side padding clears a
    // landscape notch as `main` does (dashboard/layout.tsx).
    <div className="flex shrink-0 items-start gap-x-3 border-b border-warning/20 bg-warning/10 py-2 pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))] text-sm text-warning sm:pl-4 print:hidden">
      <MailWarning className="h-7 w-4 shrink-0 max-sm:h-11 pointer-coarse:h-11 large-text:max-sm:h-[44px]" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
        <span
          role={state.error ? "alert" : undefined}
          className="flex min-h-7 flex-1 basis-24 items-center wrap-anywhere max-sm:min-h-11 pointer-coarse:min-h-11 large-text:max-sm:min-h-[44px]"
        >
          {state.sent ? dict.sent : state.error ? state.error : dict.message}
        </span>
        <form action={formAction}>
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={pending || state.sent}
            className={cn(
              wrappingButtonClass,
              "min-h-7 border-warning/30 bg-transparent text-xs text-warning hover:bg-warning/10",
            )}
          >
            <PendingLabel pending={pending} busy={dict.resending} idle={dict.resend} />
          </Button>
        </form>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={dismiss}
        aria-label={dict.dismissAriaLabel}
        className="size-7 shrink-0 text-warning hover:bg-warning/10 large-text:max-sm:size-[44px] large-text:max-sm:min-w-[44px]"
      >
        <X className="size-3.5" />
      </Button>
    </div>
  );
}
