"use client";

import { useActionState, useEffect, useRef } from "react";
import { CheckCircle2, MailCheck, XCircle } from "lucide-react";
import Link from "next/link";
import { Button, buttonVariants } from "@/components/ui/button";
import { StatusCard, StatusCardLink } from "@/components/auth/status-card";
import { guardFormAction, type GuardedState } from "@/components/shared/guard-form-action";
import { verifyEmailAction, type VerifyEmailState } from "@/lib/actions/auth";
import { loginPath } from "@/lib/login-path";
import type { Dictionary } from "@/lib/i18n/get-dictionary";

const initialState: GuardedState<VerifyEmailState> = {};

export function VerifyEmailClient({
  token,
  brand,
  isAuthenticated,
  requestFailed,
  dict,
}: {
  token: string;
  brand: string;
  isAuthenticated: boolean;
  /** `errors.requestFailed`, for a request that never arrives (UX-228). */
  requestFailed: string;
  dict: Dictionary["auth"]["verifyEmail"];
}) {
  // UX-228: a dropped connection is an error line with a retry, not the crash
  // page: this link is a new user's only way in. The guard passes on the
  // redirect that signs them in.
  const [state, formAction, pending] = useActionState(
    guardFormAction(verifyEmailAction, requestFailed),
    initialState,
  );
  const formRef = useRef<HTMLFormElement>(null);

  // Auto-submit on mount so a user who clicks the emailed link sees the
  // result immediately, with no extra click needed — see this page's
  // server-component comment for why the actual write still happens inside
  // this real <form>'s Server Action rather than during render. Keeping a
  // real <form> (instead of calling the action straight from this effect)
  // means the visible button below sends the same token again when the
  // auto-submit was dropped or skipped. It needs JavaScript: a guarded
  // action is a client function, so the form can't post without it.
  useEffect(() => {
    formRef.current?.requestSubmit();
  }, []);

  if (state.status === "verified" || state.status === "alreadyVerified") {
    return (
      <StatusCard brand={brand} icon={CheckCircle2} tone="success" title={dict.verifiedTitle}>
        <p className="text-sm text-muted-foreground">
          {state.status === "verified" ? dict.verifiedDescription : dict.alreadyVerifiedDescription}
        </p>
        {/* UX-61: the one next step. A signed-in visitor (verifying from
            the dashboard banner's link) already has a session, so for them
            it's the dashboard; everyone else logs in with the address
            pre-filled. */}
        <Link
          href={isAuthenticated ? "/dashboard" : loginPath(state.email)}
          className={buttonVariants({ size: "lg" })}
        >
          {isAuthenticated ? dict.goToDashboard : dict.logIn}
        </Link>
      </StatusCard>
    );
  }

  // Both failures where the link itself may be fine and trying again can
  // work: the request never arrived, or the server couldn't save.
  const canRetry = Boolean(state.requestFailed) || state.code === "generic";

  if (state.error && !canRetry) {
    // Title and message follow the cause (UX-142): a rate-limited visitor's
    // link may well be fine, so "Link expired" would be wrong for them.
    const failure = {
      invalid: { title: dict.invalidTitle, description: dict.invalidDescription },
      rateLimited: { title: dict.rateLimitedTitle, description: dict.rateLimitedDescription },
    }[state.code === "rateLimited" ? "rateLimited" : "invalid"];
    return (
      <StatusCard brand={brand} icon={XCircle} tone="error" title={failure.title}>
        <p className="text-sm text-muted-foreground">{failure.description}</p>
        <StatusCardLink href={isAuthenticated ? "/dashboard" : "/login"}>
          {isAuthenticated ? dict.dashboardResendLink : dict.loginToResendLink}
        </StatusCardLink>
      </StatusCard>
    );
  }

  // While a retry is on its way the card reads "Verifying…" again, so the tap
  // shows at once, and an alert for a second failure is new and announced.
  const failed = canRetry && !pending;
  return (
    <StatusCard
      brand={brand}
      icon={failed ? XCircle : MailCheck}
      tone={failed ? "error" : "neutral"}
      title={failed && !state.requestFailed ? dict.genericTitle : dict.pageTitle}
    >
      <form ref={formRef} action={formAction} className="flex flex-col items-center gap-4">
        <input type="hidden" name="token" value={token} />
        {failed ? (
          <p role="alert" className="text-sm text-destructive">
            {state.requestFailed ? state.error : dict.genericDescription}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">{dict.verifying}</p>
        )}
        <Button type="submit" size="lg" disabled={pending} variant={canRetry ? "default" : "outline"}>
          {canRetry ? dict.tryAgain : dict.submit}
        </Button>
      </form>
    </StatusCard>
  );
}
