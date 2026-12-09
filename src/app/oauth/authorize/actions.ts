"use server";

import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import type { ActionState } from "@/lib/actions/auth";
import { fail } from "@/lib/actions/errors";
import { getAgentPrincipal } from "@/lib/agent-context";
import { MAX_AGENT_TOKENS_PER_USER } from "@/lib/agent-tokens";
import { getTimeZone } from "@/lib/get-time-zone";
import {
  AUTHORIZE_PARAM_NAMES,
  authorizationRedirect,
  deniedRedirect,
  generateAuthorizationCode,
  OAUTH_CODE_TTL_MS,
  oauthUrls,
  tokensCountingTowardLimit,
  validateAuthorizeRequest,
  type AuthorizeParams,
} from "@/lib/oauth";

// MCP-2: the consent page's Allow and Deny (src/app/oauth/authorize/page.tsx).
// The form only echoes the authorization request back; everything is
// checked again here, as if the page had never run: the client and its
// redirect URI, PKCE, the signed-in user and their active household. The
// household comes from the session, never from the form: the form's
// `household_id` is only compared with it, so a household switched in
// another tab since the page loaded is caught instead of silently
// connecting a different one. Server Actions carry Next's own CSRF check
// (Origin must match), so another site can't submit this form.

export async function decideOAuthConsentAction(
  _prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { userId, household } = await requireHousehold();
  if (getAgentPrincipal()) return await fail("notForAssistants");

  const urls = await oauthUrls();
  if (!urls) return await fail("oauthRequestInvalid");

  const params: AuthorizeParams = {};
  for (const name of AUTHORIZE_PARAM_NAMES) {
    const value = formData.get(name);
    if (typeof value === "string" && value !== "") params[name] = value;
  }
  const request = await validateAuthorizeRequest(params, urls);
  if (request.kind === "fatal") return await fail("oauthRequestInvalid");
  if (request.kind === "redirect") redirect(request.url);

  if (formData.get("household_id") !== household.id) return await fail("oauthHouseholdChanged");

  if (formData.get("decision") !== "allow") {
    redirect(deniedRedirect(request.redirectUri, urls, request.state));
  }

  if ((await tokensCountingTowardLimit(userId, request.client.id, household.id)) >= MAX_AGENT_TOKENS_PER_USER) {
    return await fail("agentTokenLimit", { max: MAX_AGENT_TOKENS_PER_USER });
  }

  const code = generateAuthorizationCode();
  const now = new Date();
  // Expired codes nobody traded are cleared as new ones are made.
  await prisma.oAuthAuthorizationCode.deleteMany({ where: { expiresAt: { lt: now } } });
  await prisma.oAuthAuthorizationCode.create({
    data: {
      codeHash: code.hash,
      clientId: request.client.id,
      userId,
      householdId: household.id,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      resource: request.resource,
      timeZone: await getTimeZone(),
      expiresAt: new Date(now.getTime() + OAUTH_CODE_TTL_MS),
    },
  });

  redirect(authorizationRedirect(request.redirectUri, urls, { code: code.value, state: request.state }));
}
