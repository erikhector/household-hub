"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import type { ActionState } from "@/lib/actions/auth";
import { fail, toFriendlyError, v, zodFail } from "@/lib/actions/errors";
import { getAgentPrincipal } from "@/lib/agent-context";
import { generateAgentToken, MAX_AGENT_TOKENS_PER_USER } from "@/lib/agent-tokens";
import { getTimeZone } from "@/lib/get-time-zone";

// MCP-1: the Profile page's "AI assistants" card. Tokens belong to the
// signed-in user and act only in the household that was active when they
// were made (see AgentToken in prisma/schema.prisma).

const createSchema = z.object({
  name: z.string().trim().min(1, v("nameRequired")).max(60, v("agentTokenNameTooLong")),
});

export async function createAgentTokenAction(
  _prevState: ActionState & { token?: string },
  formData: FormData,
): Promise<ActionState & { token?: string }> {
  const { userId, household } = await requireHousehold();
  // An assistant can't mint itself more tokens: these actions are not MCP
  // tools, but this keeps it so even if one were ever wired up by mistake.
  if (getAgentPrincipal()) return await fail("notForAssistants");

  const parsed = createSchema.safeParse({ name: formData.get("name") });
  if (!parsed.success) return await zodFail(parsed.error);

  const { token, tokenHash, prefix } = generateAgentToken();
  const timeZone = await getTimeZone();
  let created: boolean;
  try {
    created = await prisma.$transaction(async (tx) => {
      // The same per-user lock the OAuth code exchange takes
      // (/api/oauth/token), so a token made here at the moment a connector
      // connects can't take the user past the limit: under read committed
      // both would otherwise count first and both create. Released when
      // the transaction ends.
      await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${userId}))) AS locked`;
      const count = await tx.agentToken.count({ where: { userId } });
      if (count >= MAX_AGENT_TOKENS_PER_USER) return false;
      await tx.agentToken.create({
        data: { userId, householdId: household.id, name: parsed.data.name, tokenHash, prefix, timeZone },
      });
      return true;
    });
  } catch (error) {
    return toFriendlyError(error);
  }
  if (!created) return await fail("agentTokenLimit", { max: MAX_AGENT_TOKENS_PER_USER });

  revalidatePath("/dashboard/profile");
  // The only time the token itself leaves the server: the card shows it
  // once, with a copy button, and only its hash is kept.
  return { token };
}

export async function revokeAgentTokenAction(tokenId: string): Promise<ActionState> {
  const { userId } = await requireHousehold();
  if (getAgentPrincipal()) return await fail("notForAssistants");

  // Scoped by userId: a user can only revoke their own tokens, whichever
  // household they were made for.
  const { count } = await prisma.agentToken.deleteMany({ where: { id: tokenId, userId } });
  if (count === 0) return await fail("agentTokenNotFound");

  revalidatePath("/dashboard/profile");
  return {};
}
