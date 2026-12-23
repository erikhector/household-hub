import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CURRENT_VERSION } from "@/lib/release-notes";
import { registerHouseholdTools } from "@/lib/mcp/tools/household";
import { registerShoppingTools } from "@/lib/mcp/tools/shopping";
import { registerInventoryTools } from "@/lib/mcp/tools/inventory";
import { registerTaskTools } from "@/lib/mcp/tools/tasks";
import { registerMealTools } from "@/lib/mcp/tools/meals";
import { registerBudgetTools } from "@/lib/mcp/tools/budget";
import { registerPersonalBudgetTools } from "@/lib/mcp/tools/personal-budget";

// MCP-1: Squirrel's MCP server. A fresh server per request (the route is
// stateless, see src/app/api/mcp/route.ts): registering a few dozen tools
// is cheap, and nothing can leak from one caller's request to the next.

const INSTRUCTIONS = `Squirrel is a household app: pantry inventory, shopping lists, meal planning, chores and a shared budget.
You act as the signed-in user, in one household, with that user's own rights.
Call get_household first to learn the members, currency and today's date. Look ids up with the list_/get_ tools rather than guessing them.
Errors come back in the user's language; relay them as they are.`;

export function createSquirrelMcpServer(): McpServer {
  const server = new McpServer(
    { name: "squirrel", title: "Squirrel", version: CURRENT_VERSION },
    { instructions: INSTRUCTIONS },
  );
  registerHouseholdTools(server);
  registerShoppingTools(server);
  registerInventoryTools(server);
  registerTaskTools(server);
  registerMealTools(server);
  registerBudgetTools(server);
  registerPersonalBudgetTools(server);
  return server;
}
