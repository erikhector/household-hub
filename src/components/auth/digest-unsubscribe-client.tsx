"use client";

import { useActionState, useEffect, useRef } from "react";
import { CheckCircle2, MailX, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusCard, StatusCardLink } from "@/components/auth/status-card";
import { guardFormAction } from "@/components/shared/guard-form-action";
import { unsubscribeFromDigestAction, type DigestUnsubscribeState } from "@/lib/actions/digest";
import type { Dictionary } from "@/lib/i18n/get-dictionary";

const initialState: DigestUnsubscribeState = {};

// GAP-27: the weekly digest's footer "Unsubscribe" link lands here. Same
// auto-submitting real <form> as VerifyEmailClient: one click in the email
// is all it takes, yet the write happens in a Server Action rather than on
// a GET — mail scanners that prefetch links run no JavaScript, so they never
// submit it. The visible button sends the same token again when the request was
// dropped or failed (UX-228); a guarded action needs JavaScript.
export function DigestUnsubscribeClient({
  token,
  brand,
  requestFailed,
  dict,
}: {
  token: string;
  brand: string;
  /** `errors.requestFailed`, for a request that never arrives (UX-228). */
  requestFailed: string;
  dict: Dictionary["digestUnsubscribe"];
}) {
  const [state, formAction, pending] = useActionState(
    guardFormAction(unsubscribeFromDigestAction, requestFailed),
    initialState,
  );
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    formRef.current?.requestSubmit();
  }, []);

  if (state.status === "unsubscribed" || state.status === "invalid") {
    const done = state.status === "unsubscribed";
    return (
      <StatusCard
        brand={brand}
        icon={done ? CheckCircle2 : XCircle}
        tone={done ? "success" : "error"}
        title={done ? dict.pageTitle : dict.invalidTitle}
      >
        <p className="text-sm text-muted-foreground">{done ? dict.done : dict.invalid}</p>
        <StatusCardLink href="/dashboard/profile">{dict.profileLink}</StatusCardLink>
      </StatusCard>
    );
  }

  // Same as VerifyEmailClient: a retry on its way reads "Unsubscribing…"
  // again, so the tap shows and a second failure is announced anew.
  const error = state.error ?? (state.status === "error" ? dict.error : undefined);
  const failed = Boolean(error) && !pending;
  return (
    <StatusCard
      brand={brand}
      icon={failed ? XCircle : MailX}
      tone={failed ? "error" : "neutral"}
      title={dict.pageTitle}
    >
      <form ref={formRef} action={formAction} className="flex flex-col items-center gap-4">
        <input type="hidden" name="token" value={token} />
        {failed ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">{dict.working}</p>
        )}
        <Button type="submit" size="lg" disabled={pending} variant={error ? "default" : "outline"}>
          {error ? dict.tryAgain : dict.submit}
        </Button>
      </form>
    </StatusCard>
  );
}
