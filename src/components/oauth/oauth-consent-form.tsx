"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { PendingLabel } from "@/components/ui/pending-label";
import { guardFormAction, type GuardedState } from "@/components/shared/guard-form-action";
import { decideOAuthConsentAction } from "@/app/oauth/authorize/actions";
import type { ActionState } from "@/lib/actions/auth";
import type { Dictionary } from "@/lib/i18n/get-dictionary";

// MCP-2: Allow / Deny on the OAuth consent page. Both submit the same form,
// told apart by the pressed button's `decision`; the action re-checks the
// whole request and redirects back to the connector with a code or an
// access_denied error. Allow comes first and is the primary button (M2:
// both sit at the bottom of a short card, full width on a phone); at the
// token limit only Deny is offered, with the reason.

const initialState: GuardedState<ActionState> = {};

export function OAuthConsentForm({
  hidden,
  atLimit,
  limitMessage,
  dict,
  requestFailed,
}: {
  hidden: Record<string, string | undefined>;
  atLimit: boolean;
  limitMessage: string;
  dict: Dictionary["oauthConsent"];
  /** `errors.requestFailed`, for a request that never arrives (UX-210). */
  requestFailed: string;
}) {
  const [state, formAction, pending] = useActionState(
    guardFormAction(decideOAuthConsentAction, requestFailed),
    initialState,
  );
  const error = state.error ?? (atLimit ? limitMessage : undefined);

  return (
    <form action={formAction} className="flex flex-col gap-3">
      {Object.entries(hidden).map(([name, value]) =>
        value === undefined ? null : <input key={name} type="hidden" name={name} value={value} />,
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-col gap-3 sm:flex-row-reverse">
        {!atLimit && (
          <Button type="submit" name="decision" value="allow" disabled={pending} className="sm:flex-1">
            <PendingLabel pending={pending} busy={dict.working} idle={dict.allow} />
          </Button>
        )}
        <Button type="submit" name="decision" value="deny" variant="outline" disabled={pending} className="sm:flex-1">
          {dict.deny}
        </Button>
      </div>
    </form>
  );
}
