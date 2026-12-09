import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { prisma } from "@/lib/prisma";
import { requireHousehold } from "@/lib/session";
import { getTimeZone } from "@/lib/get-time-zone";
import { todayKey } from "@/lib/mcp/context";
import { runTool, toolOk } from "@/lib/mcp/result";

// MCP-1: the orientation tool an assistant calls first: which household it
// acts in, who's in it (member ids are what tasks are assigned to), and what
// "today" is on the user's clock.

export function registerHouseholdTools(server: McpServer) {
  server.registerTool(
    "get_household",
    {
      title: "Get the household",
      description:
        "The household this connection acts in: its name and currency, its members (memberId, name, role) with which one is you, and today's date and time zone. Call it first.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool(async () => {
        const { household, userId, role } = await requireHousehold();
        const members = await prisma.householdMember.findMany({
          where: { householdId: household.id },
          orderBy: { createdAt: "asc" },
          select: { id: true, userId: true, role: true, user: { select: { displayName: true } } },
        });
        return toolOk({
          household: { name: household.name, currency: household.currencyCode },
          you: { role },
          members: members.map((m) => ({
            memberId: m.id,
            name: m.user.displayName,
            role: m.role,
            isYou: m.userId === userId,
          })),
          today: await todayKey(),
          timeZone: await getTimeZone(),
        });
      }),
  );
}
