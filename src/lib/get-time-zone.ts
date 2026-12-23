import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { isTimeZone, TIME_ZONE_COOKIE } from "@/lib/time-zone";
import { getAgentPrincipal } from "@/lib/agent-context";

/** The visitor's time zone from its cookie, or UTC before it has been set. */
export const getTimeZone = cache(async (): Promise<string> => {
  // MCP-1: an AI assistant's request carries no cookie; use the time zone
  // the token's maker had when they made it (AgentToken.timeZone).
  const agent = getAgentPrincipal();
  if (agent) return isTimeZone(agent.timeZone) ? agent.timeZone : "UTC";
  const value = (await cookies()).get(TIME_ZONE_COOKIE)?.value;
  return isTimeZone(value) ? value : "UTC";
});
