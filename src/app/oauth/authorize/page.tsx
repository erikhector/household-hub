import Link from "next/link";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { titleOnlyMetadata } from "@/lib/page-metadata";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { BrandBadge } from "@/components/brand/brand-badge";
import { LegalFooter } from "@/components/legal-footer";
import { OAuthConsentForm } from "@/components/oauth/oauth-consent-form";
import { auth } from "@/lib/auth";
import { requireHousehold } from "@/lib/session";
import { getDictionary } from "@/lib/i18n/get-dictionary";
import { format } from "@/lib/i18n/format";
import { MAX_AGENT_TOKENS_PER_USER } from "@/lib/agent-tokens";
import {
  AUTHORIZE_PARAM_NAMES,
  oauthUrls,
  tokensCountingTowardLimit,
  validateAuthorizeRequest,
  type AuthorizeParams,
} from "@/lib/oauth";

// MCP-2: the OAuth consent page (the authorization endpoint). A connector
// such as claude.ai's sends the user here; they see which app is asking,
// for which household and where they'll be sent back, and Allow or Deny.
// See src/lib/oauth.ts for the flow and ./actions.ts for the answer.
//
// Outside /dashboard so it has no app chrome (it's a stop on the way back
// to another app), which also means proxy.ts doesn't send a signed-out
// visitor to /login: this page does, carrying itself as `next`.

export async function generateMetadata(): Promise<Metadata> {
  const dict = await getDictionary();
  return titleOnlyMetadata(dict.oauthConsent.pageTitle);
}

export default async function OAuthAuthorizePage(props: PageProps<"/oauth/authorize">) {
  const [dict, searchParams, urls] = await Promise.all([getDictionary(), props.searchParams, oauthUrls()]);
  const t = dict.oauthConsent;

  // A parameter given twice is dropped, so it fails as missing.
  const params: AuthorizeParams = {};
  for (const name of AUTHORIZE_PARAM_NAMES) {
    const value = searchParams[name];
    if (typeof value === "string" && value !== "") params[name] = value;
  }

  // A request the client got wrong is never answered with an automatic
  // redirect, although RFC 6749 allows one to a registered redirect URI:
  // anyone can register any https URI, so that would make this page an open
  // redirector for a signed-out visitor who never sees it. The error card
  // offers the way back as a link the user chooses to follow instead.
  const request = urls ? await validateAuthorizeRequest(params, urls) : ({ kind: "fatal" } as const);

  if (request.kind === "ok") {
    const session = await auth();
    if (!session?.user?.id) {
      // Rebuilt from the parsed parameters rather than copied: URLSearchParams
      // encodes "://" in redirect_uri, which loginAction's `next` check
      // (sanitizeNextPath) would otherwise refuse as an absolute URL.
      const next = `/oauth/authorize?${new URLSearchParams(params as Record<string, string>).toString()}`;
      redirect(`/login?${new URLSearchParams({ next }).toString()}`);
    }
  }

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-6 px-4 py-12">
      <main className="flex w-full flex-col items-center gap-6">
        <Link
          href="/"
          className="flex min-h-11 items-center gap-2 font-heading text-lg font-bold tracking-tight"
        >
          <BrandBadge />
          {dict.auth.brand}
        </Link>
        <Card className="w-full max-w-sm">
          {request.kind === "ok" ? (
            <Consent request={request} dict={dict} />
          ) : (
            <>
              <CardHeader>
                <CardTitle as="h1" className="text-xl">{t.invalidTitle}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <p className="text-sm text-muted-foreground">{t.invalidBody}</p>
                {request.kind === "redirect" && (
                  // The OAuth error, for the client to show, behind a link
                  // to a redirect URI the client registered.
                  <Button variant="outline" className="w-full" render={<a href={request.url} />}>
                    <span className="truncate">{format(t.returnTo, { host: new URL(request.url).host })}</span>
                  </Button>
                )}
              </CardContent>
            </>
          )}
        </Card>
      </main>
      <LegalFooter dict={dict.legal} />
    </div>
  );
}

async function Consent({
  request,
  dict,
}: {
  request: Extract<Awaited<ReturnType<typeof validateAuthorizeRequest>>, { kind: "ok" }>;
  dict: Awaited<ReturnType<typeof getDictionary>>;
}) {
  const t = dict.oauthConsent;
  // Sends an expired session or a user with no household where it would
  // anywhere else in the app.
  const { userId, household, households } = await requireHousehold();
  const atLimit =
    (await tokensCountingTowardLimit(userId, request.client.id, household.id)) >= MAX_AGENT_TOKENS_PER_USER;

  const client = request.client.name || t.unnamedClient;
  // The client names itself, so the page also shows where the answer goes,
  // which it can't fake: it must be a redirect URI it registered.
  const host = new URL(request.redirectUri).host;
  const hidden: Record<string, string | undefined> = {
    response_type: "code",
    client_id: request.client.id,
    redirect_uri: request.redirectUri,
    code_challenge: request.codeChallenge,
    code_challenge_method: "S256",
    state: request.state,
    resource: request.resource ?? undefined,
    household_id: household.id,
  };

  return (
    <>
      <CardHeader>
        <CardTitle as="h1" className="text-xl break-words">
          {format(t.title, { client })}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="break-words">{format(t.intro, { client, household: household.name })}</p>
        <p className="text-sm text-muted-foreground">{t.canDo}</p>
        <p className="text-sm text-muted-foreground break-words">{format(t.redirectNote, { host })}</p>
        {households.length > 1 && <p className="text-sm text-muted-foreground">{t.otherHousehold}</p>}
        <p className="text-sm font-medium break-words">{format(t.warning, { client })}</p>
        <OAuthConsentForm
          hidden={hidden}
          atLimit={atLimit}
          limitMessage={format(dict.errors.agentTokenLimit, { max: MAX_AGENT_TOKENS_PER_USER })}
          dict={t}
          requestFailed={dict.errors.requestFailed}
        />
        <p className="text-sm text-muted-foreground">{t.manageNote}</p>
      </CardContent>
    </>
  );
}
