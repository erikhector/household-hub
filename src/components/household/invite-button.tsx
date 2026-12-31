"use client";

import { useState, type FormEvent } from "react";
import { Link2, Loader2, Mail } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CopyLinkButton } from "@/components/ui/copy-link-button";
import { PendingLabel } from "@/components/ui/pending-label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { FieldError, fieldErrorId } from "@/components/auth/field-error";
import { useRequiredFields } from "@/components/shared/use-required-fields";
import { createInviteAction, sendInviteEmailAction } from "@/lib/actions/household";
import { EMAIL_PATTERN } from "@/lib/email-pattern";
import { format } from "@/lib/i18n/format";
import type { Dictionary } from "@/lib/i18n/get-dictionary";

const EMAIL_FIELD_ID = "invite-email";

type Invite = {
  link: string;
  token: string;
  // Set when an email with this link may have gone out but the answer was
  // lost. The link is then only good for a retry to the same address.
  maybeSentTo?: string;
};

// UX-241: a link lets one person in, so every invite needs its own. `invite`
// is the link nobody has been emailed yet: a successful email clears it, and
// the next address (or "New link") gets a fresh one.
export function InviteButton({ dict }: { dict: Dictionary["household"]["invite"] }) {
  const [open, setOpen] = useState(false);
  const [invite, setInvite] = useState<Invite | null>(null);
  // False from opening until the server has said which link to show, so a
  // link that was used or closed meanwhile is never on screen to be copied.
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // MAINT-147: plain state, not useTransition. Creating a link revalidates the
  // page behind the dialog, and a transition stays pending until that refresh
  // has streamed in, after the link is already on screen. Send was disabled
  // for that long, and the browser drops Enter in a form whose submit button
  // is disabled. These two end when the action has answered.
  const [isPending, setIsPending] = useState(false);
  const [email, setEmail] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  // UX-183b: a mistyped address is worded under the field in the page's
  // language (`noValidate`), not by the browser's own bubble.
  const req = useRequiredFields();
  const emailError = req.messageFor("email") ?? sendError ?? undefined;

  // A thrown action (offline, dropped request) lands in the same recoverable
  // state as a returned { error } instead of reaching the error boundary.
  async function requestInvite(failed: string, reuseToken?: string): Promise<Invite | { error: string }> {
    try {
      const result = await createInviteAction(reuseToken);
      if (!result.url || !result.token) return { error: result.error ?? failed };
      return { link: `${window.location.origin}${result.url}`, token: result.token };
    } catch {
      return { error: failed };
    }
  }

  // Also the "Try again" handler. The error is cleared up front so a retry
  // that works never shows the old failure above the new link.
  async function loadLink() {
    setIsPending(true);
    setReady(false);
    setError(null);
    setSendError(null);
    req.clear();
    const reuseToken = invite && !invite.maybeSentTo ? invite.token : undefined;
    const result = await requestInvite(dict.createFailed, reuseToken);
    if ("error" in result) {
      setError(result.error);
    } else {
      setInvite(result);
      setReady(true);
    }
    setIsPending(false);
  }

  function handleOpenChange(next: boolean) {
    setOpen(next);
    // A request still running from before the dialog was closed settles which
    // link is current by itself; a second one would make an extra invite.
    if (next && !isPending && !isSending) loadLink();
  }

  async function handleNewLink() {
    setIsPending(true);
    setError(null);
    const result = await requestInvite(dict.newLinkFailed);
    if ("error" in result) {
      setError(result.error);
    } else {
      setInvite(result);
      // A refusal under the email field was about the old link.
      setSendError(null);
      // Two links differ by a few characters in the middle of the field,
      // so the swap is said out loud (M5).
      toast.success(dict.newLinkReady);
    }
    setIsPending(false);
  }

  async function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Enter still submits while the field is read-only during a send.
    if (isSending || isPending) return;
    setSendError(null);
    const blocked = req.check(event, [
      {
        name: "email",
        id: EMAIL_FIELD_ID,
        message: dict.emailRequired,
        invalid: (value) => (EMAIL_PATTERN.test(value.trim()) ? undefined : dict.emailInvalid),
      },
    ]);
    if (blocked) return;
    setIsSending(true);
    await sendInvite(email.trim());
    setIsSending(false);
  }

  async function sendInvite(recipientEmail: string) {
    let current = invite;
    if (!current || (current.maybeSentTo && current.maybeSentTo !== recipientEmail)) {
      const created = await requestInvite(dict.sendFailed);
      if ("error" in created) {
        setSendError(created.error);
        return;
      }
      current = created;
      setInvite(created);
    }
    // A dropped request throws: toast it and keep the typed address so
    // the retry is one tap (UX-182).
    try {
      const result = await sendInviteEmailAction(current.token, recipientEmail);
      if (result.error) {
        setSendError(result.error);
      } else {
        toast.success(format(dict.sent, { email: recipientEmail }));
        setEmail("");
        setInvite(null);
        setError(null);
      }
    } catch {
      setInvite({ ...current, maybeSentTo: recipientEmail });
      toast.error(dict.sendFailed);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger render={<Button>{dict.button}</Button>} />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{dict.dialogTitle}</DialogTitle>
        </DialogHeader>
        {isPending && !ready && (
          <p className="text-sm text-muted-foreground">{dict.generating}</p>
        )}
        {error && !ready && (
          <div className="flex flex-col gap-3">
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
            <Button type="button" onClick={loadLink} disabled={isPending}>
              {dict.tryAgain}
            </Button>
          </div>
        )}
        {ready && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <p className="text-sm text-muted-foreground">{invite ? dict.description : dict.linkEmailed}</p>
              <div className="flex flex-wrap gap-2">
                {invite && (
                  <>
                    <Input
                      readOnly
                      className="min-w-[12rem] flex-1"
                      value={invite.link}
                      onFocus={(e) => e.currentTarget.select()}
                      aria-label={dict.linkAriaLabel}
                    />
                    <CopyLinkButton url={invite.link} dict={dict} shareTitle={dict.dialogTitle} />
                  </>
                )}
                <Button type="button" variant="outline" onClick={handleNewLink} disabled={isPending || isSending}>
                  {isPending ? <Loader2 className="size-4 animate-spin" /> : <Link2 className="size-4" />}
                  <PendingLabel pending={isPending} busy={dict.newLinkPending} idle={dict.newLink} />
                </Button>
              </div>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </div>
            <div className="flex flex-col gap-2 border-t pt-4">
              <p className="text-sm text-muted-foreground">{dict.emailLabel}</p>
              <form className="flex flex-col gap-2" onSubmit={handleSend} onInput={req.onInput} noValidate>
                <div className="flex gap-2">
                  {/* Read-only rather than disabled while sending, so the
                      field keeps focus for fixing a refused address. */}
                  <Input
                    id={EMAIL_FIELD_ID}
                    name="email"
                    type="email"
                    autoComplete="off"
                    enterKeyHint="send"
                    placeholder={dict.emailPlaceholder}
                    aria-label={dict.emailPlaceholder}
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setSendError(null);
                    }}
                    maxLength={254}
                    readOnly={isSending}
                    aria-invalid={emailError ? true : undefined}
                    aria-describedby={emailError ? fieldErrorId(EMAIL_FIELD_ID) : undefined}
                  />
                  <Button type="submit" disabled={isSending || isPending || !email.trim()}>
                    <Mail className="size-4" />
                    {isSending ? dict.sending : dict.send}
                  </Button>
                </div>
                <FieldError fieldId={EMAIL_FIELD_ID}>{emailError}</FieldError>
              </form>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
