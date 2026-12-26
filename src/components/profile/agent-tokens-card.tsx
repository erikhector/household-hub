"use client";

import { useActionState } from "react";
import { Bot, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CopyLinkButton } from "@/components/ui/copy-link-button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { guardFormAction } from "@/components/shared/guard-form-action";
import { useKeptFormValues } from "@/components/shared/use-kept-form-values";
import { PendingLabel } from "@/components/ui/pending-label";
import { createAgentTokenAction, revokeAgentTokenAction } from "@/app/dashboard/profile/agent-token-actions";
import type { Dictionary } from "@/lib/i18n/get-dictionary";
import { format } from "@/lib/i18n/format";

// MCP-1: the Profile page's "AI assistants" disclosure. Makes and revokes the
// personal access tokens an MCP client (Claude Code, Claude Desktop, Cursor,
// …) uses to reach /api/mcp as this user. A new token is shown once, right
// here, with the endpoint URL and a ready-to-paste command; only its hash is
// kept, so it can't be shown again.
//
// The list's dates and household names come preformatted from the server
// page, so nothing here depends on the browser's locale or clock.

export type AgentTokenRow = {
  id: string;
  name: string;
  prefix: string;
  householdName: string;
  /** MCP-2: issued to a connector through OAuth rather than made here. */
  connected: boolean;
  created: string;
  lastUsed: string | null;
};

type FormState = { error?: string; token?: string };

export function AgentTokensCard({
  tokens,
  mcpUrl,
  dict,
  requestFailed,
}: {
  tokens: AgentTokenRow[];
  mcpUrl: string;
  dict: Dictionary["profile"]["agentTokens"];
  /** `errors.requestFailed`, for a save that never arrives (UX-225). */
  requestFailed: string;
}) {
  const kept = useKeptFormValues(["name"]);
  const [state, formAction, pending] = useActionState(async (prev: FormState, formData: FormData) => {
    const result = await guardFormAction(createAgentTokenAction, requestFailed)(prev, formData);
    // A token made just before stays on screen: it can't be shown again.
    if (result.error) return { error: result.error, token: prev.token };
    kept.reset();
    toast.success(dict.createdToast);
    return { token: result.token };
  }, {} as FormState);

  const command = state.token
    ? `claude mcp add --transport http squirrel ${mcpUrl} --header "Authorization: Bearer ${state.token}"`
    : null;

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">{dict.description}</p>
      {/* MCP-2. [overflow-wrap:anywhere]: the URL is one unbroken run,
          which must wrap rather than widen the page at 320 px (M1, M9). */}
      <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
        {format(dict.connectorHint, { url: mcpUrl })}
      </p>

      {state.token && command && (
        <div className="flex flex-col gap-3 rounded-md border border-warning/40 bg-warning/10 p-3">
          <p className="flex items-start gap-2 text-sm">
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
            <span>{dict.copyNow}</span>
          </p>
          <div className="flex flex-col gap-2">
            <Label htmlFor="agent-token-value">{dict.tokenLabel}</Label>
            <div className="flex flex-wrap gap-2">
              <Input
                id="agent-token-value"
                readOnly
                className="min-w-[12rem] flex-1 font-mono"
                value={state.token}
                onFocus={(e) => e.currentTarget.select()}
              />
              <CopyLinkButton url={state.token} dict={dict.copy} shareTitle={dict.title} shareable={false} />
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="agent-token-url">{dict.urlLabel}</Label>
            <div className="flex flex-wrap gap-2">
              <Input
                id="agent-token-url"
                readOnly
                className="min-w-[12rem] flex-1 font-mono"
                value={mcpUrl}
                onFocus={(e) => e.currentTarget.select()}
              />
              <CopyLinkButton url={mcpUrl} dict={dict.copy} shareTitle={dict.title} />
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">{dict.commandLabel}</p>
            {/* break-all: the command is one long unbroken run, which must
                wrap rather than widen the page at 320 px (M1, M9). */}
            <code className="block rounded bg-muted p-2 font-mono text-xs break-all">{command}</code>
            <div>
              <CopyLinkButton url={command} dict={dict.copy} shareTitle={dict.title} shareable={false} />
            </div>
          </div>
        </div>
      )}

      {/* noValidate: an empty name is refused by the action, worded in the
          page's language, rather than by the browser's own bubble (UX-183b). */}
      <form action={formAction} onSubmit={kept.onSubmit} noValidate className="flex flex-col gap-2">
        <Label htmlFor="agent-token-name">{dict.nameLabel}</Label>
        <div className="flex flex-wrap gap-2">
          <Input
            id="agent-token-name"
            name="name"
            defaultValue={kept.values.name}
            required
            maxLength={60}
            autoComplete="off"
            enterKeyHint="done"
            placeholder={dict.namePlaceholder}
            className="min-w-[12rem] flex-1"
          />
          <Button type="submit" variant="secondary" disabled={pending}>
            <PendingLabel pending={pending} busy={dict.creating} idle={dict.create} />
          </Button>
        </div>
        {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
      </form>

      {tokens.length === 0 ? (
        <p className="text-sm text-muted-foreground">{dict.empty}</p>
      ) : (
        <ul aria-label={dict.listLabel} className="flex flex-col divide-y rounded-md border">
          {tokens.map((token) => (
            <li key={token.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
              <div className="flex min-w-0 flex-col">
                <span className="flex items-center gap-2 font-medium break-words">
                  <Bot aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  {token.name}
                </span>
                <span className="text-sm text-muted-foreground break-words">
                  {/* A connector's access token changes every hour, so its
                      prefix would tell the user nothing. */}
                  {token.connected
                    ? format(dict.connectedMeta, { household: token.householdName, created: token.created })
                    : format(dict.meta, { prefix: token.prefix, household: token.householdName, created: token.created })}
                </span>
                <span className="text-sm text-muted-foreground">
                  {token.lastUsed ? format(dict.lastUsed, { date: token.lastUsed }) : dict.neverUsed}
                </span>
              </div>
              <ConfirmDialog
                trigger={
                  <Button variant="outline" aria-label={format(dict.revokeLabel, { name: token.name })}>
                    {dict.revoke}
                  </Button>
                }
                title={dict.revokeConfirm.title}
                description={format(dict.revokeConfirm.description, { name: token.name })}
                cancelLabel={dict.revokeConfirm.cancel}
                confirmLabel={dict.revokeConfirm.confirm}
                pendingLabel={dict.revokeConfirm.confirming}
                onConfirm={async () => {
                  const result = await revokeAgentTokenAction(token.id);
                  if (!result.error) toast.success(dict.revokedToast);
                  return result;
                }}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
